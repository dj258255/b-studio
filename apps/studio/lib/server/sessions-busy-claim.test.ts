import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioEvent } from '../studio-events';

/**
 * 세션이 "바쁜지"를 코어의 점유가 정한다(ADR-207, 4f B3a). 옛 코드가 `snapshot.running`·`session.run`으로 정하던 때의 틈을 시험으로 고정한다.
 * 샌드박스(Docker)와 세션 터미널은 가짜이고, 샌드박스 내리기·체크포인트 지문 계산은 시험이 붙잡았다 푼다(실제 모델·docker·네트워크 없음).
 */
const fake = vi.hoisted(() => ({
  root: '',
  destroyCalls: 0,
  destroyGate: undefined as Promise<void> | undefined,
}));

vi.mock('@jangseung/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/sandbox')>();
  const sandbox = {
    id: 'studio-busy-fake-abcdef',
    name: 'fake',
    async start() {
      return [];
    },
    async restart(service: string) {
      return { service, containerPort: 8080, url: 'http://127.0.0.1:1' };
    },
    async sync() {
      return { elapsedMs: 0, checks: 1 };
    },
    async endpoint(service: string) {
      return { service, containerPort: 8080, url: 'http://127.0.0.1:1' };
    },
    async state() {
      return 'running';
    },
    async stats() {
      return [];
    },
    async *logs() {
      await new Promise(() => {});
    },
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execToFile() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execFromFile() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    redact: (text: string) => text,
    findSecrets: () => [],
    async callExternal() {
      return { decision: 'deny' as const, status: 404, body: '', masked: 0 };
    },
    async destroy() {
      fake.destroyCalls += 1;
      await fake.destroyGate;
    },
  } as unknown as Sandbox;
  return { ...actual, providerFromEnv: () => ({ name: 'fake', isolation: undefined, create: async () => sandbox }) };
});

vi.mock('./projects', () => ({
  findProject: async () => (await import('@jangseung/spec')).loadProject(fake.root),
}));

// 이 기계에 CLI가 깔려 있는지에 기대지 않는다(CI에는 없다). 세션 만들기의 준비 확인만 통과로 둔다
vi.mock('@jangseung/agent', async (importOriginal) => ({ ...(await importOriginal<typeof import('@jangseung/agent')>()), preflightClaudeCode: async () => ({ ok: true as const }) }));
vi.mock('./session-terminal', async () => (await import('./test-support/session-terminal-stub')).sessionTerminalStub());

import { createSession, getSnapshot, runReviewRound, stopSession, subscribe, terminalGatewayHandlersForTest } from './sessions';

interface Internals {
  checkpoints: { baseStatus: unknown; repository: unknown; pendingFingerprint: unknown };
  snapshot: { repository?: unknown; running: boolean };
  git?: unknown;
  run?: { id: string; terminal?: unknown };
}

let root: string;
const saved = { mode: process.env.JANGSEUNG_MODE, backend: process.env.JANGSEUNG_BACKENDS, sessions: process.env.JANGSEUNG_SESSIONS_DIR, usage: process.env.JANGSEUNG_USAGE_DIR };
const opened: Array<() => void> = [];
const ids: string[] = [];

