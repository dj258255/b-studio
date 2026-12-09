import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import type { StudioEvent } from '@/lib/studio-events';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 터미널 실행의 끝 글·`run_finished` 이벤트·모델 이름 다듬기·모델 관측 파일이 진짜 TS와 같은 글자인지 보는 벡터
 * (Rust `engine/close_text.rs`·`engine/model_observation.rs`, H6a-4a, ADR-300). 기대값은 진짜 TS 함수가 낸 값이다. 손으로 쓰지 않는다.
 *
 * 부르는 진짜 함수: `revertedText`(revert-outcome.ts), `stoppedSummary`·`closedSummary`·`revertedTerminalNote`·`platformNoticeText`·`runFinishedEvent`·`observedRunModel`·`cliModelOverride`(sessions.ts),
 * `cleanModelName`(terminal-activity.ts), `recordObservation`·`observations`(model-observations.ts). 이 가운데 `closedSummary`·`revertedTerminalNote`·`platformNoticeText`·`runFinishedEvent`는
 * 닫기 코드(`abandonTerminalRun`·`announceTerminalRun`)가 인라인으로 쓰던 것을 내보낸 함수로 뽑은 것이고, 닫기 코드는 그 함수를 부른다(같은 글자).
 * 추가로 진짜 세션 흐름(API 오류로 끝난 요청을 되돌림)이 낸 `run_finished`와 `reverted`를 한 사례로 싣는다: 뽑은 함수가 아니라 실제로 나가는 글과 같은지 본다.
 *
 * 평소 실행: 지금 TS가 내는 값이 `crates/jangseung-server/tests/vectors/close-text-vectors.json`과 같은지 본다(Rust 시험이 같은 파일을 읽는다).
 * 벡터를 다시 만들 때: `VECTOR_OUT=<경로> pnpm exec vitest run apps/studio/lib/server/sessions-close-text-vectors.test.ts` (그 경로에 쓰고 견주지 않는다).
 * 기계에 달린 값을 넣지 않는다: 관측 파일의 경로는 임시 폴더라 벡터에 없고(글자만), 진짜 흐름 사례의 실행 id·시각·걸린 시간·보관본 id는 고정한 글자로 바꾼다. 임시 폴더만 쓴다.
 * 진짜 흐름은 샌드박스(Docker)만 가짜다.
 */
const fake = vi.hoisted(() => ({ root: '' }));

vi.mock('@jangseung/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/sandbox')>();
  const sandbox = {
    id: 'studio-close-text-fake',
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

import { cleanModelName } from './terminal-activity';
import { observations, recordObservation } from './model-observations';
import { revertedText } from './revert-outcome';
import {
  cliModelOverride,
  closedSummary,
  createSession,
  getSnapshot,
  observedRunModel,
  platformNoticeText,
  revertedTerminalNote,
  runFinishedEvent,
  stopSession,
  stoppedSummary,
  subscribe,
} from './sessions';
import { failTerminalTurn, openTerminalRunWithFiles } from './test-support/terminal-run';

const VECTOR_FILE = new URL('../../../../crates/jangseung-server/tests/vectors/close-text-vectors.json', import.meta.url);

let root: string;
const saved = {
  mode: process.env.JANGSEUNG_MODE,
  sessions: process.env.JANGSEUNG_SESSIONS_DIR,
  limit: process.env.JANGSEUNG_USER_TOKEN_LIMIT,
  window: process.env.JANGSEUNG_USER_TOKEN_WINDOW,
  observations: process.env.JANGSEUNG_MODEL_OBSERVATIONS_FILE,
};

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'b-studio-close-text-vec-'));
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
  restore('JANGSEUNG_MODE', saved.mode);
  restore('JANGSEUNG_SESSIONS_DIR', saved.sessions);
  restore('JANGSEUNG_USER_TOKEN_LIMIT', saved.limit);
  restore('JANGSEUNG_USER_TOKEN_WINDOW', saved.window);
  restore('JANGSEUNG_MODEL_OBSERVATIONS_FILE', saved.observations);
  if (root) await rm(root, { recursive: true, force: true });
});

