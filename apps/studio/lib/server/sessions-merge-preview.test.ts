import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Sandbox } from '@jangseung/sandbox';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = promisify(execFile);

/**
 * 같은 프로젝트 세션끼리 병합 미리 재생(ADR-267)을 실제 sessions.ts 코드로 끝까지 돌려 본다.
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

import { createSession, getSnapshot, sessionHistory, stopSession } from './sessions';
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

/** 파일을 바꾸고 터미널 실행을 끝낸다(채팅 경로 없이 체크포인트를 만든다) */
async function runWrite(id: string, content: string): Promise<void> {
  await completeTerminalRun(id, '주문에 메모 필드 추가', { 'api/src/Order.java': content });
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

describe('같은 프로젝트 세션끼리 병합 미리 재생(ADR-267)', () => {
  it('두 세션이 같은 파일을 다르게 고치면 양쪽에 알림과 스냅샷 항목이 남고, 체크포인트·게이트는 그대로다', async () => {
    await setupRepo();
    const a = (await createSession('verifyproj', 'kim', 'copy')).id;
    const b = (await createSession('verifyproj', 'kim', 'copy')).id;
    expect(await waitForReady(a)).toBe('ready');
    expect(await waitForReady(b)).toBe('ready');

    await runWrite(a, 'class Order { String fromA; }\n');
    // 상대는 아직 시작 체크포인트뿐이라 충돌이 없다
    await waitFor(() => getSnapshot(a)!.mergePreview?.[0]?.state === 'clean', 'A의 첫 재생');
    expect(notices(a).some((text) => text.includes('충돌하는 것으로 보입니다'))).toBe(false);

    await runWrite(b, 'class Order { String fromB; }\n');
    await waitFor(() => getSnapshot(b)!.mergePreview?.[0]?.state === 'conflict', 'B의 재생');
    await waitFor(() => getSnapshot(a)!.mergePreview?.[0]?.state === 'conflict', 'A 쪽 항목');

    const forB = getSnapshot(b)!.mergePreview![0]!;
    expect(forB).toMatchObject({ peer: a, state: 'conflict', files: ['api/src/Order.java'], total: 1 });
    expect(forB.mine).toBe(getSnapshot(b)!.checkpoints[0]!.sha);
    expect(forB.theirs).toBe(getSnapshot(a)!.checkpoints[0]!.sha);
    expect(getSnapshot(a)!.mergePreview![0]).toMatchObject({ peer: b, state: 'conflict' });
    expect(notices(b).filter((text) => text.includes('충돌하는 것으로 보입니다'))).toHaveLength(1);
    expect(notices(a).filter((text) => text.includes('충돌하는 것으로 보입니다'))).toHaveLength(1);

    // 알림만: 체크포인트는 시작 + 요청 하나씩이고 검증 기록은 그대로다
    for (const id of [a, b]) {
      const checkpoints = getSnapshot(id)!.checkpoints;
      expect(checkpoints).toHaveLength(2);
      expect(checkpoints[0]!.passedStages?.length).toBeGreaterThan(0);
    }

    // 한쪽이 멈추면 다른 쪽 표시에서도 빠진다
    await stopSession(b);
    expect(getSnapshot(b)!.mergePreview).toBeUndefined();
    expect(getSnapshot(a)!.mergePreview).toBeUndefined();
    // 멈춘 세션은 다음 재생의 상대가 아니다: A의 새 체크포인트는 B와 비교하지 않는다
    await runWrite(a, 'class Order { String fromA2; }\n');
    await waitFor(() => !getSnapshot(a)!.checkpoints[0]!.message.includes('시작'), 'A의 두 번째 체크포인트');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(getSnapshot(a)!.mergePreview).toBeUndefined();
    await stopSession(a).catch(() => {});
  }, 40_000);
});
