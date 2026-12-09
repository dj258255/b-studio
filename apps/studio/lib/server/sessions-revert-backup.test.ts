import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import type { StudioEvent } from '@/lib/studio-events';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 실행이 실패·중단(모델 오류, 턴 상한 등)해 작업 트리를 되돌릴 때, 그 실행이 바꾼 파일을 조용히 버리지 않고
 * DiscardBackup으로 보관한 뒤 대화에 안내하며, 같은 변경이 작업 트리에 다시 생기면 체크포인트가 아니라 미검증
 * 상태로 남아(git에 아직 커밋되지 않은 pending 변경) 다음 요청의 검증 게이트를 거쳐야 체크포인트로 남는지 본다.
 * 진짜로 하는 것: 파일 시스템의 git 저장소, 체크포인트, discard()의 백업. 가짜로 바꾸는 것: 샌드박스(Docker).
 */
const fake = vi.hoisted(() => ({ root: '', failRestart: false, restartGate: undefined as Promise<void> | undefined }));

vi.mock('@jangseung/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/sandbox')>();
  const sandbox = {
    id: 'studio-revert-backup-fake',
    name: 'fake',
    async start() {
      return [];
    },
    async restart(service: string) {
      // 되살린 변경이 이번에는 게이트를 통과하지 못하는 상황을 흉내 낸다(fake.failRestart)
      // 서비스가 기동하는 데 오래 걸리는 상황(Spring Boot)을 흉내 낸다(fake.restartGate)
      if (fake.restartGate) await fake.restartGate;
      if (fake.failRestart) throw new Error('재시작 실패(테스트)');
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

import { createSession, getSnapshot, stopSession, subscribe } from './sessions';
import { failTerminalTurn, openTerminalRunWithFiles, stopTerminalTurn, terminalRunOf } from './test-support/terminal-run';

let root: string;
const saved = {
  mode: process.env.JANGSEUNG_MODE,
  sessions: process.env.JANGSEUNG_SESSIONS_DIR,
};

function studioYaml(): string {
  return `version: 1
name: verifyproj
services:
  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi }
workflow:
  required: [plan, implement, run, contract_check, checkpoint]
review:
  auto: false
`;
}

async function setupProject(): Promise<void> {
  const projectRoot = path.join(root, 'project');
  await mkdir(path.join(projectRoot, 'api/src'), { recursive: true });
  await writeFile(path.join(projectRoot, 'studio.yaml'), studioYaml());
  await writeFile(path.join(projectRoot, 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
  await writeFile(path.join(projectRoot, 'api/src/Order.java'), 'class Order {}\n');
  fake.root = projectRoot;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'b-studio-revert-backup-'));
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
  if (saved.mode === undefined) delete process.env.JANGSEUNG_MODE;
  else process.env.JANGSEUNG_MODE = saved.mode;
  if (saved.sessions === undefined) delete process.env.JANGSEUNG_SESSIONS_DIR;
  else process.env.JANGSEUNG_SESSIONS_DIR = saved.sessions;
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

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error('기대한 상태가 되지 않았습니다');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 파일을 쓴 채 API 오류로 턴이 끝나(StopFailure 훅) 요청이 실패로 끝나기를 기다린다(채팅 경로 없이 세션 터미널 경로) */
async function failWriteAndWaitFinished(id: string, text: string, files: Record<string, string>, events: StudioEvent[]): Promise<void> {
  const before = events.length;
  const run = await openTerminalRunWithFiles(id, text, files);
  await failTerminalTurn(run);
  await waitFor(() => events.slice(before).find((event) => event.type === 'run_finished'));
}

/** 파일을 쓰지 않는 요청 하나를 터미널 경로로 하고(prompt → Stop) 닫히기를 기다린다. 마지막 Stop 훅의 답을 돌려준다 */
async function readOnlyTurnAndWaitFinished(id: string, text: string, events: StudioEvent[]) {
  const before = events.length;
  const run = terminalRunOf(id);
  await run.gateway.prompt({ prompt: text });
  let answer = await stopTerminalTurn(run, '이미 반영돼 있어 추가로 바꿀 필요가 없습니다.');
  // 게이트를 통과하지 못하면 터미널 경로는 피드백을 돌려 다시 시도하게 한다. 상한까지 돌려보낸 뒤에야 실패로 닫는다
  for (let retry = 0; retry < 6 && answer.feedback && !events.slice(before).some((event) => event.type === 'run_finished'); retry += 1) {
    answer = await stopTerminalTurn(run, '이미 반영돼 있어 추가로 바꿀 필요가 없습니다.');
  }
  await waitFor(() => events.slice(before).find((event) => event.type === 'run_finished'));
  return answer;
}

describe('실행 실패로 되돌릴 때 바꾼 파일을 보관하고 안내하며, 되살리면 미검증 상태로 돌아온다', () => {
  it('모델 호출이 오류로 끝나도 바뀐 파일을 백업한 뒤 되돌리고, 되살리면 다음 요청의 게이트를 거쳐야 체크포인트로 남는다', async () => {
    await setupProject();
    const id = (await createSession('verifyproj', 'kim', 'copy')).id;
    expect(await waitForReady(id)).toBe('ready');
    const workDir = getSnapshot(id)!.workDir;
    const startCheckpoints = getSnapshot(id)!.checkpoints.length;

    const events: StudioEvent[] = [];
    const unsubscribe = subscribe(id, (event) => events.push(event));

    // API 오류로 턴이 끝난다(StopFailure 훅, "모델/네트워크 오류로 끝난 실행")
    await failWriteAndWaitFinished(id, '메모 필드 추가', { 'api/src/Order.java': 'class Order { String memo; }\n' }, events);

    // 체크포인트는 늘지 않았다(검증 게이트를 거치지 않았으므로 되돌렸다)
    expect(getSnapshot(id)!.checkpoints.length).toBe(startCheckpoints);
    expect(await readFile(path.join(workDir, 'api/src/Order.java'), 'utf8')).toBe('class Order {}\n');

    // 대화에 "되돌린 변경 N개를 보관했습니다" 안내가 남는다(파일 목록·되살리기 백업 id 포함)
    const reverted = await waitFor(() => events.find((event): event is Extract<StudioEvent, { type: 'reverted' }> => event.type === 'reverted'));
    expect(reverted.files).toEqual(['api/src/Order.java']);
    expect(reverted.backup).toMatchObject({ files: ['api/src/Order.java'] });

    // 사람이 같은 변경을 작업 트리에 다시 넣는다(검증을 거치지 않은 변경이 체크포인트 없이 남는 상태)
    await writeFile(path.join(workDir, 'api/src/Order.java'), 'class Order { String memo; }\n');

    // 되살린 변경은 아직 체크포인트가 아니다(검증을 거치지 않은 미검증 상태)
    expect(getSnapshot(id)!.checkpoints.length).toBe(startCheckpoints);

    // 다음 요청이 이어서 그 변경 위에 작업하고 게이트를 통과하면, 되살린 파일도 함께 체크포인트로 남는다.
    // 이번 요청은 모델이 파일을 하나도 쓰지 않는다(ADR-131 실측 재현: 세션 5b640fd3, 체크포인트 15ba740 —
    // 보관본을 되살린 뒤 파일을 쓰지 않는 요청이 게이트를 건너뛰고 Workflow-Passed: none 체크포인트를 남겼다).
    const beforeSecondRequest = events.length;
    await readOnlyTurnAndWaitFinished(id, '컴파일 에러 확인', events);

    // 게이트가 실제로 돌았다(되살린 파일을 workspace가 바뀐 파일로 보고 검증을 건너뛰지 않았다)
    const verifyStarted = events
      .slice(beforeSecondRequest)
      .find((event): event is Extract<StudioEvent, { type: 'agent' }> => event.type === 'agent' && event.event.type === 'verify_start');
    expect(verifyStarted).toBeDefined();

    const checkpoint = getSnapshot(id)!.checkpoints[0]!;
    expect(checkpoint.files).toEqual(['api/src/Order.java']);
    // 검증 게이트를 통과한 기록이 실제로 남는다 — Workflow-Passed가 비어 있지 않다(none이 아니다)
    expect(checkpoint.passedStages).toBeDefined();
    expect(checkpoint.passedStages!.length).toBeGreaterThan(0);
    expect(checkpoint.verify).toBeUndefined();

    unsubscribe();
    await stopSession(id).catch(() => {});
  }, 20_000);

  it('되살린 뒤 파일을 쓰지 않는 요청도 게이트가 돌고, 통과하지 못하면 체크포인트로 남기지 않고 다시 보관한 뒤 되돌린다', async () => {
    await setupProject();
    const id = (await createSession('verifyproj', 'kim', 'copy')).id;
    expect(await waitForReady(id)).toBe('ready');
    const workDir = getSnapshot(id)!.workDir;
    const startCheckpoints = getSnapshot(id)!.checkpoints.length;

    const events: StudioEvent[] = [];
    const unsubscribe = subscribe(id, (event) => events.push(event));

    await failWriteAndWaitFinished(id, '메모 필드 추가', { 'api/src/Order.java': 'class Order { String memo; }\n' }, events);
    const reverted = await waitFor(() => events.find((event): event is Extract<StudioEvent, { type: 'reverted' }> => event.type === 'reverted'));
    expect(reverted.backup).toBeDefined();
    await writeFile(path.join(workDir, 'api/src/Order.java'), 'class Order { String memo; }\n');
    expect(getSnapshot(id)!.checkpoints.length).toBe(startCheckpoints);

    // 이번에는 되살린 변경이 검증 게이트(서비스 재시작)를 통과하지 못하게 한다. 모델은 여전히 파일을 하나도 쓰지 않는다
    fake.failRestart = true;
    const beforeSecondRequest = events.length;
    await readOnlyTurnAndWaitFinished(id, '컴파일 에러 확인', events);
    fake.failRestart = false;

    // 게이트가 실제로 돌았다(건너뛰지 않았다) — 통과하지 못해 체크포인트를 남기지 않았다
    const verifyStarted = events
      .slice(beforeSecondRequest)
      .find((event): event is Extract<StudioEvent, { type: 'agent' }> => event.type === 'agent' && event.event.type === 'verify_start');
    expect(verifyStarted).toBeDefined();
    expect(getSnapshot(id)!.checkpoints.length).toBe(startCheckpoints);

    // 실패했으므로 기존 실패 경로(ADR-099: 보관 뒤 되돌림)를 그대로 탄다 — 조용히 사라지지 않는다
    const revertedAgain = await waitFor(() =>
      events.slice(beforeSecondRequest).find((event): event is Extract<StudioEvent, { type: 'reverted' }> => event.type === 'reverted'),
    );
    expect(revertedAgain.files).toEqual(['api/src/Order.java']);
    expect(revertedAgain.backup).toMatchObject({ files: ['api/src/Order.java'] });
    expect(await readFile(path.join(workDir, 'api/src/Order.java'), 'utf8')).toBe('class Order {}\n');

    unsubscribe();
    await stopSession(id).catch(() => {});
  }, 20_000);
});
