import type { AgentTerminal } from '@jangseung/sandbox';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeSessionTerminal, disposeSessionTerminal, openSessionTerminal, subscribeSessionTerminal, type TerminalBackend, type TerminalMessage, type TerminalTarget } from './session-terminal';
import { settleScrollbackStops, SCROLLBACK_MARK } from './session-terminal-scrollback';

class FakeTerminal implements AgentTerminal {
  readonly id = 'main';
  #data: Array<(chunk: Buffer) => void> = [];
  #exit: Array<(code: number | null) => void> = [];
  write(): void {}
  async resize(): Promise<void> {}
  onData(listener: (chunk: Buffer) => void): void {
    this.#data.push(listener);
  }
  onExit(listener: (code: number | null) => void): void {
    this.#exit.push(listener);
  }
  close(): void {}
  emit(text: string): void {
    for (const listener of this.#data) listener(Buffer.from(text, 'utf8'));
  }
  exit(code: number | null): void {
    for (const listener of this.#exit) listener(code);
  }
}

function backend() {
  const terminals: FakeTerminal[] = [];
  const fake: TerminalBackend = {
    async prepare(t) {
      return `${t.sandboxId}-agent`;
    },
    open() {
      const terminal = new FakeTerminal();
      terminals.push(terminal);
      return terminal;
    },
    async remove() {},
    async reachable() {
      return true;
    },
    unreachable: 'unreachable',
  };
  return { backend: fake, terminals };
}

const decode = (messages: TerminalMessage[]) => messages.flatMap((message) => (message.kind === 'data' ? [Buffer.from(message.data, 'base64').toString('utf8')] : [])).join('');
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
/** 서버 프로세스를 새로 띄운 것처럼 터미널 상태(전역 맵)를 비운다. 디스크의 파일은 그대로다 */
const restartServer = () => (globalThis as { __bStudioTerminals?: Map<string, unknown> }).__bStudioTerminals?.clear();

let dir: string;
let file: string;
let id: string;
let counter = 0;
let redactCalls: string[];
const KEY = 'sk-live-ABCDEFGHIJKLMNOPQRSTUV';

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'b-studio-scrollback-flow-'));
  await mkdir(path.join(dir, '.git'), { recursive: true });
  file = path.join(dir, '.git', 'b-studio', 'terminal-scrollback', 'screen.txt');
  id = `scrollback-flow-${++counter}`;
  redactCalls = [];
});
afterEach(async () => {
  await settleScrollbackStops();
  restartServer();
  await rm(dir, { recursive: true, force: true });
});

const target = (patch: Partial<TerminalTarget> = {}): TerminalTarget => ({
  sandboxId: `sb-${counter}`,
  root: dir,
  projectId: 'p',
  scrollback: {
    file,
    redact: (text) => {
      redactCalls.push(text);
      return text.split('MY-SESSION-SECRET').join('[가림]');
    },
  },
  ...patch,
});

