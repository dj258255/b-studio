import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Sandbox } from '@jangseung/sandbox';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = promisify(execFile);

/**
 * 체크포인트의 변경 크기 알림(ADR-269)을 실제 sessions.ts 코드로 끝까지 돌려 본다.
 * 진짜로 하는 것: 파일 시스템의 git 저장소, 세션 둘의 작업 복사본·체크포인트·검증 게이트, Rust 재생(napi).
 * 가짜로 바꾸는 것: 샌드박스(Docker)와 원격 GitHub API. 실제 네트워크·Docker 호출은 없다.
 */
const fake = vi.hoisted(() => ({
  root: '',
  sourceRoot: '',
  remote: '',
  execCalls: [] as string[][],
  createPullRequest: vi.fn(async () => ({ url: 'https://github.com/acme/verifyproj/pull/1', number: 1, created: true })),
}));

vi.mock('@jangseung/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/sandbox')>();
  const sandbox = {
    id: 'studio-merge-preview-fake',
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
    async *logs() {},
    async exec(_service: string, command: string[]) {
      fake.execCalls.push(command);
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
    async destroy() {},
  } as unknown as Sandbox;
  return { ...actual, providerFromEnv: () => ({ name: 'fake', isolation: undefined, create: async () => sandbox }) };
});

vi.mock('./projects', () => ({
  findProject: async () => (await import('@jangseung/spec')).loadProject(fake.root),
}));

vi.mock('@jangseung/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/agent')>();
  return { ...actual, createPullRequest: (...args: unknown[]) => (fake.createPullRequest as (...a: unknown[]) => unknown)(...args) };
});

vi.mock('./session-terminal', async () => (await import('./test-support/session-terminal-stub')).sessionTerminalStub());

import { CheckpointStore } from '@jangseung/agent';
import { createSession, getSnapshot, restoreCheckpoint, sessionChangeSize, sessionHistory, stopSession } from './sessions';
import { completeTerminalRun } from './test-support/terminal-run';

let root: string;
const saved = {
  mode: process.env.JANGSEUNG_MODE,
  sessions: process.env.JANGSEUNG_SESSIONS_DIR,
  gitName: process.env.JANGSEUNG_GIT_AUTHOR_NAME,
  gitEmail: process.env.JANGSEUNG_GIT_AUTHOR_EMAIL,
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args]);
  return stdout.trim();
}

function studioYaml(autoCatchUp?: boolean): string {
  return `version: 1
name: verifyproj
services:
  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi }
workflow:
  required: [plan, implement, run, contract_check, checkpoint]
review:
  auto: false
${autoCatchUp === undefined ? '' : `repository:\n  autoCatchUp: ${autoCatchUp}\n`}`;
}

/** 원격(bare) 저장소와, 거기서 시작한 프로젝트 폴더를 만든다. autoCatchUp을 생략하면 studio.yaml에 repository 절 자체를 넣지 않는다(기본값 켬을 그대로 확인한다) */
async function setupRepo({ autoCatchUp }: { autoCatchUp?: boolean } = {}): Promise<void> {
  const remote = path.join(root, 'orders.git');
  const source = path.join(root, 'project');
  await execFileAsync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  await execFileAsync('git', ['init', '-q', '-b', 'main', source]);
  await mkdir(path.join(source, 'api/src'), { recursive: true });
  await writeFile(path.join(source, 'studio.yaml'), studioYaml(autoCatchUp));
  await writeFile(path.join(source, 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
  await writeFile(path.join(source, 'api/src/Order.java'), 'class Order {}\n');
  await git(source, 'add', '-A');
  await git(source, 'commit', '-q', '-m', 'init');
  await git(source, 'remote', 'add', 'origin', remote);
  await git(source, 'push', '-q', 'origin', 'main');
  fake.root = source;
  fake.sourceRoot = source;
  fake.remote = remote;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'b-studio-merge-preview-'));
  fake.execCalls = [];
  fake.createPullRequest.mockClear();

  process.env.JANGSEUNG_MODE = 'api';
  process.env.JANGSEUNG_AUTH = 'none';
  process.env.JANGSEUNG_SESSIONS_DIR = path.join(root, 'sessions');
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: 'verify',
    GIT_AUTHOR_EMAIL: 'verify@example.com',
    GIT_COMMITTER_NAME: 'verify',
    GIT_COMMITTER_EMAIL: 'verify@example.com',
    JANGSEUNG_GIT_AUTHOR_NAME: 'verify',
    JANGSEUNG_GIT_AUTHOR_EMAIL: 'verify@example.com',
  });
});

