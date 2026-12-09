/**
 * 게이트 호스트 뼈대(H6c-1a, ADR-310) 벡터 생성기. 기대값은 진짜 TS `VerificationGate.check()`가 낸다. 손으로 쓰지 않는다.
 *
 * 순서 기계(`gate_check.rs`)는 TS 쪽과 Rust 쪽이 같은 코드이므로 달라질 수 있는 곳은 콜백(op → 응답)뿐이다. 그래서 `native.gateCheckRun`을 감싸 콜백 대본을 뽑는다.
 *  - `e2e`: 진짜 `gateCheckRun`을 부르되 훅을 감싸 `{op, 요청, 응답}`을 모두 적는다. 바뀐 파일이 0개인 경로(이 조각이 끝까지 도는 경로)다.
 *    TS 쪽 `requirementRecords` 응답을 `inject`로 바꿔 끼울 수 있다(기록 검사가 실패하는 경로를 만들려고. 바꾼 응답이 이후 TS 처리기와 Rust에 같이 흐른다).
 *    Rust는 `reviewDeclared`·`requirementRecords`(c-1b가 옮길 것)를 이 대본의 응답으로 답하고, 나머지 op의 요청 열과 응답이 TS와 같아야 한다.
 *  - `probe`: 감싼 함수가 `gateCheckRun`을 부르지 않고 받은 훅에 요청을 직접 넣어 응답을 적는다. 순서 기계가 한 경로에서 부르지 않는 모양(`setState`의 여러 필드, `retrySleep`,
 *    `declaredBegin`의 선언 모양 등)을 TS와 견주려는 것이다. 끝에 게이트의 공개 필드와 이벤트도 적는다.
 * `rustFatal`이 참인 probe는 **Node와 일부러 다르다**: TS는 답하지만 이 엔진은 `{fatal:true}`(모름)로 닫는다(선언한 검사가 있는 프로젝트, c-2·c-3 전).
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로·시각·inode가 없고, 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다.
 *
 * 실행(저장소 루트, `pnpm build:native` 뒤): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/bstudio-io/tests/vectors/gen-gate-host-vectors.ts
 * 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { native } from '../../../../packages/sandbox/src';
import type { LoadedProject } from '@b-studio/spec';
import type { AgentEvent } from '../../../../packages/agent/src/agent-types';
import { VerificationGate } from '../../../../packages/agent/src/gate';
import { encodeStrings } from '../../../../packages/agent/src/verify';
import { Workspace } from '../../../../packages/agent/src/workspace';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'gate-host-vectors.json');

type Json = Record<string, unknown>;

interface Scenario {
  name: string;
  kind: 'e2e' | 'probe';
  workflow?: Record<string, unknown>;
  tracked?: string[];
  maxAttempts?: number;
  attempts?: number;
  /** e2e: TS의 `requirementRecords` 응답 검사 목록을 이것으로 바꾼다 */
  inject?: unknown[];
  /** probe: 훅에 넣을 요청(경계 인코딩 전의 값) */
  requests?: Json[];
  /** probe: 요청을 넣기 전에 취소 신호를 세운다 */
  abort?: boolean;
  /** probe: TS는 답하지만 Rust는 fatal로 닫는다(Node와 일부러 다름) */
  rustFatal?: boolean;
}

const check = (name: string, ok: boolean, extra: Json = {}): Json => ({ stage: 'review', name, ok, attempts: 1, ...(ok ? {} : { detail: `${name} 실패` }), ...extra });