function internals(id: string): Internals {
  return (globalThis as { __bStudio?: { sessions: Map<string, Internals> } }).__bStudio!.sessions.get(id)!;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function until(condition: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`기다린 조건이 되지 않았습니다: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'b-studio-busy-claim-'));
  await mkdir(path.join(root, 'project', 'api'), { recursive: true });
  await writeFile(
    path.join(root, 'project', 'studio.yaml'),
    `version: 1
name: busyproj
services:
  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi }
review:
  auto: false
`,
  );
  await writeFile(path.join(root, 'project', 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
  fake.root = path.join(root, 'project');
  fake.destroyCalls = 0;
  fake.destroyGate = undefined;
  process.env.JANGSEUNG_MODE = 'api';
  process.env.JANGSEUNG_AUTH = 'none';
  process.env.JANGSEUNG_BACKENDS = 'claude-code';
  process.env.JANGSEUNG_SESSIONS_DIR = path.join(root, 'sessions');
  // 사람별 토큰 사용량도 이 시험의 임시 폴더에만 쓴다
  process.env.JANGSEUNG_USAGE_DIR = path.join(root, 'usage');
  Object.assign(process.env, { GIT_AUTHOR_NAME: 'busy', GIT_AUTHOR_EMAIL: 'busy@example.com', GIT_COMMITTER_NAME: 'busy', GIT_COMMITTER_EMAIL: 'busy@example.com' });
});

afterEach(async () => {
  for (const close of opened.splice(0)) close();
  for (const id of ids.splice(0)) await stopSession(id).catch(() => {});
});

afterAll(() => {
  for (const [key, value] of [['JANGSEUNG_MODE', saved.mode], ['JANGSEUNG_BACKENDS', saved.backend], ['JANGSEUNG_SESSIONS_DIR', saved.sessions], ['JANGSEUNG_USAGE_DIR', saved.usage]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function open(boot: 'on-demand' | 'eager'): Promise<{ id: string; events: StudioEvent[] }> {
  const id = (await createSession('busyproj', 'kim', 'copy', { backend: 'claude-code', boot })).id;
  ids.push(id);
  await until(() => getSnapshot(id)?.status === (boot === 'eager' ? 'ready' : 'idle'), `상태 ${boot}`);
  const events: StudioEvent[] = [];
  opened.push(subscribe(id, (event) => events.push(event)));
  return { id, events };
}

const STOP_TEXT = '중지된 세션입니다. 이어서 작업하면 새 샌드박스를 띄웁니다';

describe('결함 2: 멈추는 중에는 보조 작업을 시작하지 않는다', () => {
  it('멈추는 중에는 보조 작업(되돌리기 따위)도 시작하지 않는다', async () => {
    const { id } = await open('eager');
    const gate = deferred();
    fake.destroyGate = gate.promise;
    const stopping = stopSession(id);
    try {
      await until(() => fake.destroyCalls === 1, '샌드박스 내리기 시작');
      const { restoreCheckpoint } = await import('./sessions');
      expect(() => restoreCheckpoint(id, 'nope')).toThrowError(expect.objectContaining({ status: 409, message: STOP_TEXT }));
      expect(getSnapshot(id)?.running).toBe(false);
    } finally {
      gate.resolve();
    }
    await stopping;
  });
});

describe('결함 3: 기준 브랜치 따라잡기는 확인한 뒤 기다리기 전에 잡는다', () => {
  it('따라잡기가 `await`하는 사이 시작한 요청의 점유를 끝에서 풀지 못하고, 그 사이의 요청은 받지 않는다', async () => {
    const { id } = await open('eager');
    const session = internals(id);
    const gate = deferred();
    let baseStatusCalls = 0;
    // 따라잡기를 켜는 조건을 만든다: 저장소가 있고, 기억한 Git 상태가 있고, 기준 브랜치가 앞서 있다
    session.snapshot.repository = { base: 'main' };
    session.git = { branch: 'x', head: 'y' };
    session.checkpoints.baseStatus = async () => {
      baseStatusCalls += 1;
      await gate.promise;
      return { base: 'main', behind: 1, ahead: 0 };
    };
    let repositoryCalls = 0;
    session.checkpoints.repository = async () => {
      repositoryCalls += 1;
      if (repositoryCalls > 1) throw new Error('리뷰 시작 뒤는 이 시험의 관심 밖');
      return { pullRequestUrl: 'https://example.invalid/pr/1' };
    };

    const review = runReviewRound(id).catch(() => {});
    await until(() => baseStatusCalls === 1, '따라잡기 확인 시작');
    // 따라잡기가 기다리는 사이에 터미널의 요청이 들어온다
    const second = await terminalGatewayHandlersForTest(id).prompt({ prompt: '[읽기만] 구조를 알려줘' });
    gate.resolve();
    await review;
    await settle();

    // 따라잡기가 기다리기 전에 점유했으므로 그 사이의 요청은 받지 않는다(옛 코드는 받았고, 끝에서 그 요청의 `running`을 풀었다)
    expect(second.blocked).toContain('앞선 요청을 처리하는 중입니다');
    expect(session.run).toBeUndefined();
    // 따라잡기가 끝나면 점유가 풀려 새 요청을 받는다
    expect(getSnapshot(id)?.running).toBe(false);
    const third = await terminalGatewayHandlersForTest(id).prompt({ prompt: '[읽기만] 구조를 알려줘' });
    expect(third.blocked).toBeUndefined();
    expect(getSnapshot(id)?.running).toBe(true);
  });
});

describe('결함 4: 읽기 전용 터미널 실행은 지문을 기다리기 전에 잡는다', () => {
  it('지문을 기다리는 사이 들어온 두 번째 요청은 받지 않고, 첫 실행을 덮어쓰지 않는다', async () => {
    const { id } = await open('eager');
    const session = internals(id);
    const gate = deferred();
    const original = (session.checkpoints.pendingFingerprint as () => Promise<string>).bind(session.checkpoints);
    let held = 0;
    session.checkpoints.pendingFingerprint = async () => {
      if (new Error().stack?.includes('beginTerminalRun')) {
        held += 1;
        await gate.promise;
      }
      return original();
    };
    const gateway = terminalGatewayHandlersForTest(id);
    const prompting = gateway.prompt({ prompt: '[읽기만] 구조를 알려줘' });
    await until(() => held === 1, '지문 계산 시작');

    // 같은 사이에 들어온 두 번째 요청
    const secondPrompt = await gateway.prompt({ prompt: '[읽기만] 두 번째 요청' });
    gate.resolve();
    const answer = await prompting;
    await settle();

    // 터미널 실행이 지문을 기다리기 전에 점유했으므로 그 사이의 두 번째 요청은 받지 않고, 첫 실행을 덮어쓰지 않는다
    expect(secondPrompt.blocked).toContain('앞선 요청을 처리하는 중입니다');
    expect(answer.blocked).toBeUndefined();
    expect(session.run?.terminal).toBeDefined();
    expect(getSnapshot(id)?.running).toBe(true);
  });
});

describe('결함 4의 곁: 멈춘 세션은 터미널 실행을 열지 않는다', () => {
  it('지문을 기다리는 사이 세션이 멈추면 실행을 열지 않고 점유도 남지 않는다', async () => {
    const { id } = await open('eager');
    const session = internals(id);
    const gate = deferred();
    const original = (session.checkpoints.pendingFingerprint as () => Promise<string>).bind(session.checkpoints);
    let held = 0;
    session.checkpoints.pendingFingerprint = async () => {
      if (new Error().stack?.includes('beginTerminalRun')) {
        held += 1;
        await gate.promise;
      }
      return original();
    };
    const prompting = terminalGatewayHandlersForTest(id).prompt({ prompt: '[읽기만] 구조를 알려줘' });
    await until(() => held === 1, '지문 계산 시작');
    await stopSession(id);
    gate.resolve();
    const answer = await prompting;
    expect(answer.blocked).toContain('중지');
    expect(session.run).toBeUndefined();
    expect(getSnapshot(id)?.running).toBe(false);
  });
});