afterAll(() => {
  const entries: Array<[string, string | undefined]> = [
    ['JANGSEUNG_MODE', saved.mode],
    ['JANGSEUNG_SESSIONS_DIR', saved.sessions],
    ['JANGSEUNG_GIT_AUTHOR_NAME', saved.gitName],
    ['JANGSEUNG_GIT_AUTHOR_EMAIL', saved.gitEmail],
  ];
  for (const [key, value] of entries) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function waitForReady(id: string, timeoutMs = 10_000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const status = getSnapshot(id)?.status ?? 'missing';
    if (status === 'ready' || status === 'failed' || status === 'stopped') return status;
    if (Date.now() - started > timeoutMs) throw new Error(`세션이 준비되지 않았습니다 (${status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function notices(id: string): string[] {
  return sessionHistory(id).flatMap((event) => (event.type === 'notice' ? [event.text] : []));
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`기다리던 일이 일어나지 않았습니다: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

const sizeNotices = (id: string): string[] => notices(id).filter((text) => text.includes('큰 변경일 수 있어'));

async function readySession(): Promise<string> {
  await setupRepo();
  const id = (await createSession('verifyproj', 'kim', 'copy')).id;
  expect(await waitForReady(id)).toBe('ready');
  return id;
}

/** 줄 수를 늘리는 파일 하나 */
const lines = (count: number): string => Array.from({ length: count }, (_, index) => `line ${index}`).join('\n') + '\n';
const manyFiles = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_, index) => [`api/src/gen/F${index}.java`, `class F${index} {}\n`]));

describe('체크포인트의 변경이 크면 나누기를 권하는 알림(ADR-269)', () => {
  it('문턱 아래는 알리지 않는다', async () => {
    const id = await readySession();
    await completeTerminalRun(id, '작은 변경', { ...manyFiles(18), 'api/src/Order.java': lines(370) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sizeNotices(id)).toEqual([]);
    expect(sessionChangeSize(id)).toBeUndefined();
    await stopSession(id).catch(() => {});
  }, 30_000);

  it('파일이 20개이면 알림을 한 번 내고, 체크포인트·게이트는 그대로다', async () => {
    const id = await readySession();
    await completeTerminalRun(id, '큰 변경', manyFiles(20));
    await waitFor(() => sizeNotices(id).length === 1, '알림');
    expect(sizeNotices(id)[0]).toContain('파일 20개');
    const checkpoint = getSnapshot(id)!.checkpoints[0]!;
    expect(sessionChangeSize(id)).toMatchObject({ sha: checkpoint.sha, files: 20 });
    expect(getSnapshot(id)!.checkpoints).toHaveLength(2);
    expect(checkpoint.passedStages?.length).toBeGreaterThan(0);
    await stopSession(id).catch(() => {});
  }, 30_000);

  it('줄이 400(추가 399 + 삭제 1)이면 알리고, 다음에 작은 체크포인트가 남으면 표시는 사라진다', async () => {
    const id = await readySession();
    await completeTerminalRun(id, '긴 변경', { 'api/src/Order.java': lines(399) });
    await waitFor(() => sessionChangeSize(id) !== undefined, '표시');
    expect(sessionChangeSize(id)).toMatchObject({ lines: 400 });
    await completeTerminalRun(id, '작은 변경', { 'api/src/Order.java': lines(400) });
    await waitFor(() => getSnapshot(id)!.checkpoints.length === 3, '두 번째 체크포인트');
    await waitFor(() => sessionChangeSize(id) === undefined, '표시 사라짐');
    expect(sizeNotices(id)).toHaveLength(1);
    await stopSession(id).catch(() => {});
  }, 30_000);

  it('큰 체크포인트가 더는 최신이 아니게 되면(되돌리기) 표시도 사라진다', async () => {
    const id = await readySession();
    const start = getSnapshot(id)!.checkpoints[0]!.sha;
    await completeTerminalRun(id, '큰 변경', manyFiles(25));
    await waitFor(() => sessionChangeSize(id) !== undefined, '표시');
    restoreCheckpoint(id, start);
    await waitFor(() => getSnapshot(id)!.checkpoints[0]!.sha === start, '되돌림');
    expect(sessionChangeSize(id)).toBeUndefined();
    await stopSession(id).catch(() => {});
  }, 30_000);

  it('잠금 파일의 큰 변경은 세지 않는다', async () => {
    const id = await readySession();
    await completeTerminalRun(id, '의존성만', { 'api/pnpm-lock.yaml': lines(5000), 'api/Cargo.lock': lines(900) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sizeNotices(id)).toEqual([]);
    expect(sessionChangeSize(id)).toBeUndefined();
    await stopSession(id).catch(() => {});
  }, 30_000);

  it('셀 수 없으면(앞 체크포인트가 없거나 읽을 수 없는 출력) 0으로 세지 않고 알리지도 않는다', async () => {
    const spy = vi.spyOn(CheckpointStore.prototype, 'changeNumstat').mockResolvedValueOnce(undefined).mockResolvedValueOnce('깨진 출력\0');
    const id = await readySession();
    await completeTerminalRun(id, '큰 변경 1', manyFiles(25));
    await waitFor(() => spy.mock.calls.length >= 1, '첫 계산');
    await completeTerminalRun(id, '큰 변경 2', { ...manyFiles(25), 'api/src/Extra.java': 'class Extra {}\n' });
    await waitFor(() => spy.mock.calls.length >= 2, '둘째 계산');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sizeNotices(id)).toEqual([]);
    expect(sessionChangeSize(id)).toBeUndefined();
    await stopSession(id).catch(() => {});
  }, 30_000);

  it('계산이 던져도 체크포인트는 남고 요청은 끝난다(로그만 남긴다)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(CheckpointStore.prototype, 'changeNumstat').mockRejectedValue(new Error('git 실패'));
    const id = await readySession();
    await completeTerminalRun(id, '큰 변경', manyFiles(25));
    await waitFor(() => log.mock.calls.some((call) => String(call[0]).includes('변경 크기')), '로그');
    const checkpoints = getSnapshot(id)!.checkpoints;
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[0]!.passedStages?.length).toBeGreaterThan(0);
    expect(sizeNotices(id)).toEqual([]);
    await stopSession(id).catch(() => {});
  }, 30_000);
});
