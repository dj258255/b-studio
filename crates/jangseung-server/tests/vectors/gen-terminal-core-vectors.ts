/**
 * 세션 터미널 상태기계 벡터 생성기(ADR-273, #1589). 기대값은 진짜 TS(`apps/studio/lib/server/session-terminal.ts`)가 만든다. 손으로 쓰지 않는다.
 *
 * 사례마다 가짜 백엔드(가짜 PTY)를 끼우고 아래 단계(steps)를 차례로 돌려
 *  - 구독자마다 받은 메시지를 `JSON.stringify`한 글자 그대로(`events`, 구독자 사이의 순서까지),
 *  - 백엔드와 가짜 PTY가 받은 호출의 열(`calls`),
 *  - 단계마다의 결과(`results`: 성공한 값, 또는 던진 오류의 상태 코드·글)
 * 를 적는다. Rust(`tests/engine_terminal_core.rs`)가 같은 단계를 같은 모양의 가짜 백엔드로 돌려 세 가지가 글자까지 같은지 견준다.
 *
 * 기계에 달린 값은 적지 않는다: 시각(`startPendingSince`)은 "있는가"만, 임시 경로·pid는 쓰지 않는다. 가짜 백엔드는 자리 이름(`<sandbox>-place`)만 쓴다.
 *
 * 단계의 비동기는 정해 둔다: 단계마다 끝에서 `settle`(setTimeout 0)로 모든 대기 중인 이어가기를 비운다. 열기는 `hold`(백엔드의 prepare가 `release` 단계까지 멈춘다)와
 * `call`(기다리지 않고 시작) / `await`(그 결과를 받음)로 동시 열기를 만든다. Rust는 같은 단계를 같은 규칙으로 돌린다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-terminal-core-vectors.ts
 * 진짜 docker·모델·claude를 부르지 않는다(가짜 백엔드만 쓴다). 임시 폴더도 쓰지 않는다.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentTerminal, TerminalSize } from '@jangseung/sandbox';
import {
  closeSessionTerminal,
  disposeSessionTerminal,
  interruptSessionTerminal,
  noteSessionTerminalCli,
  openSessionTerminal,
  resizeSessionTerminal,
  sessionTerminalPresence,
  subscribeSessionTerminal,
  warnSessionTerminal,
  writeSessionTerminal,
  type TerminalBackend,
  type TerminalMessage,
  type TerminalTarget,
  type WatchStop,
} from '../../../../apps/studio/lib/server/session-terminal';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'terminal-core-vectors.json');

// ── 단계와 사례의 꼴 ────────────────────────────────────────────────

type Repeat = { text: string; count: number };
type Step = { op: string; session?: string } & Record<string, unknown>;
interface BackendOptions {
  hold?: boolean;
  preflight?: string; // 거절 글(던지지 않고 돌려준다)
  preflightThrows?: string;
  prepareThrows?: string;
  gatewayThrows?: string;
  unreachable?: boolean;
  acceptsPrompt?: boolean;
  acceptsResume?: boolean;
  watch?: boolean;
  removeThrows?: boolean;
}
interface Scenario {
  name: string;
  backend?: BackendOptions;
  /** 기본 대상 */
  target?: { sandbox?: string; gateway?: boolean; resume?: string | null };
  steps: Step[];
}

const SESSIONS = new Map<string, string>();
let scenarioNo = 0;
const sessionId = (name: string | undefined): string => {
  const key = `${scenarioNo}:${name ?? 'a'}`;
  let id = SESSIONS.get(key);
  if (!id) SESSIONS.set(key, (id = `vec-${scenarioNo}-${name ?? 'a'}`));
  return id;
};

/** 2000자가 넘는 메시지는 글자 수와 SHA-256으로 줄여 적는다(Rust도 같은 규칙으로 줄여 견준다) */
const compact = (json: string): string => (json.length > 2000 ? `<${json.length}:${createHash('sha256').update(json).digest('hex')}>` : json);

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const repeatText = (value: unknown): string => {
  const repeat = value as Repeat;
  return repeat.text.repeat(repeat.count);
};

