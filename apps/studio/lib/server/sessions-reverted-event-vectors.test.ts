import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import type { StudioEvent } from '@/lib/studio-events';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `reverted` 이벤트의 모양과 키 순서가 진짜 TS(`revertRunDetailed`가 `emit`한 것)와 같은지 보는 벡터(Rust `engine/revert_restart.rs`의 `reverted_event`, H6a-3, ADR-299).
 * 기대값은 진짜 세션 흐름이 내보낸 이벤트의 JSON 글자다. 손으로 쓰지 않는다. 세 갈래를 만든다: 일반(서비스를 다시 띄움), 사용자가 취소한 일반(`cancelled: true`), 켜지 않은 세션(host_only).
 *
 * 평소 실행: 이 시험은 지금 TS가 내는 이벤트가 `crates/jangseung-server/tests/vectors/reverted-event-vectors.json`과 같은지 본다(Rust 시험이 같은 파일을 읽는다).
 * 벡터를 다시 만들 때: `VECTOR_OUT=<경로> pnpm exec vitest run apps/studio/lib/server/sessions-reverted-event-vectors.test.ts` (그 경로에 쓰고 견주지 않는다).
 * 기계에 달린 값을 넣지 않는다: 보관본의 id·폴더 경로·만든 시각은 고정한 글자로 바꾼다(키 순서·구조는 그대로). 패치 글은 내용이 정해진 짧은 파일의 것이라 그대로 둔다.
 * 진짜로 하는 것: 파일 시스템의 git 저장소, 체크포인트, discard()의 백업, 되돌리기 순서. 가짜로 바꾸는 것: 샌드박스(Docker). 임시 폴더만 쓴다.
 */
const fake = vi.hoisted(() => ({ root: '' }));

vi.mock('@jangseung/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/sandbox')>();
  const sandbox = {
    id: 'studio-reverted-event-fake',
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
    async destroy() {},
  } as unknown as Sandbox;
  return { ...actual, providerFromEnv: () => ({ name: 'fake', isolation: undefined, create: async () => sandbox }) };
});

vi.mock('./projects', () => ({
  findProject: async () => (await import('@jangseung/spec')).loadProject(fake.root),
}));

vi.mock('./session-terminal', async () => (await import('./test-support/session-terminal-stub')).sessionTerminalStub());

import { cancelRun, createSession, getSnapshot, stopSession, subscribe } from './sessions';
import { failTerminalTurn, openTerminalRunWithFiles, terminalRunOf } from './test-support/terminal-run';

const VECTOR_FILE = new URL('../../../../crates/jangseung-server/tests/vectors/reverted-event-vectors.json', import.meta.url);

let root: string;
const saved = { mode: process.env.JANGSEUNG_MODE, sessions: process.env.JANGSEUNG_SESSIONS_DIR };

const STUDIO_YAML = `version: 1
name: revproj
services:
  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi }
workflow:
  required: [plan, implement, run, contract_check, checkpoint]
review:
  auto: false
`;

async function setupProject(): Promise<void> {
  const projectRoot = path.join(root, 'project');
  await mkdir(path.join(projectRoot, 'api/src'), { recursive: true });
  await writeFile(path.join(projectRoot, 'studio.yaml'), STUDIO_YAML);
  await writeFile(path.join(projectRoot, 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
  await writeFile(path.join(projectRoot, 'api/src/Order.java'), 'class Order {}\n');
  fake.root = projectRoot;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'b-studio-reverted-vec-'));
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

afterAll(async () => {
  if (saved.mode === undefined) delete process.env.JANGSEUNG_MODE;
  else process.env.JANGSEUNG_MODE = saved.mode;
  if (saved.sessions === undefined) delete process.env.JANGSEUNG_SESSIONS_DIR;
  else process.env.JANGSEUNG_SESSIONS_DIR = saved.sessions;
  if (root) await rm(root, { recursive: true, force: true });
});

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error('기대한 상태가 되지 않았습니다');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForStatus(id: string, wanted: string): Promise<void> {
  await waitFor(() => (getSnapshot(id)?.status === wanted ? true : undefined));
}

/** 기계에 달린 값(보관본의 id·폴더·시각)만 고정한 글자로 바꾼다. 키 순서·구조는 그대로 둔다 */
function sanitize(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitize(item, key));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, sanitize(item, name)]));
  if (typeof value === 'string' && ['id', 'runId', 'dir', 'path', 'createdAt', 'at', 'directory'].includes(key)) return `<${key}>`;
  return value;
}

