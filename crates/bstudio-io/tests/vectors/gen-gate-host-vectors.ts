/**
 * 게이트 호스트(H6c-1a 뼈대 ADR-310, H6c-1b 판정 읽기 ADR-311) 벡터 생성기. 기대값은 진짜 TS `VerificationGate.check()`가 낸다. 손으로 쓰지 않는다.
 *
 * 순서 기계(`gate_check.rs`)는 TS 쪽과 Rust 쪽이 같은 코드이므로 달라질 수 있는 곳은 콜백(op → 응답)뿐이다. 그래서 `native.gateCheckRun`을 감싸 콜백 대본을 뽑는다.
 *  - `e2e`: 진짜 `gateCheckRun`을 부르되 훅을 감싸 `{op, 요청, 응답}`을 모두 적는다. 바뀐 파일이 0개인 경로는 끝까지 돈다.
 *    바뀐 파일이 있는 경로는 `stopAt`의 op(`strayProcesses`: 서비스 확인 콜백, c-1c의 몫)에서 TS도 `{fatal:true}`로 끊는다. 거기까지(`reviewDeclared`·`requirementRecords`·`filesToVerify` 포함)의 요청 열과 응답이 Rust와 같아야 한다.
 *    Rust는 모든 op를 자기 값으로 답하고(대본을 돌려주지 않는다) 요청 열·응답이 TS와 같아야 한다.
 *  - `probe`: 감싼 함수가 `gateCheckRun`을 부르지 않고 받은 훅에 요청을 직접 넣어 응답을 적는다. 순서 기계가 한 경로에서 부르지 않는 모양(`setState`의 여러 필드, `retrySleep`,
 *    `declaredBegin`의 선언 모양 등)을 TS와 견주려는 것이다. 끝에 게이트의 공개 필드와 이벤트도 적는다.
 * `before`는 게이트를 만들기 전에, `after`는 만든 뒤(실행 중)에 프로젝트 폴더에 쓰는 파일이다(`null`은 지운다). 요구사항 문서의 "실행 전 모습"은 만들 때 고정된다.
 * `rustFatal`이 참인 probe는 **Node와 일부러 다르다**: TS는 답하지만 이 엔진은 `{fatal:true}`(모름)로 닫는다(선언한 검사가 있는 프로젝트, c-2·c-3 전).
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로·시각·inode가 없고, 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다.
 *
 * 실행(저장소 루트, `pnpm build:native` 뒤): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/bstudio-io/tests/vectors/gen-gate-host-vectors.ts
 * 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { native } from '../../../../packages/sandbox/src';
import type { LoadedProject } from '@jangseung/spec';
import { AUTO_PAGE_MAX } from '../../../../packages/spec/src/schema';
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
  /** 프로젝트의 managed(`[이름, {path, template, includes?}]` 목록). 기본은 빈 목록 */
  managed?: unknown[];
  /** 게이트를 만들기 전에 쓰는 파일 */
  before?: Record<string, string>;
  /** 게이트를 만든 뒤에 쓰는 파일(null이면 지운다) */
  after?: Record<string, string | null>;
  /** `allowCheckChanges` */
  allow?: boolean;
  /** 다시 확인(`recheck`) */
  recheck?: boolean;
  /** TS 게이트의 `testChanges`가 돌려줄 항목 */
  testChanges?: unknown[];
  /** TS 게이트의 `testChanges`가 던질 오류 글 */
  testChangesError?: string;
  /** 게이트를 만든 뒤 쓰기 직전 고정(`pinBeforeWrite`)을 부를 파일 */
  pin?: string[];
  /** e2e: 이 op에서 TS·Rust 모두 `{fatal:true}`로 끊는다 */
  stopAt?: string[];
  /** probe: 훅에 넣을 요청(경계 인코딩 전의 값) */
  requests?: Json[];
  /** probe: 요청을 넣기 전에 취소 신호를 세운다 */
  abort?: boolean;
  /** probe: TS는 답하지만 Rust는 fatal로 닫는다(Node와 일부러 다름) */
  rustFatal?: boolean;
}