// ── 가짜 PTY·백엔드 ─────────────────────────────────────────────────

class FakeTerminal implements AgentTerminal {
  #data: Array<(chunk: Buffer) => void> = [];
  #exit: Array<(code: number | null) => void> = [];
  constructor(
    readonly no: number,
    readonly container: string,
    readonly id: string,
    private readonly log: (line: string) => void,
  ) {}
  write(data: string) {
    this.log(`term${this.no}:write:${JSON.stringify(data.length > 64 ? `${data.slice(0, 16)}…(${Buffer.byteLength(data, 'utf8')}B)` : data)}`);
  }
  async resize(size: TerminalSize) {
    this.log(`term${this.no}:resize:${size.cols}x${size.rows}`);
  }
  onData(listener: (chunk: Buffer) => void) {
    this.#data.push(listener);
  }
  onExit(listener: (code: number | null) => void) {
    this.#exit.push(listener);
  }
  close() {
    this.log(`term${this.no}:close`);
  }
  emit(chunk: Buffer) {
    for (const listener of this.#data) listener(chunk);
  }
  exit(code: number | null) {
    for (const listener of this.#exit) listener(code);
  }
}

async function runScenario(scenario: Scenario) {
  scenarioNo += 1;
  const options = scenario.backend ?? {};
  const calls: string[] = [];
  const events: Array<{ sub: string; json: string }> = [];
  const results: unknown[] = [];
  const terminals: FakeTerminal[] = [];
  const subs = new Map<string, () => void>();
  const pending = new Map<string, Promise<unknown>>();
  let holdRelease: (() => void) | undefined;
  let holdPromise: Promise<void> | undefined;
  let alive = true;
  let report: ((reason: string) => void) | undefined;

  const backend: TerminalBackend = {
    async prepare(target, gateway) {
      calls.push(`prepare:${target.sandboxId}:gw=${gateway !== undefined}`);
      if (options.hold) {
        holdPromise = new Promise<void>((resolve) => {
          holdRelease = resolve;
        });
        await holdPromise;
      }
      if (options.prepareThrows) throw new Error(options.prepareThrows);
      return `${target.sandboxId}-place`;
    },
    open(place, opts) {
      calls.push(`open:${place}:${opts.id}:${opts.size.cols}x${opts.size.rows}:prompt=${opts.initialPrompt === undefined ? 'none' : JSON.stringify(opts.initialPrompt)}:resume=${opts.resumeConversation === undefined ? 'none' : JSON.stringify(opts.resumeConversation)}`);
      const terminal = new FakeTerminal(terminals.length, place, opts.id, (line) => calls.push(line));
      terminals.push(terminal);
      return terminal;
    },
    async remove(sandboxId) {
      calls.push(`remove:${sandboxId}`);
      if (options.removeThrows) throw new Error('remove failed');
    },
    async reachable(place) {
      calls.push(`reachable:${place}`);
      return options.unreachable !== true;
    },
    unreachable: '관문에 닿지 못합니다(시험용 글)',
    ...(options.acceptsPrompt ? { acceptsInitialPrompt: true } : {}),
    ...(options.acceptsResume ? { acceptsResume: true } : {}),
    ...(options.preflight !== undefined || options.preflightThrows !== undefined
      ? {
          preflight: async () => {
            calls.push('preflight');
            if (options.preflightThrows) throw new Error(options.preflightThrows);
            return options.preflight;
          },
        }
      : {}),
    ...(options.watch
      ? {
          watch: (place: string, _terminal: AgentTerminal, _target: TerminalTarget, rep: (reason: string) => void): WatchStop => {
            calls.push(`watch:start:${place}`);
            report = rep;
            return () => calls.push('watch:stop');
          },
        }
      : {}),
  };

  const makeTarget = (override: { sandbox?: string } = {}): TerminalTarget => {
    const spec = scenario.target ?? {};
    return {
      sandboxId: override.sandbox ?? spec.sandbox ?? 'sb1',
      root: '/work/root',
      projectId: 'p',
      alive: () => alive,
      ...(spec.gateway
        ? {
            gateway: async () => {
              calls.push('gateway');
              if (options.gatewayThrows) throw new Error(options.gatewayThrows);
              return { hookUrl: 'gw', hookToken: 't', mcpUrl: 'gw', mcpToken: 't' };
            },
          }
        : {}),
      ...(spec.resume !== undefined && spec.resume !== null
        ? {
            resumeConversation: () => {
              calls.push('resume-lookup');
              return spec.resume ?? undefined;
            },
          }
        : {}),
      onViolation: (reason: string) => calls.push(`violation:${reason}`),
    };
  };

  const settleResult = (promise: Promise<unknown>) =>
    promise.then(
      (value) => ({ ok: value ?? null }),
      (error: unknown) => ({ error: { status: (error as { status?: number }).status ?? null, message: error instanceof Error ? error.message : String(error) } }),
    );

  for (const step of scenario.steps) {
    const id = sessionId(step.session);
    let result: unknown = null;
    switch (step.op) {
      case 'subscribe': {
        const sub = String(step.sub);
        subs.set(sub, subscribeSessionTerminal(id, (message: TerminalMessage) => events.push({ sub, json: compact(JSON.stringify(message)) })));
        break;
      }
      case 'unsubscribe':
        subs.get(String(step.sub))?.();
        subs.delete(String(step.sub));
        break;
      case 'open': {
        const size = { cols: step.cols as unknown, rows: step.rows as unknown };
        const run = openSessionTerminal(id, makeTarget(step.sandbox ? { sandbox: String(step.sandbox) } : {}), size, backend, step.prompt !== undefined ? { initialPrompt: String(step.prompt) } : {}).then((value) => value);
        if (step.call) pending.set(String(step.call), settleResult(run));
        else result = await settleResult(run);
        break;
      }
      case 'await':
        result = await pending.get(String(step.call));
        break;
      case 'release':
        holdRelease?.();
        break;
      case 'setAlive':
        alive = step.value === true;
        break;
      case 'emit': {
        const text = step.repeat !== undefined ? repeatText(step.repeat) : step.text !== undefined ? String(step.text) : undefined;
        terminals[Number(step.term ?? 0)]!.emit(text !== undefined ? Buffer.from(text, 'utf8') : Buffer.from(step.bytes as number[]));
        break;
      }
      case 'exit':
        terminals[Number(step.term ?? 0)]!.exit(step.code as number | null);
        break;
      case 'input':
        try {
          writeSessionTerminal(id, step.repeat !== undefined ? repeatText(step.repeat) : String(step.data));
          result = { ok: null };
        } catch (error) {
          result = { error: { status: (error as { status?: number }).status ?? null, message: (error as Error).message } };
        }
        break;
      case 'interrupt':
        interruptSessionTerminal(id);
        break;
      case 'resize':
        await resizeSessionTerminal(id, { cols: step.cols as unknown, rows: step.rows as unknown });
        break;
      case 'close':
        closeSessionTerminal(id);
        break;
      case 'dispose': {
        const run = disposeSessionTerminal(id, String(step.sandbox ?? scenario.target?.sandbox ?? 'sb1'), backend);
        if (step.call) pending.set(String(step.call), settleResult(run));
        else await run;
        break;
      }
      case 'cli':
        noteSessionTerminalCli(id, step.alive === true);
        break;
      case 'warn':
        warnSessionTerminal(id, String(step.message));
        break;
      case 'violation':
        report?.(String(step.reason));
        break;
      case 'presence': {
        const presence = sessionTerminalPresence(id);
        result = presence ? { cliAlive: presence.cliAlive, pending: presence.startPendingSince !== undefined } : null;
        break;
      }
      default:
        throw new Error(`모르는 단계: ${step.op}`);
    }
    await settle();
    results.push(result);
  }

  // 다음 사례에 번지지 않게 구독을 풀고 남은 터미널을 정리한다
  for (const stop of subs.values()) stop();
  for (const key of new Set([...scenario.steps.map((step) => step.session ?? 'a')])) await disposeSessionTerminal(sessionId(key), scenario.target?.sandbox ?? 'sb1', backend).catch(() => {});

  return { name: scenario.name, backend: options, target: scenario.target ?? {}, steps: scenario.steps, expect: { events, calls, results } };
}

// ── 사례 ────────────────────────────────────────────────────────────

const KOR = '한글 출력\r\n';
const scenarios: Scenario[] = [
  {
    name: 'basic-flow: 구독 → 열기 → 출력 → 크기 → 입력 → 늦은 구독자 재생 → 끝 → 재접속 재생 → 다시 열기',
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'emit', bytes: [0x1b, 0x5b, 0x32, 0x4a] },
      { op: 'emit', text: KOR },
      { op: 'subscribe', sub: 'late' },
      { op: 'resize', cols: 132, rows: 45 },
      { op: 'subscribe', sub: 'after-resize' },
      { op: 'input', data: 'ls\r' },
      { op: 'exit', code: 0 },
      { op: 'subscribe', sub: 'after-exit' },
      { op: 'input', data: 'x' },
      { op: 'open', cols: 80, rows: 24 },
      { op: 'emit', term: 1, text: 'again' },
      { op: 'unsubscribe', sub: 'late' },
      { op: 'emit', term: 1, text: 'more' },
      { op: 'presence' },
    ],
  },
  {
    name: 'concurrent-open: 동시에 열면 prepare·open은 한 번, 둘째는 같은 결과(false)',
    backend: { hold: true, acceptsPrompt: true },
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', call: 'o1', cols: 100, rows: 30, prompt: 'first' },
      { op: 'open', call: 'o2', cols: 100, rows: 30, prompt: 'second' },
      { op: 'subscribe', sub: 'mid' },
      { op: 'release' },
      { op: 'await', call: 'o1' },
      { op: 'await', call: 'o2' },
      { op: 'open', cols: 132, rows: 45, prompt: 'third' },
    ],
  },
  {
    name: 'concurrent-open-fails: 열기가 실패하면 기다리던 쪽도 같은 오류로 던지고, 다시 열 수 있다',
    backend: { hold: true, prepareThrows: '준비 실패(시험용)' },
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', call: 'o1', cols: 100, rows: 30 },
      { op: 'open', call: 'o2', cols: 100, rows: 30 },
      { op: 'release' },
      { op: 'await', call: 'o1' },
      { op: 'await', call: 'o2' },
      { op: 'presence' },
      { op: 'subscribe', sub: 'after' },
    ],
  },
  {
    name: 'open-sizes: 열기·크기 변경의 창 크기 규칙(cols 20..400, rows 5..200, 소수는 내림, 숫자가 아니면 기본 100x30)',
    steps: [
      { op: 'open', cols: 5, rows: 1 },
      { op: 'resize', cols: 1000, rows: 1000 },
      { op: 'resize', cols: 100.9, rows: 30.9 },
      { op: 'resize', cols: -3, rows: -3 },
      { op: 'resize', cols: '120', rows: null },
      { op: 'resize', cols: 400, rows: 200 },
      { op: 'resize', cols: 20, rows: 5 },
      { op: 'resize' },
      { op: 'open', cols: 99999, rows: 99999 },
      { op: 'subscribe', sub: 'a' },
      { op: 'close' },
      { op: 'resize', cols: 50, rows: 50 },
      { op: 'open' },
      { op: 'subscribe', sub: 'b' },
    ],
  },
  {
    name: 'replay-cap: 재생 버퍼 512KiB 자르기(덩어리 단위, 맨 앞부터, 하나뿐이면 안 버림, 빈 덩어리도 센다)',
    steps: [
      { op: 'open', cols: 100, rows: 30 },
      { op: 'emit', repeat: { text: 'a', count: 200 * 1024 } },
      { op: 'emit', repeat: { text: 'b', count: 200 * 1024 } },
      { op: 'subscribe', sub: 'two-chunks' },
      { op: 'emit', repeat: { text: 'c', count: 200 * 1024 } },
      { op: 'subscribe', sub: 'dropped-first' },
      { op: 'emit', repeat: { text: 'd', count: 600 * 1024 } },
      { op: 'subscribe', sub: 'single-huge' },
      { op: 'emit', text: '' },
      { op: 'subscribe', sub: 'empty-chunk-kept' },
      { op: 'emit', text: 'tail' },
      { op: 'subscribe', sub: 'tail' },
    ],
  },
  {
    name: 'stale-exit: 닫고 새로 연 뒤 옛 터미널의 늦은 종료는 새 터미널을 지우지 않는다',
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'cli', alive: true },
      { op: 'close' },
      { op: 'emit', term: 0, text: 'late-after-close' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'cli', alive: true },
      { op: 'exit', term: 0, code: 1 },
      { op: 'input', data: 'still-new' },
      { op: 'presence' },
      { op: 'exit', term: 1, code: null },
      { op: 'presence' },
      { op: 'input', data: 'gone' },
    ],
  },
  {
    name: 'sandbox-change: 샌드박스가 바뀐 채 다시 열면 옛 터미널을 닫고 옛 것을 지우며 재생 버퍼를 비우고 구독자는 둔다',
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'emit', text: 'old-output' },
      { op: 'cli', alive: true },
      { op: 'open', sandbox: 'sb2', cols: 100, rows: 30 },
      { op: 'emit', term: 1, text: 'new-output' },
      { op: 'subscribe', sub: 'late' },
    ],
  },
  {
    name: 'open-refusals: 열기 전 거절과 실패(preflight 거절 409, 게이트웨이·prepare·닿지 않음 502)',
    backend: { preflight: '이 CLI는 띄울 수 없습니다(시험용 거절)' },
    target: { gateway: true },
    steps: [{ op: 'subscribe', sub: 'a' }, { op: 'open', cols: 100, rows: 30 }, { op: 'presence' }],
  },
  {
    name: 'preflight-throws: 검사가 던지면 502',
    backend: { preflightThrows: '검사 실패(시험용)' },
    steps: [{ op: 'subscribe', sub: 'a' }, { op: 'open', cols: 100, rows: 30 }],
  },
  {
    name: 'gateway-fails: 관문을 못 띄우면 열지 않는다',
    backend: { gatewayThrows: '관문 실패(시험용)' },
    target: { gateway: true },
    steps: [{ op: 'subscribe', sub: 'a' }, { op: 'open', cols: 100, rows: 30 }],
  },
  {
    name: 'unreachable: 관문에 닿지 못하면 안내 글로 거절하고 터미널을 만들지 않는다',
    backend: { unreachable: true },
    target: { gateway: true },
    steps: [{ op: 'subscribe', sub: 'a' }, { op: 'open', cols: 100, rows: 30 }, { op: 'presence' }],
  },
  {
    name: 'gateway-ok: 관문이 있으면 먼저 띄우고 prepare에 넘기고 닿는지 확인한 뒤 연다',
    target: { gateway: true },
    steps: [{ op: 'subscribe', sub: 'a' }, { op: 'open', cols: 100, rows: 30 }],
  },
  {
    name: 'alive-before: 세션이 이미 멈췄으면 아무것도 준비하지 않는다',
    steps: [{ op: 'setAlive', value: false }, { op: 'subscribe', sub: 'a' }, { op: 'open', cols: 100, rows: 30 }],
  },
  {
    name: 'alive-after-prepare: 준비하는 동안 세션이 멈추면 방금 준비한 것을 지우고 열지 않는다',
    backend: { hold: true },
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', call: 'o1', cols: 100, rows: 30 },
      { op: 'setAlive', value: false },
      { op: 'release' },
      { op: 'await', call: 'o1' },
    ],
  },
  {
    name: 'alive-after-prepare-remove-throws: 그때 지우기가 던져도 같은 오류로 끝난다',
    backend: { hold: true, removeThrows: true },
    steps: [
      { op: 'open', call: 'o1', cols: 100, rows: 30 },
      { op: 'setAlive', value: false },
      { op: 'release' },
      { op: 'await', call: 'o1' },
    ],
  },
  {
    name: 'input-limits: 입력은 UTF-8 바이트로 256KiB까지(글자 수가 아니다), 터미널이 없으면 409, Esc 보내기',
    steps: [
      { op: 'input', data: 'no-terminal' },
      { op: 'interrupt' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'input', repeat: { text: '한', count: 90000 } },
      { op: 'input', repeat: { text: 'a', count: 256 * 1024 } },
      { op: 'input', repeat: { text: 'a', count: 256 * 1024 + 1 } },
      { op: 'input', repeat: { text: '한', count: 87381 } },
      { op: 'input', repeat: { text: '한', count: 87382 } },
      { op: 'input', data: '' },
      { op: 'interrupt' },
    ],
  },
  {
    name: 'cli-flag: CLI가 떴다는 알림은 터미널이 열려 있을 때만 받고, 닫히거나 끝나면 거짓으로 돌린다',
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'cli', alive: true },
      { op: 'presence' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'cli', alive: true },
      { op: 'cli', alive: true },
      { op: 'presence' },
      { op: 'cli', alive: false },
      { op: 'cli', alive: true },
      { op: 'exit', code: 7 },
      { op: 'presence' },
      { op: 'subscribe', sub: 'b' },
    ],
  },
  {
    name: 'start-pending: 첫 요청을 인자로 넘겨 연 터미널은 CLI가 떴다고 알려 올 때까지 시작을 기다린다',
    backend: { acceptsPrompt: true },
    steps: [{ op: 'open', cols: 100, rows: 30, prompt: 'do it' }, { op: 'presence' }, { op: 'cli', alive: true }, { op: 'presence' }, { op: 'close' }, { op: 'open', cols: 100, rows: 30, prompt: 'again' }, { op: 'presence' }, { op: 'close' }, { op: 'presence' }],
  },
  {
    name: 'prompt-not-accepted: 첫 요청을 받지 않는 백엔드에는 넘기지 않고 false를 돌려준다',
    steps: [{ op: 'open', cols: 100, rows: 30, prompt: 'ignored' }, { op: 'presence' }],
  },
  {
    name: 'resume-rules: 지난 대화는 이 프로세스에서 처음 열 때만, 첫 요청이 없을 때만 이어 붙인다',
    backend: { acceptsResume: true, acceptsPrompt: true },
    target: { resume: 'conv-1' },
    steps: [
      { op: 'open', cols: 100, rows: 30 },
      { op: 'close' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'close' },
      { op: 'open', sandbox: 'sb2', cols: 100, rows: 30, prompt: 'p' },
      { op: 'close' },
      { op: 'open', sandbox: 'sb3', cols: 100, rows: 30 },
    ],
  },
  {
    name: 'resume-not-accepted: 받지 않는 백엔드는 대화 id를 묻지도 않는다',
    target: { resume: 'conv-1' },
    steps: [{ op: 'open', cols: 100, rows: 30 }],
  },
  {
    name: 'dispose-waits-opening: 여는 중에 정리가 오면 열기가 끝나기를 기다렸다가 닫고 지운다',
    backend: { hold: true },
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', call: 'o1', cols: 100, rows: 30 },
      { op: 'dispose', call: 'd1', sandbox: 'sb1' },
      { op: 'release' },
      { op: 'await', call: 'o1' },
      { op: 'await', call: 'd1' },
      { op: 'presence' },
      { op: 'subscribe', sub: 'fresh' },
      { op: 'emit', text: 'after-dispose' },
    ],
  },
  {
    name: 'dispose-unopened: 연 적이 없어도 준비한 것은 지운다. 없던 세션은 그대로 둔다',
    steps: [{ op: 'dispose', sandbox: 'sb9' }, { op: 'presence' }, { op: 'subscribe', sub: 'a' }, { op: 'dispose', sandbox: 'sb9' }, { op: 'presence' }, { op: 'subscribe', sub: 'b' }],
  },
  {
    name: 'dispose-remove-throws: 지우기가 던져도 정리는 끝난다',
    backend: { removeThrows: true },
    steps: [{ op: 'open', cols: 100, rows: 30 }, { op: 'dispose', sandbox: 'sb1' }, { op: 'presence' }],
  },
  {
    name: 'unsubscribe-cleanup: 구독자가 0이고 터미널·열기·재생 버퍼가 모두 비었을 때만 상태를 지운다',
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'presence' },
      { op: 'unsubscribe', sub: 'a' },
      { op: 'presence' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'subscribe', sub: 'b' },
      { op: 'unsubscribe', sub: 'b' },
      { op: 'presence' },
      { op: 'exit', code: 0 },
      { op: 'subscribe', sub: 'c' },
      { op: 'unsubscribe', sub: 'c' },
      { op: 'presence' },
      { op: 'emit', term: 0, text: 'x' },
      { op: 'subscribe', sub: 'd' },
      { op: 'unsubscribe', sub: 'd' },
      { op: 'presence' },
    ],
  },
  {
    name: 'warn: 경고는 그 세션 상태가 있을 때만 구독자에게 간다(다시 연결한 화면에는 되풀이하지 않는다)',
    steps: [{ op: 'warn', message: 'nobody' }, { op: 'subscribe', sub: 'a' }, { op: 'warn', message: '경고 "인용" \\ 줄\n바꿈' }, { op: 'subscribe', sub: 'b' }],
  },
  {
    name: 'watch: 감시는 열린 뒤에 시작하고 위반은 경고와 onViolation으로, 끝나거나 닫히거나 정리되면 한 번 멈춘다',
    backend: { watch: true },
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'violation', reason: '관문 파일이 바뀌었습니다' },
      { op: 'exit', code: 0 },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'close' },
      { op: 'open', cols: 100, rows: 30 },
      { op: 'dispose', sandbox: 'sb1' },
    ],
  },
  {
    name: 'sessions-isolated: 세션마다 상태는 따로다',
    steps: [
      { op: 'subscribe', sub: 'a', session: 'a' },
      { op: 'subscribe', sub: 'b', session: 'b' },
      { op: 'open', session: 'a', cols: 100, rows: 30 },
      { op: 'emit', term: 0, text: 'only-a' },
      { op: 'open', session: 'b', cols: 90, rows: 20 },
      { op: 'emit', term: 1, text: 'only-b' },
      { op: 'close', session: 'a' },
      { op: 'subscribe', sub: 'late-b', session: 'b' },
      { op: 'subscribe', sub: 'late-a', session: 'a' },
    ],
  },
  {
    name: 'sandbox-change-while-opening: 열기 중인 세션에 다른 샌드박스의 열기가 오면 옛 것을 지우고 열기 중인 것을 기다린다(Node는 옛 샌드박스의 터미널을 새 이름 아래 받는다)',
    backend: { hold: true },
    steps: [
      { op: 'subscribe', sub: 'a' },
      { op: 'open', call: 'o1', cols: 100, rows: 30 },
      { op: 'open', call: 'o2', sandbox: 'sb2', cols: 100, rows: 30 },
      { op: 'release' },
      { op: 'await', call: 'o1' },
      { op: 'await', call: 'o2' },
      { op: 'subscribe', sub: 'late' },
    ],
  },
  {
    name: 'late-subscribe-while-opening: 열기 중에 붙은 구독자는 opening 상태를 받고 이어서 open을 받는다',
    backend: { hold: true },
    steps: [{ op: 'open', call: 'o1', cols: 100, rows: 30 }, { op: 'subscribe', sub: 'mid' }, { op: 'release' }, { op: 'await', call: 'o1' }],
  },
];

const out = [];
for (const scenario of scenarios) out.push(await runScenario(scenario));
writeFileSync(OUT, `${JSON.stringify({ generatedBy: 'gen-terminal-core-vectors.ts', scenarios: out }, null, 1)}\n`);
console.log(`${out.length}개 사례를 ${OUT}에 적었습니다`);
process.exit(0);