describe('터미널 화면 꼬리를 디스크에 남긴다 (#1669)', () => {
  it('서버를 다시 띄워도(모듈 상태를 비워도) 지난 출력이 재생된다. 구분 줄이 끝에 붙는다', async () => {
    const first = backend();
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, first.backend);
    first.terminals[0]!.emit('지난 작업 결과\r\n두 번째 줄\r\n');
    closeSessionTerminal(id);
    await settleScrollbackStops();
    restartServer();

    const second = backend();
    const seen: TerminalMessage[] = [];
    subscribeSessionTerminal(id, (message) => seen.push(message));
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, second.backend);
    const replay = decode(seen);
    expect(replay).toContain('지난 작업 결과\r\n두 번째 줄\r\n');
    expect(replay).toContain(SCROLLBACK_MARK);
    expect(replay.indexOf('지난 작업 결과')).toBeLessThan(replay.indexOf(SCROLLBACK_MARK));
    // 늦게 붙은 화면도 같은 재생을 받는다
    const late: TerminalMessage[] = [];
    subscribeSessionTerminal(id, (message) => late.push(message));
    expect(decode(late)).toContain('지난 작업 결과');
    await disposeSessionTerminal(id, `sb-${counter}`, second.backend);
  });

  it('파일은 0600, 폴더는 0700이다', async () => {
    const run = backend();
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, run.backend);
    run.terminals[0]!.emit('내용\r\n');
    closeSessionTerminal(id);
    await settleScrollbackStops();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect((await readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('디스크에는 가린 글만 남는다: 세션이 아는 비밀 값과 모양으로 아는 키', async () => {
    const run = backend();
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, run.backend);
    run.terminals[0]!.emit(`값 MY-SESSION-SECRET 그리고 ${KEY}\r\nOPENAI_API_KEY=hunter2hunter2\r\n`);
    closeSessionTerminal(id);
    await settleScrollbackStops();
    const saved = await readFile(file, 'utf8');
    expect(saved).not.toContain('MY-SESSION-SECRET');
    expect(saved).not.toContain('ABCDEFGHIJKLMNOPQRSTUV');
    expect(saved).not.toContain('hunter2hunter2');
    expect(saved).toContain('[가림]');
  });

  it('가림 함수가 던지면 쓰지 않는다(옛 파일도 그대로)', async () => {
    const run = backend();
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, run.backend);
    run.terminals[0]!.emit('처음 화면\r\n');
    closeSessionTerminal(id);
    await settleScrollbackStops();
    const before = await readFile(file, 'utf8');
    restartServer();

    const next = backend();
    const failing = target({
      scrollback: {
        file,
        redact: () => {
          throw new Error('가림 실패');
        },
      },
    });
    await openSessionTerminal(id, failing, { cols: 80, rows: 24 }, next.backend);
    next.terminals[0]!.emit('비밀일지 모를 새 화면\r\n');
    closeSessionTerminal(id);
    await settleScrollbackStops();
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readFile(file, 'utf8')).not.toContain('새 화면');
  });

  it('가림을 줄 때까지(scrollback 없음) 아무것도 쓰지 않는다', async () => {
    const run = backend();
    await openSessionTerminal(id, target({ scrollback: undefined }), { cols: 80, rows: 24 }, run.backend);
    run.terminals[0]!.emit('남기지 않는다\r\n');
    closeSessionTerminal(id);
    await settleScrollbackStops();
    await expect(lstat(file)).rejects.toThrow();
  });

  it('파일이 링크이거나 상한을 넘으면 읽지 않고 빈 재생으로 시작한다. 기동은 막지 않는다', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    // 링크: 링크 너머의 글을 재생하지 않는다
    const outside = path.join(dir, 'outside.txt');
    await writeFile(outside, '밖의 비밀 글\n');
    await symlink(outside, file);
    const a = backend();
    const seenA: TerminalMessage[] = [];
    subscribeSessionTerminal(id, (message) => seenA.push(message));
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, a.backend);
    expect(decode(seenA)).toBe('');
    expect(a.terminals).toHaveLength(1);
    closeSessionTerminal(id);
    await settleScrollbackStops();
    restartServer();
    await rm(file, { force: true });

    // 상한 초과
    await writeFile(file, 'x'.repeat(256 * 1024 + 1), { mode: 0o600 });
    const b = backend();
    const seenB: TerminalMessage[] = [];
    subscribeSessionTerminal(id, (message) => seenB.push(message));
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, b.backend);
    expect(decode(seenB)).toBe('');
    await disposeSessionTerminal(id, `sb-${counter}`, b.backend);
  });

  it('옛 파일에 제어 문자가 섞여 있어도 재생에는 글자만 나간다', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '정상 줄\n\u001b[2J\u001b]0;제목\u0007‮뒤집기\n', { mode: 0o600 });
    const run = backend();
    const seen: TerminalMessage[] = [];
    subscribeSessionTerminal(id, (message) => seen.push(message));
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, run.backend);
    const replay = decode(seen);
    expect(replay).not.toMatch(/[\u001b\u0007‮]/);
    expect(replay).toContain('정상 줄');
    await disposeSessionTerminal(id, `sb-${counter}`, run.backend);
  });

  it('출력이 없으면 닫아도 옛 파일을 다시 쓰지 않는다(구분 줄이 쌓이지 않는다)', async () => {
    const first = backend();
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, first.backend);
    first.terminals[0]!.emit('한 번\r\n');
    closeSessionTerminal(id);
    await settleScrollbackStops();
    const saved = await readFile(file, 'utf8');
    restartServer();
    const second = backend();
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, second.backend);
    closeSessionTerminal(id);
    await settleScrollbackStops();
    expect(await readFile(file, 'utf8')).toBe(saved);
  });

  it('다시 띄운 뒤의 출력은 지난 꼬리 뒤에 이어 쌓인다', async () => {
    const first = backend();
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, first.backend);
    first.terminals[0]!.emit('첫째 날\r\n');
    closeSessionTerminal(id);
    await settleScrollbackStops();
    restartServer();
    const second = backend();
    await openSessionTerminal(id, target(), { cols: 80, rows: 24 }, second.backend);
    second.terminals[0]!.emit('둘째 날\r\n');
    closeSessionTerminal(id);
    await settleScrollbackStops();
    const saved = await readFile(file, 'utf8');
    expect(saved.indexOf('첫째 날')).toBeGreaterThanOrEqual(0);
    expect(saved.indexOf('첫째 날')).toBeLessThan(saved.indexOf(SCROLLBACK_MARK));
    expect(saved.indexOf(SCROLLBACK_MARK)).toBeLessThan(saved.indexOf('둘째 날'));
  });

  it('주기 저장: 닫기 전에도 일정 간격마다 바뀐 화면을 쓴다(출력마다 쓰지 않는다)', async () => {
    const run = backend();
    await openSessionTerminal(id, target({ scrollback: { file, redact: (t) => t, saveEveryMs: 60 } }), { cols: 80, rows: 24 }, run.backend);
    run.terminals[0]!.emit('주기 저장\r\n');
    await settle(40);
    await expect(lstat(file)).rejects.toThrow();
    await settle(300);
    expect(await readFile(file, 'utf8')).toContain('주기 저장');
    await disposeSessionTerminal(id, `sb-${counter}`, run.backend);
  });
});