const COMPOSE = 'services:\n  app:\n    image: busybox:1.37\n    command: ["sleep", "3600"]\n';
const yaml = (workflow: string): string => `version: 1\nname: demo\n${workflow}services:\n  app:\n    source: managed\n    template: nextjs\n    path: app\n    port: 3000\n    preview: browser\n    ready: { path: /, timeoutSeconds: 20 }\n`;
const YAML_PROTECTED = yaml('workflow:\n  protectedPaths: [config]\n');
const YAML_NONE = yaml('');
const YAML_ADDED = yaml('workflow:\n  protectedPaths: [config]\n  pageChecks:\n    - { service: app, path: / }\n');
const YAML_BROKEN = 'version: 1\nname: demo\nservices: 5\n';
const REQ_PLAIN = '## R1. 제목\n- 종류: api · 우선순위: must\n- 인수 조건:\n  - 하면 한다\n';
const REQ_VERIFIED = `${REQ_PLAIN}- 확인: 범수 · 2026-10-01 · 체크포인트 abc1234 · 메모 눈으로 봄\n`;
const REQ_RESERVED_NOTE = `${REQ_PLAIN}- 확인: 범수 · 2026-10-01 · 체크포인트 abc1234 · 메모 \uE001끝\n`;
const BLOCK_VERIFIED = '{"requirements":[{"id":"R1","title":"제목","kind":"api","priority":"must","acceptance":["하면 한다"],"manualVerification":{"by":"범수","at":"2026-10-01","sha":"abc1234","note":"봄"}}]}';
const REQ_BLOCK = `${REQ_PLAIN}\n<!-- b-studio-requirements\n${BLOCK_VERIFIED}\n-->\n`;
const REQ_TWO = '## R1. 첫째\n- 종류: api · 우선순위: must\n- 인수 조건:\n  - 하면 한다\n- 확인: 범수 · 2026-10-01 · 체크포인트 abc1234 · 메모 봄\n\n## R2. 둘째\n- 종류: ui · 우선순위: should · 개정: 2\n- EARS(event): 누르면 열려야 한다\n- 인수 조건:\n  - 누르면 열린다\n';
const REQ_TWO_NO_VERIFY = REQ_TWO.replace('- 확인: 범수 · 2026-10-01 · 체크포인트 abc1234 · 메모 봄\n', '');
const LONG_TITLE = `## R1. ${'가'.repeat(201)}\n- 종류: api · 우선순위: must\n- 인수 조건:\n  - 하면 한다\n- 확인: 범수 · 2026-10-01 · 체크포인트 abc1234 · 메모 봄\n`;
const WEB_SERVICES = [['api', { path: 'api', template: 'fastapi' }], ['web', { path: 'web', template: 'nextjs', includes: ['shared'] }]];
const check = (name: string, ok: boolean, extra: Json = {}): Json => ({ stage: 'review', name, ok, attempts: 1, ...(ok ? {} : { detail: `${name} 실패` }), ...extra });