// ───────────────────────── 진짜 흐름 ─────────────────────────

const STUDIO_YAML = `version: 1
name: ctproj
services:
  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi }
workflow:
  required: [plan, implement, run, contract_check, checkpoint]
review:
  auto: false
`;

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error('기대한 상태가 되지 않았습니다');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 기계에 달린 값(id·시각·걸린 시간)만 고정한 글자로 바꾼다. 키 순서·구조는 그대로 둔다 */
function sanitize(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitize(item, key));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, sanitize(item, name)]));
  if (typeof value === 'string' && ['id', 'runId', 'dir', 'path', 'createdAt', 'at', 'directory'].includes(key)) return `<${key}>`;
  if (typeof value === 'number' && key === 'durationMs') return -1;
  return value;
}

async function captureRealFlow(): Promise<{ runFinished: string; revertedFiles: string[] }> {
  const projectRoot = path.join(root, 'project');
  await mkdir(path.join(projectRoot, 'api/src'), { recursive: true });
  await writeFile(path.join(projectRoot, 'studio.yaml'), STUDIO_YAML);
  await writeFile(path.join(projectRoot, 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
  await writeFile(path.join(projectRoot, 'api/src/Order.java'), 'class Order {}\n');
  fake.root = projectRoot;
  const id = (await createSession('ctproj', 'kim', 'copy', { boot: 'eager' })).id;
  await waitFor(() => (getSnapshot(id)?.status === 'ready' ? true : undefined));
  const events: StudioEvent[] = [];
  const unsubscribe = subscribe(id, (event) => events.push(event));
  const run = await openTerminalRunWithFiles(id, '메모 필드 추가', { 'api/src/Order.java': 'class Order { String memo; }\n' });
  await failTerminalTurn(run);
  const finished = await waitFor(() => events.find((event) => event.type === 'run_finished'));
  const reverted = events.find((event) => event.type === 'reverted');
  unsubscribe();
  await stopSession(id).catch(() => {});
  return { runFinished: JSON.stringify(sanitize(JSON.parse(JSON.stringify(finished)))), revertedFiles: reverted && reverted.type === 'reverted' ? reverted.files : [] };
}

// ───────────────────────── 사례 ─────────────────────────

const DOCS = ['docs/a.md', 'docs/b.md', 'docs/c.md', 'docs/d.md', 'docs/e.md', 'docs/f.md', 'docs/g.md'];
const FILES = Array.from({ length: 22 }, (_, index) => `src/file${index}.ts`);

function revertedTextCases(): unknown[] {
  const out: unknown[] = [];
  for (const docs of [0, 1, 5, 6, 7]) {
    for (const reverted of [0, 1, 22]) {
      for (const restorable of [false, true]) {
        const input = { reverted: FILES.slice(0, reverted), keptDocs: DOCS.slice(0, docs), restorable };
        out.push({ ...input, text: revertedText(input.reverted, input.keptDocs, { restorable }) });
      }
    }
  }
  return out;
}

interface StopInput {
  stopReason?: string;
  limitKind?: string;
  by?: string;
  env: { limit?: string; window?: string };
  tokenLimit?: number;
}

function withLimitEnv<T>(env: StopInput['env'], call: () => T): T {
  restore('JANGSEUNG_USER_TOKEN_LIMIT', env.limit);
  restore('JANGSEUNG_USER_TOKEN_WINDOW', env.window);
  try {
    return call();
  } finally {
    restore('JANGSEUNG_USER_TOKEN_LIMIT', saved.limit);
    restore('JANGSEUNG_USER_TOKEN_WINDOW', saved.window);
  }
}

function stopRuns(): StopInput[] {
  return [
    { env: {} },
    { stopReason: 'cancelled', env: {} },
    { stopReason: 'budget', limitKind: 'session', env: {}, tokenLimit: 1_234_567 },
    { stopReason: 'budget', limitKind: 'session', env: {}, tokenLimit: 999 },
    { stopReason: 'budget', limitKind: 'session', env: {}, tokenLimit: 9_950 },
    { stopReason: 'budget', env: {}, tokenLimit: 50_000 },
    { stopReason: 'budget', limitKind: 'user', by: 'kim', env: { limit: '2_000_000' } },
    { stopReason: 'budget', limitKind: 'user', by: 'kim', env: { limit: '2000000', window: 'month' } },
    { stopReason: 'budget', limitKind: 'user', by: 'kim', env: { limit: '15000', window: 'DAY' } },
    { stopReason: 'budget', limitKind: 'user', by: 'kim', env: {} },
    { stopReason: 'budget', limitKind: 'user', env: { limit: '5000' } },
    { stopReason: 'budget', limitKind: 'usage_unreadable', by: 'kim', env: { limit: '5000' } },
  ];
}

const OUTCOMES: Array<{ reverted: string[] | null; revertError: string; keptDocs: string[] }> = [
  { reverted: null, revertError: 'git 오류: lock', keptDocs: [] },
  { reverted: [], revertError: '', keptDocs: [] },
  { reverted: ['a.ts'], revertError: '', keptDocs: [] },
  { reverted: ['a.ts', 'b.ts'], revertError: '', keptDocs: ['docs/a.md'] },
  { reverted: [], revertError: '', keptDocs: DOCS.slice(0, 6) },
];

function stoppedCases(): unknown[] {
  const out: unknown[] = [];
  for (const run of stopRuns()) {
    for (const outcome of OUTCOMES) {
      const text = withLimitEnv(run.env, () =>
        stoppedSummary({ stopReason: run.stopReason as never, limitKind: run.limitKind as never, by: run.by }, run.tokenLimit, outcome.reverted ?? undefined, outcome.reverted ? undefined : new Error(outcome.revertError), outcome.keptDocs),
      );
      out.push({ run, ...outcome, text });
    }
  }
  return out;
}

function closedCases(): unknown[] {
  const out: unknown[] = [];
  const runs: StopInput[] = [{ env: {} }, { stopReason: 'budget', limitKind: 'session', env: {}, tokenLimit: 500_000 }, { stopReason: 'budget', limitKind: 'user', by: 'kim', env: { limit: '3000000' } }];
  for (const text of ['stopped', 'platform_kept', 'kept', 'reverted', 'cancelled_report', 'settled']) {
    for (const summary of ['', '[jangseung] 사유', '  앞뒤 공백 \n']) {
      for (const outcomeKnown of [false, true]) {
        for (const outcome of OUTCOMES) {
          for (const run of runs) {
            // 사유가 이미 결과를 말한 갈래와 취소·한도 갈래만 run을 달리 본다(나머지는 run을 읽지 않는다): 사례 수를 줄인다
            if (run !== runs[0] && text !== 'cancelled_report') continue;
            const result = withLimitEnv(run.env, () =>
              closedSummary(text, summary, {
                outcomeKnown,
                reverted: outcome.reverted ?? undefined,
                keptDocs: outcome.keptDocs,
                revertError: outcome.reverted ? undefined : new Error(outcome.revertError),
                run: { stopReason: run.stopReason as never, limitKind: run.limitKind as never, by: run.by },
                tokenLimit: run.tokenLimit,
              }),
            );
            out.push({ text, summary, outcomeKnown, run, ...outcome, out: result });
          }
        }
      }
    }
  }
  return out;
}

function noteCases(): unknown[] {
  const requests = ['메모 필드 추가', '가'.repeat(200), '가'.repeat(201), `${'가'.repeat(199)}😀끝`.replace('😀', '나다'), 'a\nb "따옴표"'];
  const lists = [['a.ts'], FILES.slice(0, 20), FILES.slice(0, 21), FILES];
  return requests.flatMap((request) => lists.map((reverted) => ({ request, reverted, out: revertedTerminalNote(request, reverted) })));
}

const TOKENS = (n: number) => ({ inputTokens: n, outputTokens: n * 2, cacheReadTokens: n * 3, cacheWriteTokens: n * 4 });

interface FinishedCase {
  name: string;
  finished: Record<string, unknown>;
  usage?: { usage: ReturnType<typeof TOKENS>; usageByModel: Record<string, ReturnType<typeof TOKENS>>; modelCalls: number };
  snapshot: { tokens?: unknown; nextDemoRequest?: string; nextDemoQuestion?: string };
  durationMs: number;
}

function finishedCases(): FinishedCase[] {
  return [
    { name: 'done_minimal', finished: { status: 'done', summary: '완료' }, snapshot: {}, durationMs: 1234 },
    { name: 'done_incomplete_unguarded', finished: { status: 'done', summary: '턴 상한', incomplete: 'max_turns', unguardedWrites: true }, snapshot: { tokens: TOKENS(1) }, durationMs: 0 },
    { name: 'failed_platform', finished: { status: 'failed', summary: '샌드박스 문제\n\n변경은 되돌리지 않았습니다.', platformFailure: 'docker 응답 없음' }, snapshot: { tokens: TOKENS(2), nextDemoRequest: '다음 요청', nextDemoQuestion: '질문?' }, durationMs: 98765 },
    { name: 'cancelled_with_usage', finished: { status: 'cancelled', summary: '요청을 취소했습니다. 바뀐 파일은 없었습니다.' }, usage: { usage: TOKENS(10), usageByModel: { 'claude-sonnet-4-5': TOKENS(10) }, modelCalls: 3 }, snapshot: { tokens: TOKENS(10) }, durationMs: 4321 },
    { name: 'done_two_models', finished: { status: 'done', summary: '완료' }, usage: { usage: TOKENS(5), usageByModel: { 'claude-haiku-4-5': TOKENS(2), 'claude-sonnet-4-5': TOKENS(3) }, modelCalls: 2 }, snapshot: { tokens: TOKENS(5) }, durationMs: 77 },
    { name: 'done_model_needs_cleaning', finished: { status: 'done', summary: '완료' }, usage: { usage: TOKENS(1), usageByModel: { '  claude\u001b[1m-opus  \n 4  ': TOKENS(1) }, modelCalls: 1 }, snapshot: { nextDemoRequest: '이어서' }, durationMs: 5 },
    { name: 'done_empty_usage_record', finished: { status: 'done', summary: '완료' }, usage: { usage: TOKENS(0), usageByModel: {}, modelCalls: 0 }, snapshot: { tokens: null as never }, durationMs: 1 },
  ];
}

function runFinishedCases(): unknown[] {
  return finishedCases().map((item) => {
    const event = runFinishedEvent({ terminalActivity: undefined, snapshot: item.snapshot as never }, { id: 'run-1', terminalUsage: item.usage }, item.finished as never, item.durationMs);
    return { name: item.name, input: { finished: item.finished, usage: item.usage ?? null, snapshot: item.snapshot, durationMs: item.durationMs }, event: JSON.stringify(event) };
  });
}

function observedModelCases(): unknown[] {
  const inputs: Array<Record<string, ReturnType<typeof TOKENS>> | undefined> = [
    undefined,
    {},
    { 'claude-sonnet-4-5': TOKENS(1) },
    { 'a': TOKENS(1), 'b': TOKENS(1) },
    { '': TOKENS(1) },
    { '   ': TOKENS(1) },
    { ["x".repeat(80)]: TOKENS(1) },
    { ["x".repeat(81)]: TOKENS(1) },
    { [`${'x'.repeat(77)}  y z`]: TOKENS(1) },
  ];
  return inputs.map((usageByModel) => ({
    usageByModel: usageByModel ?? null,
    out: observedRunModel({ terminalActivity: undefined }, { terminalUsage: usageByModel ? { usage: TOKENS(1), usageByModel, modelCalls: 1 } : undefined }),
  }));
}

function cleanModelCases(): unknown[] {
  const inputs: Array<string | undefined> = [
    undefined,
    '',
    '   ',
    'claude-sonnet-4-5',
    '  claude   sonnet\t4\n5 ',
    '\u001b[31mred\u001b[0m model',
    '\u001b]8;;http://x\u0007link\u001b]8;;\u001b\\ name',
    'a\u0000b\u007fc\u0001d',
    'x'.repeat(80),
    'x'.repeat(81),
    `${'x'.repeat(78)}  tail`,
    `${'가'.repeat(79)}나다`,
    ' 　nbsp ',
    ' line sep',
    'a\u0085b',
    '﻿bom',
  ];
  return inputs.map((input) => ({ input: input ?? null, out: cleanModelName(input) ?? null }));
}

function cliOverrideCases(): unknown[] {
  const inputs: Array<string | undefined> = [undefined, '', '   ', 'sonnet', ' sonnet ', 'local-cli', 'local-cli:claude-code', ' local-cli:x', 'Local-CLI', 'claude-sonnet-4-5', ' opus ', 'local'];
  return inputs.map((input) => ({ input: input ?? null, out: cliModelOverride(input) ?? null }));
}

interface ObservationCase {
  name: string;
  /** 처음 파일 글자(없으면 파일이 없다) */
  initial?: string;
  /** 처음 파일을 이 규칙으로 만든다: 항목 i는 {modelId:`m${i}`, passed: i%2==0, latencyMs: i} */
  fill?: number;
  records: unknown[];
}

const OBSERVATION_CASES: ObservationCase[] = [
  { name: 'empty_file_one_record', records: [{ modelId: 'sonnet', passed: true, latencyMs: 1200 }] },
  { name: 'two_records_order', records: [{ modelId: 'sonnet', passed: true, latencyMs: 1200 }, { modelId: 'opus', passed: false, latencyMs: 0 }] },
  { name: 'cost_kept', records: [{ modelId: 'sonnet', passed: true, latencyMs: 1.5, costUsd: 0.25 }] },
  { name: 'invalid_negative_latency', records: [{ modelId: 'sonnet', passed: true, latencyMs: -1 }] },
  { name: 'invalid_nan_latency', records: [{ modelId: 'sonnet', passed: true, latencyMs: Number.NaN }] },
  { name: 'invalid_infinite_latency', records: [{ modelId: 'sonnet', passed: true, latencyMs: Number.POSITIVE_INFINITY }] },
  { name: 'invalid_negative_cost', records: [{ modelId: 'sonnet', passed: true, latencyMs: 1, costUsd: -0.1 }] },
  { name: 'invalid_model_type', records: [{ modelId: 7, passed: true, latencyMs: 1 }] },
  { name: 'invalid_passed_type', records: [{ modelId: 'm', passed: 1, latencyMs: 1 }] },
  {
    name: 'existing_filtered',
    initial: '[{"modelId":"a","passed":true,"latencyMs":5},{"modelId":1},null,[],{"modelId":"b","passed":false,"latencyMs":-1},{"modelId":"c","passed":true,"latencyMs":1.5,"costUsd":0.25,"extra":{"k":[1,2],"s":"가\\n"}},"text",{"modelId":"d","passed":false,"latencyMs":2,"costUsd":-1}]',
    records: [{ modelId: 'new', passed: true, latencyMs: 9 }],
  },
  { name: 'existing_not_array', initial: '{"modelId":"a","passed":true,"latencyMs":5}', records: [{ modelId: 'new', passed: true, latencyMs: 9 }] },
  { name: 'existing_corrupt', initial: 'not json', records: [{ modelId: 'new', passed: true, latencyMs: 9 }] },
  { name: 'existing_empty_array', initial: '[]', records: [{ modelId: 'new', passed: false, latencyMs: 3 }] },
  { name: 'existing_empty_text', initial: '', records: [{ modelId: 'new', passed: false, latencyMs: 3 }] },
  { name: 'cap_5000_plus_one', fill: 5000, records: [{ modelId: 'new', passed: true, latencyMs: 1 }] },
  { name: 'cap_4999_plus_one', fill: 4999, records: [{ modelId: 'new', passed: true, latencyMs: 1 }] },
  { name: 'cap_5003_plus_one', fill: 5003, records: [{ modelId: 'new', passed: true, latencyMs: 1 }] },
  { name: 'unicode_model_id', records: [{ modelId: '모델 "\\\u0001', passed: true, latencyMs: 12345678901234 }] },
];

function filled(count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => ({ modelId: `m${index}`, passed: index % 2 === 0, latencyMs: index }));
}

async function observationCases(): Promise<unknown[]> {
  const out: unknown[] = [];
  const file = path.join(root, 'observations', 'model-observations.json');
  process.env.JANGSEUNG_MODEL_OBSERVATIONS_FILE = file;
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const item of OBSERVATION_CASES) {
      await rm(path.dirname(file), { recursive: true, force: true });
      if (item.initial !== undefined || item.fill !== undefined) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, item.initial ?? JSON.stringify(filled(item.fill ?? 0), null, 2));
      }
      const errors: string[] = [];
      for (const record of item.records) {
        try {
          recordObservation(record as never);
        } catch (error) {
          errors.push((error as Error).message);
        }
      }
      const text = await readFile(file, 'utf8').catch(() => null);
      const list = observations();
      const result: Record<string, unknown> = { name: item.name, initial: item.initial ?? null, fill: item.fill ?? null, records: item.records.map(plain), errors, count: list.length };
      // 큰 파일은 글자 전체를 벡터에 싣지 않는다: 개수와 처음·끝 항목, 글자의 길이만
      if (text !== null && (item.fill ?? 0) >= 1000) {
        result.first = list[0];
        result.last = list[list.length - 1];
        result.textLength = text.length;
      } else {
        result.text = text;
      }
      out.push(result);
    }
  } finally {
    quiet.mockRestore();
    delete process.env.JANGSEUNG_MODEL_OBSERVATIONS_FILE;
  }
  return out;
}