interface Case {
  name: string;
  /** 진짜 TS가 낸 이벤트의 JSON 글자(보관본의 기계값만 바꿨다) */
  event: string;
}

async function capture(mode: 'normal' | 'cancel' | 'host_only' | 'unsettled'): Promise<string> {
  await setupProject();
  const id = (await createSession('revproj', 'kim', 'copy', { boot: 'eager' })).id;
  await waitForStatus(id, 'ready');
  const events: StudioEvent[] = [];
  const unsubscribe = subscribe(id, (event) => events.push(event));
  // 'unsettled': 파일을 쓰지 않고 취소한다. 준비되지 않은 서비스(`state != 'ready'`)만 다시 띄워서 보관본이 없는 모양이 나온다
  const run = mode === 'unsettled' ? terminalRunOf(id) : await openTerminalRunWithFiles(id, '메모 필드 추가', { 'api/src/Order.java': 'class Order { String memo; }\n' });
  if (mode === 'unsettled') {
    await run.gateway.prompt({ prompt: '[읽기만] 구조를 알려줘' });
    (globalThis as { __bStudio?: { sessions: Map<string, { snapshot: { services: Array<{ state: string }> } }> } }).__bStudio!.sessions.get(id)!.snapshot.services[0]!.state = 'starting';
  }
  // 켜지 않은 세션: 터미널 실행은 샌드박스를 켠 세션에서만 열리므로, 켠 적 없는 상태(`bootPromise` 없음)를 직접 만든다. 닫기와 되돌리기는 진짜 코드가 돈다
  if (mode === 'host_only') (globalThis as { __bStudio?: { sessions: Map<string, { bootPromise?: Promise<void> }> } }).__bStudio!.sessions.get(id)!.bootPromise = undefined;
  if (mode === 'cancel' || mode === 'unsettled') {
    const runId = await waitFor(() => events.find((event) => event.type === 'run_started')?.runId);
    cancelRun(id, runId);
  } else {
    await failTerminalTurn(run);
  }
  const reverted = await waitFor(() => events.find((event) => event.type === 'reverted'));
  unsubscribe();
  await stopSession(id).catch(() => {});
  return JSON.stringify(sanitize(JSON.parse(JSON.stringify(reverted))));
}

describe('reverted 이벤트의 모양과 키 순서', () => {
  it('진짜 TS가 낸 이벤트와 벡터 파일이 같다', async () => {
    const cases: Case[] = [];
    // 일반(서비스를 다시 띄움): 샌드박스를 켠 세션에서 요청이 API 오류로 끝나 되돌린다
    cases.push({ name: 'restart', event: await capture('normal') });
    // 사용자가 취소: `cancelled: true`가 키로 생긴다
    cases.push({ name: 'restart_cancelled', event: await capture('cancel') });
    // 켜지 않은 세션: 컨테이너가 없어 작업 복사본만 되돌린다(host_only 모양)
    cases.push({ name: 'host_only', event: await capture('host_only') });
    // 파일을 쓰지 않고 취소했고 준비되지 않은 서비스가 있다: 되돌린 파일이 없고 보관본(backup)이 없다
    cases.push({ name: 'restart_unsettled_no_backup', event: await capture('unsettled') });
    const text = `${JSON.stringify({ cases }, null, 1)}\n`;
    if (process.env.VECTOR_OUT) {
      await writeFile(process.env.VECTOR_OUT, text);
      return;
    }
    expect(text).toBe(await readFile(VECTOR_FILE, 'utf8'));
  }, 60_000);
});
