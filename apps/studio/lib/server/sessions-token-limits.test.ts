import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioEvent } from '../studio-events';

/**
 * 토큰 한도 판정(ADR-209): 요청 시작(터미널의 UserPromptSubmit 훅)이 사람별 사용량 파일의 합계로 한도를 판정하고, 파일을 읽을 수 없을 때도 한도가 조용히 꺼지지 않는다.
 * 샌드박스(Docker)와 세션 터미널은 가짜다(실제 모델·docker·네트워크 없음). 사용량 폴더는 임시 폴더만 쓴다.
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

import { createSession, getSnapshot, stopSession, subscribe, terminalGatewayHandlersForTest } from './sessions';

let root: string;
const saved = { mode: process.env.JANGSEUNG_MODE, backend: process.env.JANGSEUNG_BACKENDS, sessions: process.env.JANGSEUNG_SESSIONS_DIR, usage: process.env.JANGSEUNG_USAGE_DIR, limit: process.env.JANGSEUNG_USER_TOKEN_LIMIT };
const opened: Array<() => void> = [];
const ids: string[] = [];

async function until(condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error(`기다린 조건이 되지 않았습니다: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const usageFile = () => path.join(root, 'usage', 'tokens.json');

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'b-studio-token-limits-'));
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
  process.env.JANGSEUNG_USAGE_DIR = path.join(root, 'usage');
  process.env.JANGSEUNG_USER_TOKEN_LIMIT = '1000';
  Object.assign(process.env, { GIT_AUTHOR_NAME: 'busy', GIT_AUTHOR_EMAIL: 'busy@example.com', GIT_COMMITTER_NAME: 'busy', GIT_COMMITTER_EMAIL: 'busy@example.com' });
});

afterEach(async () => {
  for (const close of opened.splice(0)) close();
  for (const id of ids.splice(0)) await stopSession(id).catch(() => {});
});

afterAll(() => {
  for (const [key, value] of [['JANGSEUNG_MODE', saved.mode], ['JANGSEUNG_BACKENDS', saved.backend], ['JANGSEUNG_SESSIONS_DIR', saved.sessions], ['JANGSEUNG_USAGE_DIR', saved.usage], ['JANGSEUNG_USER_TOKEN_LIMIT', saved.limit]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function open(): Promise<{ id: string; events: StudioEvent[] }> {
  const id = (await createSession('busyproj', 'kim', 'copy', { backend: 'claude-code', boot: 'eager' })).id;
  ids.push(id);
  await until(() => getSnapshot(id)?.status === 'ready', '상태 ready');
  const events: StudioEvent[] = [];
  opened.push(subscribe(id, (event) => events.push(event)));
  return { id, events };
}

describe('요청 시작의 토큰 한도 판정(ADR-209)', () => {
  it('저장된 합계가 한도 이상이면 터미널의 요청을 막는다', async () => {
    const { id } = await open();
    await mkdir(path.join(root, 'usage'), { recursive: true });
    const day = new Date();
    const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    await writeFile(usageFile(), JSON.stringify({ version: 1, periods: { [key]: { kim: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } } }));
    const answer = await terminalGatewayHandlersForTest(id).prompt({ prompt: '구조를 설명해 줘' });
    expect(answer.blocked).toContain('오늘 쓸 수 있는 토큰 한도(1천)에 도달해 새 요청을 받지 않습니다');
    expect(getSnapshot(id)?.running).toBe(false);
  });

  it('사용량 파일이 깨졌으면 한도가 조용히 꺼지지 않고, 읽지 못했다고 던지며 요청을 시작하지 않는다', async () => {
    const { id } = await open();
    await mkdir(path.join(root, 'usage'), { recursive: true });
    await writeFile(usageFile(), '{깨진');
    // 판정을 못 하면 조용히 통과시키지 않고 던진다(관문이 오류로 답한다)
    await expect(terminalGatewayHandlersForTest(id).prompt({ prompt: '구조를 설명해 줘' })).rejects.toThrow(/tokens\.json/);
    expect(getSnapshot(id)?.running).toBe(false);
  });
});