/** NaN·무한대는 JSON에 쓸 수 없어 표시 글자로 바꾼다(Rust 시험이 같은 표시를 읽는다) */
function plain(value: unknown): unknown {
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item === 'number' && !Number.isFinite(item) ? `@${String(item)}` : item]));
  return value;
}

describe('터미널 실행의 끝 글·이벤트·관측', () => {
  it('진짜 TS가 낸 값과 벡터 파일이 같다', async () => {
    const real = await captureRealFlow();
    const table = {
      revertedText: revertedTextCases(),
      stoppedSummary: stoppedCases(),
      closedSummary: closedCases(),
      terminalNote: noteCases(),
      platformNotice: ['docker 응답 없음', '', 'a\n"b"'].map((failure) => ({ failure, out: platformNoticeText(failure) })),
      runFinished: runFinishedCases(),
      observedModel: observedModelCases(),
      cleanModelName: cleanModelCases(),
      cliModelOverride: cliOverrideCases(),
      observation: await observationCases(),
      realFlow: real,
    };
    const text = `${JSON.stringify(table, null, 1)}\n`;
    if (process.env.VECTOR_OUT) {
      await writeFile(process.env.VECTOR_OUT, text);
      return;
    }
    expect(text).toBe(await readFile(VECTOR_FILE, 'utf8'));
  }, 120_000);
});