const scenarios: Scenario[] = [
  // ── 끝까지 도는 경로(바뀐 파일 0개) ──
  { name: 'e2e-pass-no-changes', kind: 'e2e' },
  { name: 'e2e-record-fails-retry', kind: 'e2e', inject: [check('manual-verification', false)] },
  { name: 'e2e-record-fails-exhausted-at-limit', kind: 'e2e', inject: [check('requirements-changed', false)], attempts: 2, maxAttempts: 3 },
  { name: 'e2e-record-fails-max-one', kind: 'e2e', inject: [check('requirements-changed', false)], maxAttempts: 1 },
  { name: 'e2e-two-failures-and-one-pass', kind: 'e2e', inject: [check('a', false), check('b', true), check('c', false)] },
  { name: 'e2e-reserved-char-in-check-name', kind: 'e2e', inject: [check('이름끝', false, { detail: '세부' })] },
  { name: 'e2e-passing-records-only', kind: 'e2e', inject: [check('a', true), check('b', true)] },
  { name: 'e2e-empty-workflow-object', kind: 'e2e', workflow: {} },

  // ── 단순 콜백 ──
  {
    name: 'probe-simple-callbacks',
    kind: 'probe',
    tracked: ['a.txt', 'b/c.txt'],
    requests: [
      { op: 'outsideSync' },
      { op: 'evaluationAssets' },
      { op: 'changedCount' },
      { op: 'markVersion' },
      { op: 'emit', event: { type: 'stage', stage: 'run', source: 'platform' } },
      { op: 'emit', event: { type: 'warning', message: '이름' } },
      { op: 'setState', attempts: 2, platformFailure: '도커 문제' },
      { op: 'setState', platformFailure: null },
      { op: 'setState', passedStages: ['run', 'contract_check'], skippedStages: ['test'], failedServices: ['api', 'web'] },
      { op: 'setState', checks: [check('a', true), check('b', false)], verified: true },
      { op: 'setState', verified: false, report: { ok: true, restarted: [] } },
      { op: 'throwIfAborted' },
      { op: 'retrySleep', ms: 1 },
      { op: 'recheckOutsideChanges', recordChecks: [check('x', false), check('y', true)] },
      { op: 'recheckEvaluationAssets', recordChecks: [] },
      { op: 'recheckEvaluationAssets', recordChecks: [check('z', false)] },
    ],
  },
  { name: 'probe-no-changes-count-zero', kind: 'probe', requests: [{ op: 'changedCount' }, { op: 'markVersion' }] },
  { name: 'probe-abort-before', kind: 'probe', abort: true, requests: [{ op: 'throwIfAborted' }, { op: 'retrySleep', ms: 1 }, { op: 'outsideSync' }, { op: 'changedCount' }] },

  // ── 빈 계획(선언한 검사가 없을 때 TS와 같은 응답) ──
  { name: 'probe-declared-begin-no-workflow', kind: 'probe', requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-empty-workflow', kind: 'probe', workflow: {}, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-empty-lists', kind: 'probe', workflow: { pageChecks: [], tests: [], concurrencyChecks: [], loadChecks: [] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-other-workflow-fields', kind: 'probe', workflow: { protectedPaths: ['docs'], required: [] }, requests: [{ op: 'declaredBegin' }] },

  // ── Node와 일부러 다름: 선언한 검사가 있으면 TS는 계획을 답하고 이 엔진은 fatal ──
  { name: 'probe-declared-begin-tests-rust-fatal', kind: 'probe', rustFatal: true, workflow: { tests: [{ name: 'unit', service: 'api', command: ['npm', 'test'] }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-pages-rust-fatal', kind: 'probe', rustFatal: true, workflow: { pageChecks: [{ service: 'web', path: '/', mode: 'http' }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-concurrency-rust-fatal', kind: 'probe', rustFatal: true, workflow: { concurrencyChecks: [{ name: 'c', service: 'api', method: 'GET', path: '/x', requests: 2, expectStatus: 200 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-loads-rust-fatal', kind: 'probe', rustFatal: true, workflow: { loadChecks: [{ name: 'l', service: 'api', path: '/x', requests: 5, concurrency: 1 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-auto-rust-fatal', kind: 'probe', rustFatal: true, workflow: { autoPageChecks: { service: 'web', mode: 'http' } }, requests: [{ op: 'declaredBegin' }] },
];

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function fieldsOf(gate: VerificationGate): Json {
  return {
    attempts: gate.attempts,
    platformFailure: gate.platformFailure ?? null,
    report: gate.report ?? null,
    checks: gate.checks,
    passedStages: [...gate.passedStages],
    skippedStages: gate.skippedStages,
    verified: gate.verified,
    lastOutcome: gate.lastOutcome ?? null,
    canRetry: gate.grantRetryBudget(0),
  };
}

type GateCheckRun = (input: string, hook: (text: string) => Promise<string>) => Promise<string>;
const mutableNative = native as unknown as { gateCheckRun: GateCheckRun };

async function run(scenario: Scenario, tmp: string): Promise<Json> {
  const root = path.join(tmp, 'project');
  mkdirSync(root, { recursive: true });
  const project = { root, spec: scenario.workflow ? { workflow: scenario.workflow } : {}, managed: [] } as unknown as LoadedProject;
  const workspace = new Workspace(root);
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  const gate = await VerificationGate.create({
    project,
    sandbox: { endpoint: async () => ({ url: 'http://127.0.0.1:1' }), redact: (text: string) => text } as never,
    workspace,
    allowBreaking: false,
    maxVerifyAttempts: scenario.maxAttempts ?? 3,
    signal: controller.signal,
    platformRetryDelayMs: 1,
    onEvent: (event) => events.push(event),
  });
  if (scenario.attempts !== undefined) gate.attempts = scenario.attempts;
  if (scenario.tracked) workspace.trackExternalChanges(scenario.tracked);

  const original = mutableNative.gateCheckRun;
  const ops: Json[] = [];
  let probes: Json[] | undefined;
  mutableNative.gateCheckRun = async (input, hook) => {
    if (scenario.kind === 'probe') {
      if (scenario.abort) controller.abort(new Error('중지'));
      probes = [];
      for (const request of scenario.requests ?? []) {
        const wire = JSON.stringify(encodeStrings(request));
        const response = JSON.parse(await hook(wire)) as unknown;
        probes.push({ wire, response });
      }
      return JSON.stringify({ ok: false, kind: 'input', message: 'probe' });
    }
    const wrapped = async (text: string): Promise<string> => {
      let response = await hook(text);
      const request = JSON.parse(text) as Json;
      if (request.op === 'requirementRecords' && scenario.inject) response = JSON.stringify({ ok: true, checks: encodeStrings(scenario.inject) });
      ops.push({ op: request.op, request: JSON.parse(text), response: JSON.parse(response) });
      return response;
    };
    return original(input, wrapped);
  };
  let outcome: Json;
  try {
    outcome = { value: await gate.check() };
  } catch (error) {
    outcome = { threw: message(error) };
  } finally {
    mutableNative.gateCheckRun = original;
  }
  return { ops, probes: probes ?? null, outcome, fields: fieldsOf(gate), events: JSON.parse(JSON.stringify(events)) };
}

const world = realpathSync(mkdtempSync(path.join(tmpdir(), 'gatehostvec-')));
const out: Json[] = [];
try {
  for (const [index, scenario] of scenarios.entries()) {
    const tmp = path.join(world, String(index));
    mkdirSync(tmp);
    out.push({ ...scenario, ...(await run(scenario, tmp)) });
  }
} finally {
  rmSync(world, { recursive: true, force: true });
}
const text = `[\n${out.map((f) => ` ${JSON.stringify(f)}`).join(',\n')}\n]\n`;
if (text.includes(world) || text.includes(tmpdir())) {
  console.error('벡터에 임시 경로가 들어갔습니다');
  process.exit(1);
}
writeFileSync(OUT, text);
console.log(`${out.length}개 사례 -> ${OUT}`);
