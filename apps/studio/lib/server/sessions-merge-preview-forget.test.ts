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

vi.mock('./merge-preview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./merge-preview')>()),
  forgetPeer: () => {
    throw new Error('forgetPeer가 던졌습니다');
  },
}));

import { createSession, deleteSession, getSnapshot, stopSession } from './sessions';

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

describe('병합 미리 재생 정리가 던져도 멈추기·지우기는 끝난다', () => {
  it('stopSession과 deleteSession', async () => {
    await setupRepo();
    const id = (await createSession('verifyproj', 'kim', 'copy')).id;
    expect(await waitForReady(id)).toBe('ready');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await stopSession(id);
    expect(getSnapshot(id)!.status).toBe('stopped');
    await deleteSession(id);
    expect(getSnapshot(id)).toBeUndefined();
    expect(spy.mock.calls.filter((call) => String(call[0]).includes('병합 미리 재생 항목을 정리하지 못했습니다'))).toHaveLength(2);
    spy.mockRestore();
  }, 30_000);
});