const scenarios: Scenario[] = [
  // ── 끝까지 도는 경로(바뀐 파일 0개) ──
  { name: 'e2e-pass-no-changes', kind: 'e2e' },
  { name: 'e2e-empty-workflow-object', kind: 'e2e', workflow: {} },
  { name: 'e2e-requirement-forged-retry', kind: 'e2e', after: { 'docs/requirements.md': REQ_VERIFIED } },
  { name: 'e2e-requirement-forged-exhausted-at-limit', kind: 'e2e', after: { 'docs/requirements.md': REQ_VERIFIED }, attempts: 2, maxAttempts: 3 },
  { name: 'e2e-requirement-forged-max-one', kind: 'e2e', after: { 'docs/requirements.md': REQ_VERIFIED }, maxAttempts: 1 },
  { name: 'e2e-requirement-forged-in-json-block', kind: 'e2e', after: { 'docs/requirements.md': REQ_BLOCK } },
  { name: 'e2e-requirement-reserved-char-in-record', kind: 'e2e', after: { 'docs/requirements.md': REQ_RESERVED_NOTE } },
  { name: 'e2e-requirement-removed-record-passes', kind: 'e2e', before: { 'docs/requirements.md': REQ_VERIFIED }, after: { 'docs/requirements.md': REQ_PLAIN } },
  { name: 'e2e-requirement-document-deleted', kind: 'e2e', before: { 'docs/requirements.md': REQ_VERIFIED }, after: { 'docs/requirements.md': null } },
  { name: 'e2e-requirement-unchanged-verified-passes', kind: 'e2e', before: { 'docs/requirements.md': REQ_VERIFIED } },

  // ── 바뀐 파일이 있는 경로: filesToVerify·markVersion까지 TS와 같고, 서비스 확인 콜백(c-1c)에서 둘 다 끊는다 ──
  { name: 'e2e-changed-stops-at-stray-processes', kind: 'e2e', tracked: ['b.txt', 'a.txt'], stopAt: ['strayProcesses'] },
  { name: 'e2e-changed-files-sorted-utf16', kind: 'e2e', tracked: ['\uFF5E.txt', '\u{10000}.txt', 'B.txt', 'a.txt'], stopAt: ['strayProcesses'] },
  { name: 'e2e-changed-with-forged-record', kind: 'e2e', tracked: ['a.txt'], after: { 'docs/requirements.md': REQ_VERIFIED }, stopAt: ['strayProcesses'] },
  { name: 'e2e-changed-spec-weakened', kind: 'e2e', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_NONE }, tracked: ['studio.yaml'], stopAt: ['strayProcesses'] },
  { name: 'e2e-changed-spec-added-unadopted', kind: 'e2e', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_ADDED }, tracked: ['studio.yaml'], stopAt: ['strayProcesses'] },
  { name: 'e2e-changed-spec-allowed-merged', kind: 'e2e', allow: true, workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_ADDED }, tracked: ['studio.yaml'], stopAt: ['strayProcesses'] },
  { name: 'e2e-recheck-skips-changed-count', kind: 'e2e', recheck: true, stopAt: ['strayProcesses'] },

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

  // ── filesToVerify·missingStages ──
  { name: 'probe-files-to-verify-since-version', kind: 'probe', tracked: ['\uFF5E.txt', '\u{10000}.txt', 'B.txt', 'a.txt'], requests: [{ op: 'filesToVerify' }, { op: 'markVersion' }, { op: 'filesToVerify' }] },
  {
    name: 'probe-files-to-verify-failed-services',
    kind: 'probe',
    managed: WEB_SERVICES,
    tracked: ['api/a.py', 'web/w.ts', 'shared/s.ts', 'README.md', 'studio.yaml'],
    requests: [
      { op: 'markVersion' },
      { op: 'filesToVerify' },
      { op: 'setState', failedServices: ['api'] },
      { op: 'filesToVerify' },
      { op: 'setState', failedServices: ['web'] },
      { op: 'filesToVerify' },
      { op: 'setState', failedServices: ['api', 'web'] },
      { op: 'filesToVerify' },
      { op: 'setState', failedServices: ['none'] },
      { op: 'filesToVerify' },
    ],
  },
  {
    name: 'probe-missing-stages-default',
    kind: 'probe',
    requests: [{ op: 'missingStages', passed: [] }, { op: 'missingStages', passed: ['run'] }, { op: 'missingStages', passed: ['run', 'review', 'run'] }, { op: 'missingStages', passed: ['run', 'contract_check', 'review'] }, { op: 'missingStages', passed: ['plan', 'checkpoint'] }],
  },
  { name: 'probe-missing-stages-required-list', kind: 'probe', workflow: { required: ['plan', 'run', 'review', 'checkpoint'] }, requests: [{ op: 'missingStages', passed: [] }, { op: 'missingStages', passed: ['review'] }] },
  { name: 'probe-missing-stages-required-without-verification', kind: 'probe', workflow: { required: ['implement', 'checkpoint'] }, requests: [{ op: 'missingStages', passed: [] }] },
  {
    name: 'probe-missing-stages-declared-checks-inserted',
    kind: 'probe',
    workflow: { tests: [{ name: 'unit', service: 'api', command: ['npm', 'test'] }], pageChecks: [{ service: 'web', path: '/', mode: 'http' }], concurrencyChecks: [{ name: 'c', service: 'api', method: 'GET', path: '/x', requests: 2, expectStatus: 200 }], loadChecks: [{ name: 'l', service: 'api', path: '/x', requests: 5, concurrency: 1 }] },
    requests: [{ op: 'missingStages', passed: [] }, { op: 'missingStages', passed: ['run', 'contract_check', 'test', 'review'] }],
  },

  // ── reviewChecks ──
  { name: 'probe-review-checks-clean', kind: 'probe', workflow: { protectedPaths: ['config'], maxChangedFiles: 5 }, tracked: ['src/a.ts'], requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-protected-and-size', kind: 'probe', workflow: { protectedPaths: ['config', 'docs/keep.md'], maxChangedFiles: 2 }, tracked: ['config/a.yml', 'docs/keep.md', 'x.txt', 'y.txt'], requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-no-workflow', kind: 'probe', tracked: ['a.txt'], requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-recheck-ignores-changes', kind: 'probe', recheck: true, workflow: { protectedPaths: ['config'], maxChangedFiles: 1 }, tracked: ['config/a.yml', 'x.txt'], testChanges: [{ status: 'D', path: 'tests/a.test.ts' }], requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-uncovered-service', kind: 'probe', managed: WEB_SERVICES, tracked: ['web/src/foo.test.ts', 'web/app/page.tsx', 'api/main.py'], workflow: { tests: [{ name: 'api-test', service: 'api', command: ['pytest'] }] }, requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-auto-and-declared-pages', kind: 'probe', managed: WEB_SERVICES, tracked: ['web/app/page.tsx', 'web/app/cart/page.tsx'], workflow: { pageChecks: [{ service: 'web', path: '/cart', mode: 'http' }], autoPageChecks: { service: 'web', mode: 'http' } }, requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-test-file-deleted', kind: 'probe', tracked: ['tests/a.test.ts'], testChanges: [{ status: 'D', path: 'tests/a.test.ts' }], requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-test-file-deleted-allowed', kind: 'probe', allow: true, tracked: ['tests/a.test.ts'], testChanges: [{ status: 'D', path: 'tests/a.test.ts' }], requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-skip-marker-added', kind: 'probe', tracked: ['tests/b.test.ts'], testChanges: [{ status: 'M', path: 'tests/b.test.ts', added: ["it.skip('x', () => {})"], assertions: { added: 0, removed: 2 } }], requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-test-changes-unreadable', kind: 'probe', tracked: ['a.txt'], testChangesError: '변경을 읽지 못했습니다', requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-test-changes-unreadable-allowed', kind: 'probe', allow: true, tracked: ['a.txt'], testChangesError: '변경을 읽지 못했습니다', requests: [{ op: 'reviewChecks' }] },
  { name: 'probe-review-checks-reserved-char-file', kind: 'probe', workflow: { protectedPaths: ['config'] }, tracked: ['config/\uE001.txt'], requests: [{ op: 'reviewChecks' }] },

  // 쓰기 직전 고정값과 바이트까지 같은 보호 경로 파일은 보호 경로 확인에서 빠진다(이름이 아니라 위치로 넘긴다)
  { name: 'probe-review-checks-restored-protected-file', kind: 'probe', workflow: { protectedPaths: ['config'] }, before: { 'config/a.yml': 'x\n', 'config/b.yml': 'y\n' }, pin: ['config/a.yml', 'config/b.yml'], after: { 'config/b.yml': 'z\n' }, tracked: ['config/a.yml', 'config/b.yml', 'src/c.ts'], requests: [{ op: 'reviewChecks' }] },
  // 이름에 예약 글자가 든 서비스 경로·파일: 두 쪽을 같은 규칙으로 인코딩해야 같은 서비스로 읽힌다
  { name: 'probe-review-checks-reserved-char-service-path', kind: 'probe', managed: [['web', { path: 'web\uE001', template: 'nextjs' }]], tracked: ['web\uE001/src/a.test.ts'], requests: [{ op: 'reviewChecks' }] },
  // 허용해서 갈아 끼운 선언이 뒤의 reviewChecks에 쓰인다(부를 때의 프로젝트를 읽는다)
  { name: 'probe-review-declared-allowed-then-review-checks-reads-merged', kind: 'probe', allow: true, managed: [['app', { path: 'app', template: 'nextjs' }]], workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_ADDED }, tracked: ['studio.yaml', 'app/app/page.tsx'], requests: [{ op: 'reviewChecks' }, { op: 'reviewDeclared' }, { op: 'reviewChecks' }] },

  // ── reviewDeclared ──
  { name: 'probe-review-declared-unchanged-spec-not-read', kind: 'probe', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_BROKEN }, requests: [{ op: 'reviewDeclared' }] },
  { name: 'probe-review-declared-tracked-same', kind: 'probe', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }] },
  { name: 'probe-review-declared-weakened', kind: 'probe', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_NONE }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }, { op: 'missingStages', passed: [] }] },
  { name: 'probe-review-declared-added-unadopted-then-cleared', kind: 'probe', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_ADDED }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }, { op: 'missingStages', passed: [] }, { op: 'reviewDeclared' }] },
  { name: 'probe-review-declared-allowed-merged-then-stages', kind: 'probe', allow: true, workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_ADDED }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }, { op: 'missingStages', passed: ['run'] }, { op: 'reviewChecks' }, { op: 'filesToVerify' }] },
  { name: 'probe-review-declared-allowed-weakened-policy', kind: 'probe', allow: true, workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_NONE }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }, { op: 'missingStages', passed: [] }] },
  { name: 'probe-review-declared-allowed-unchanged-reads-anyway', kind: 'probe', allow: true, workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, requests: [{ op: 'reviewDeclared' }] },
  { name: 'probe-review-declared-spec-broken', kind: 'probe', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_BROKEN }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }] },
  { name: 'probe-review-declared-spec-broken-allowed', kind: 'probe', allow: true, workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_BROKEN }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }] },
  { name: 'probe-review-declared-spec-deleted', kind: 'probe', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': null }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }] },
  { name: 'probe-review-declared-spec-deleted-allowed', kind: 'probe', allow: true, workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': null }, tracked: ['studio.yaml'], requests: [{ op: 'reviewDeclared' }] },

  // ── requirementRecords ──
  { name: 'probe-requirement-records-unchanged', kind: 'probe', before: { 'docs/requirements.md': REQ_TWO }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-forged', kind: 'probe', before: { 'docs/requirements.md': REQ_TWO_NO_VERIFY }, after: { 'docs/requirements.md': REQ_TWO }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-removed-one', kind: 'probe', before: { 'docs/requirements.md': REQ_TWO }, after: { 'docs/requirements.md': REQ_TWO_NO_VERIFY }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-requirement-removed', kind: 'probe', before: { 'docs/requirements.md': REQ_TWO }, after: { 'docs/requirements.md': REQ_PLAIN.replace('R1', 'R9') }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-block-only-verification-removed', kind: 'probe', before: { 'docs/requirements.md': REQ_BLOCK }, after: { 'docs/requirements.md': REQ_PLAIN }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-document-created-with-record', kind: 'probe', after: { 'docs/requirements.md': REQ_TWO }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-document-deleted', kind: 'probe', before: { 'docs/requirements.md': REQ_TWO }, after: { 'docs/requirements.md': null }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-empty-both', kind: 'probe', requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-not-a-requirement-doc', kind: 'probe', before: { 'docs/requirements.md': '그냥 글\n' }, after: { 'docs/requirements.md': '다른 글\n' }, requests: [{ op: 'requirementRecords' }] },

  // ── Node와 일부러 다름: 선언한 검사가 있으면 TS는 계획을 답하고 이 엔진은 fatal ──
  // 요구사항 문서가 스키마를 통과하지 못해 TS는 JSON 블록·빈 목록으로 되돌아가지만 이 엔진은 id를 확인하지 못해 닫는다
  { name: 'probe-requirement-records-invalid-draft-rust-fatal', kind: 'probe', rustFatal: true, before: { 'docs/requirements.md': REQ_PLAIN }, after: { 'docs/requirements.md': LONG_TITLE }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-broken-json-block-rust-fatal', kind: 'probe', rustFatal: true, before: { 'docs/requirements.md': REQ_PLAIN }, after: { 'docs/requirements.md': `${REQ_PLAIN}\n<!-- b-studio-requirements\n{깨짐\n-->\n` }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-declared-begin-tests-rust-fatal', kind: 'probe', rustFatal: true, workflow: { tests: [{ name: 'unit', service: 'api', command: ['npm', 'test'] }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-pages-rust-fatal', kind: 'probe', rustFatal: true, workflow: { pageChecks: [{ service: 'web', path: '/', mode: 'http' }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-concurrency-rust-fatal', kind: 'probe', rustFatal: true, workflow: { concurrencyChecks: [{ name: 'c', service: 'api', method: 'GET', path: '/x', requests: 2, expectStatus: 200 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-loads-rust-fatal', kind: 'probe', rustFatal: true, workflow: { loadChecks: [{ name: 'l', service: 'api', path: '/x', requests: 5, concurrency: 1 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-auto-rust-fatal', kind: 'probe', rustFatal: true, workflow: { autoPageChecks: { service: 'web', mode: 'http' } }, requests: [{ op: 'declaredBegin' }] },
];

function put(root: string, file: string, text: string | null): void {
  const target = path.join(root, file);
  if (text === null) {
    rmSync(target, { force: true });
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

if (AUTO_PAGE_MAX !== 10) throw new Error(`AUTO_PAGE_MAX가 ${AUTO_PAGE_MAX}로 바뀌었습니다. crates/bstudio-io/src/gate_host/reads.rs의 AUTO_PAGE_MAX를 같이 고치세요`);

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
  const project = { root, spec: scenario.workflow ? { workflow: scenario.workflow } : {}, managed: scenario.managed ?? [] } as unknown as LoadedProject;
  for (const [file, text] of Object.entries(scenario.before ?? {})) put(root, file, text);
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
    allowCheckChanges: scenario.allow === true,
    ...(scenario.recheck ? { recheck: true } : {}),
    ...(scenario.testChanges !== undefined || scenario.testChangesError !== undefined
      ? {
          testChanges: async () => {
            if (scenario.testChangesError !== undefined) throw new Error(scenario.testChangesError);
            return scenario.testChanges as never;
          },
        }
      : {}),
  });
  if (scenario.attempts !== undefined) gate.attempts = scenario.attempts;
  for (const file of scenario.pin ?? []) await workspace.pinBeforeWrite(file);
  for (const [file, text] of Object.entries(scenario.after ?? {})) put(root, file, text);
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
      const request = JSON.parse(text) as Json;
      // 서비스 확인 콜백(c-1c의 몫)은 이 조각의 범위 밖이라 TS도 여기서 끊는다. Rust는 같은 자리를 모름으로 닫는다
      const response = (scenario.stopAt ?? []).includes(String(request.op)) ? JSON.stringify({ fatal: true }) : await hook(text);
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
