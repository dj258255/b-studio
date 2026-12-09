/**
 * 게이트 호스트(H6c-1a 뼈대 ADR-310, H6c-1b 판정 읽기 ADR-311, H6c-1c 서비스 확인 ADR-312, H6c-2a 선언한 시험 ADR-313, H6c-2c 동시 요청 확인 ADR-314, H6c-2b 변경 전 기준 라벨 ADR-315, H6c-3a 화면 확인 ADR-317, H6c-3b 자동 화면 확인 ADR-318, H6c-3c 부하 확인 ADR-319) 벡터 생성기. 기대값은 진짜 TS `VerificationGate.check()`가 낸다. 손으로 쓰지 않는다.
 *
 * 순서 기계(`gate_check.rs`)는 TS 쪽과 Rust 쪽이 같은 코드이므로 달라질 수 있는 곳은 콜백(op → 응답)뿐이다. 그래서 `native.gateCheckRun`을 감싸 콜백 대본을 뽑는다.
 *  - `e2e`: 진짜 `gateCheckRun`을 부르되 훅을 감싸 `{op, 요청, 응답}`을 모두 적는다. 바뀐 파일이 있는 경로도 끝까지 돈다(서비스 확인 콜백, H6c-1c).
 *    TS의 가짜 샌드박스는 `sandbox` 대본대로 답하고, Rust는 같은 대본을 효과(`GateEffects`)로 답한다. Rust는 모든 op를 자기 값으로 답하고(대본을 돌려주지 않는다) 요청 열·응답이 TS와 같아야 한다.
 *    서비스 여럿이 동시에 재시작하는 사례(`unordered`)는 서비스 사이의 호출 순서가 실행기마다 달라 op의 (요청, 응답) 짝을 정렬해 견준다.
 *  - `probe`: 감싼 함수가 `gateCheckRun`을 부르지 않고 받은 훅에 요청을 직접 넣어 응답을 적는다. 순서 기계가 한 경로에서 부르지 않는 모양(`setState`의 여러 필드, `retrySleep`,
 *    `declaredBegin`의 선언 모양 등)을 TS와 견주려는 것이다. 끝에 게이트의 공개 필드와 이벤트도 적는다.
 * `before`는 게이트를 만들기 전에, `after`는 만든 뒤(실행 중)에 프로젝트 폴더에 쓰는 파일이다(`null`은 지운다). 요구사항 문서의 "실행 전 모습"은 만들 때 고정된다.
 * `rustFatal`이 참인 probe는 **Node와 일부러 다르다**: TS는 답하지만 이 엔진은 `{fatal:true}`(모름)로 닫는다(스키마 밖 모양의 부하 선언·선언하지 않은 부하 요청(H6c-3c), 발급·승인하지 않은 주소(H6c-2c·H6c-3a), 자동 화면 확인을 선언하지 않았거나 `declaredBegin` 앞에 부른 자동 콜백·선언하지 않은 서비스 경로(H6c-3b)).
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로·시각·inode가 없고, 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다.
 *
 * 실행(저장소 루트, `pnpm build:native` 뒤): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-gate-host-vectors.ts
 * 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { native } from '../../../../packages/sandbox/src';
import { SandboxError } from '../../../../packages/sandbox/src/errors';
import type { LoadRequest, LoadResult } from '../../../../packages/sandbox/src/types';
import type { LoadedProject } from '@jangseung/spec';
import { AUTO_PAGE_MAX } from '../../../../packages/spec/src/schema';
import type { AgentEvent } from '../../../../packages/agent/src/agent-types';
import { BrowserUnavailableError, StepFailedError, type BrowserPageOptions, type BrowserPageResult, type BrowserPageStep } from '../../../../packages/agent/src/browser-check';
import { VerificationGate } from '../../../../packages/agent/src/gate';
import { BASELINE_READY_MARK, BASELINE_SCRIPT, MAX_BASELINE_BYTES, MAX_BASELINE_FILES, baselineFromCheckpoints, type BaselineSource } from '../../../../packages/agent/src/test-baseline';
import { encodeStrings } from '../../../../packages/agent/src/verify';
import { Workspace } from '../../../../packages/agent/src/workspace';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'gate-host-vectors.json');

type Json = Record<string, unknown>;

interface SandboxScript {
  /** `strayProcesses`가 돌려줄 보고 */
  strays?: unknown[];
  /** `strayProcesses`가 던질 오류 글 */
  strayError?: string;
  syncError?: { message: string; platform?: boolean };
  /** 서비스별 재시작 실패 */
  restart?: Record<string, { message: string; platform?: boolean }>;
  /** 서비스별 로그 줄 */
  logs?: Record<string, string[]>;
  /** 서비스별로 로그를 읽다 던질 오류 글(그때까지의 줄은 돌려준다) */
  logsError?: Record<string, string>;
  stats?: { service: string; oomKilled?: boolean; memoryLimitBytes?: number }[];
  statsError?: string;
  secrets?: string[];
  /** `sandbox.exec`의 대본. 키는 `서비스 명령(공백으로 이음)`이고 없으면 종료 코드 0·빈 출력이다 */
  exec?: Record<string, { exitCode?: number; stdout?: string; stderr?: string; error?: { message: string; platform?: boolean } }>;
  /**
   * 변경 전 기준 실행(H6c-2b)의 대본: 표준 입력을 넣은 `sandbox.exec`(기준 스크립트). `exitCode`가 null이면 코드가 없고, 없으면 1이다.
   * `ready`가 false면 표시를 찍지 않았다(복사·되돌리기에서 멈춤). `rawStdout`이 있으면 표준 출력을 그 글 그대로 쓴다. `hang`은 취소·시간 초과까지 기다린다
   */
  baselineExec?: { exitCode?: number | null; stdout?: string; rawStdout?: string; ready?: boolean; hang?: boolean; error?: { message: string; platform?: boolean } };
  /** `sandbox.endpoint`의 대본(없으면 `http://127.0.0.1:1`) */
  endpoint?: { url?: string; error?: { message: string; platform?: boolean } };
  /** 서비스 요청의 대본. 키는 `METHOD href`. 없으면 상태 200·본문 `{}`다 */
  http?: Record<string, HttpEntry>;
  /** 서비스 요청의 대본(요청한 순서대로 N번째). 있으면 `http`보다 먼저 쓴다 */
  httpSeq?: HttpEntry[];
  /** 브라우저 러너의 대본(H6c-3a). 키는 href이고 없으면 기본 결과다 */
  browser?: Record<string, BrowserEntry>;
  /** 부하 러너(`sandbox.runLoad`)의 대본(H6c-3c). 없으면 러너가 있고(지원) 요청대로 응답 200 전부·p95 150ms를 낸다 */
  load?: LoadScript;
  /** 스크린샷 저장(`saveArtifact`)의 대본(H6c-3a). 없으면 저장할 곳이 없다. `ok`는 식별자 `art:이름`, `fail`은 던짐, `empty`는 빈 식별자 */
  save?: 'ok' | 'fail' | 'empty';
}

/** 부하 러너가 잰 값을 만드는 대본(H6c-3c). 기계에 달린 값(걸린 시간)을 넣지 않는다: `elapsedMs`는 100으로 고정이다 */
interface LoadScript {
  /** 참이면 `sandbox.runLoad`가 없다(지원 안 함) */
  unsupported?: boolean;
  error?: { message: string; platform?: boolean };
  /** 응답 시간 p95(ms). 기본 150 */
  p95?: number;
  /** 상태 코드별 응답 수. 기본은 전부 200 */
  statuses?: Record<string, number>;
  /** 응답을 받지 못한 사유별 수. 기본 없음 */
  errors?: Record<string, number>;
  /** 응답 시간을 낸 표본 수. 기본은 받은 응답 수 */
  latencyCount?: number;
  /** 러너 밀림 p99(ms). 기본 1 */
  loopP99?: number;
}

interface StepSpec {
  label: string;
  ok: boolean;
  detail?: string;
  /** 있으면 이 글을 스크린샷 바이트로 쓴다 */
  shot?: string;
}

/** 브라우저 러너가 한 번 돌고 낸 결과나 오류(H6c-3a) */
interface BrowserEntry {
  /** 헤드리스 브라우저를 못 띄운 오류의 글 */
  unavailable?: string;
  /** 단계 실패 오류: 글과 그때까지의 단계 */
  stepFailed?: { message: string; steps?: StepSpec[] };
  /** 그 밖의 오류의 글 */
  error?: { message: string; platform?: boolean };
  /** 기본 결과 위에 덮어쓸 필드 */
  result?: Json;
  blocked?: string[];
  loadMs?: number;
  steps?: StepSpec[];
}

/** 변경 전 나무의 재료(H6c-2b). `snapshot`은 재료를 그대로 주고, `store`는 진짜 TS `baselineFromCheckpoints`가 가짜 저장소에서 읽는다(상한 시험) */
type BaselineSpec =
  | { snapshot: { kind: 'ok'; files: { path: string; content: string | null; executable: boolean }[] } | { kind: 'unknown'; reason: string } | { throws: string } }
  | { store: { files: { path: string; bytes: number | null; executable?: boolean }[] } };

interface HttpEntry {
  status?: number;
  text?: string;
  error?: { message: string; platform?: boolean };
}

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
  /** `before` 다음에 만드는 심볼릭 링크(경로 → 상대 경로의 대상). 대상은 기계에 달린 값이 아니다 */
  links?: Record<string, string>;
  /** `before` 다음에 만드는 큰 파일(경로 → 바이트 수, 내용은 `a`). 벡터에 내용을 싣지 않으려는 것이다 */
  bigFiles?: Record<string, number>;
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
  /** 가짜 샌드박스 대본(TS의 가짜 샌드박스와 Rust의 효과가 같은 대본으로 답한다) */
  sandbox?: SandboxScript;
  /** 변경 전 기준의 재료(H6c-2b). 없으면 기준 출처가 없다(TS는 `no-baseline`, Rust는 효과를 꽂지 않음) */
  baseline?: BaselineSpec;
  /** 시험 시간 상한(ms)을 이 값으로 줄인다: TS는 `AbortSignal.timeout`을, Rust는 `test_timeout_ms`를 바꾼다(변경 전 기준의 시간 초과 사례) */
  shortTimeoutMs?: number;
  /** 검증 범위 `light` */
  light?: boolean;
  /** e2e: 서비스 사이의 호출 순서를 견주지 않는다(짝을 정렬해 견준다) */
  unordered?: boolean;
  /** e2e: **Node와 일부러 다르다**. TS는 선언한 검사를 돌려 끝까지 가지만 이 엔진은 이 op에서 fatal로 닫고 `check()`가 `Err`다(c-2·c-3 전). 그 앞의 요청 열·응답은 TS와 같다 */
  rustStopsAt?: string;
  /** probe: 훅에 넣을 요청(경계 인코딩 전의 값) */
  requests?: Json[];
  /** probe: 요청을 넣기 전에 취소 신호를 세운다 */
  abort?: boolean;
  /** probe: TS는 답하지만 Rust는 fatal로 닫는다(Node와 일부러 다름) */
  rustFatal?: boolean;
  /** probe: 이 번호부터의 요청만 Rust가 fatal로 닫는다(앞의 요청은 TS와 같아야 한다) */
  rustFatalFrom?: number;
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
const T_UNIT = { name: 'unit', service: 'api', command: ['npm', 'test'] };
const T_WEB = { name: 'e2e', service: 'web', command: ['pnpm', 'e2e'] };
/** 선언한 시험 사례의 바탕: api 서비스 하나와 바뀐 파일 하나(서비스 확인을 지나 선언한 검사까지 간다) */
const TESTS_BASE = { managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'] };
/** 한 번만 성공해야 하는 구매 요청 세 개(동시 요청 확인, H6c-2c) */
/** 부하 확인 선언 하나. 엔진이 러너에 보내는 요청(`load_request_for`)은 `LOAD_REQUEST`다 */
const LOAD_P95 = { name: 'orders-p95', service: 'api', method: 'POST', path: '/orders', concurrent: 10, requests: 20, expect: { p95Ms: 200 } };
const LOAD_REQUEST = { service: 'api', method: 'POST', path: '/orders', concurrent: 10, requests: 20 };
const CONC_BUY = { name: 'buy', service: 'api', method: 'POST', path: '/buy', concurrent: 3, headers: { 'x-test': '1' }, body: '{"id":1}', expect: { successCount: { exactly: 1 }, allStatusIn: [201, 409] } };
const CONC_THEN = { ...CONC_BUY, expect: { ...CONC_BUY.expect, then: { path: '/stock', jsonPath: 'stock', equals: 0 } } };
const ONE_WINNER: HttpEntry[] = [{ status: 201, text: '{"ok":1}' }, { status: 409, text: '{}' }, { status: 409, text: '{}' }];
const BUY_URL = 'POST http://127.0.0.1:1/buy';
/** 화면 확인 사례(H6c-3a)의 바탕: web 서비스 하나와 바뀐 파일 하나 */
const WEB_BASE = { managed: [['web', { path: 'web', template: 'nextjs' }]], before: { 'web/a.tsx': 'export default 1;\n' }, tracked: ['web/a.tsx'] };
const PAGE = { service: 'web', path: '/', mode: 'http', expectStatus: 200 };
const PAGE_B = { ...PAGE, mode: 'browser' };
const ROOT_URL = 'GET http://127.0.0.1:1/';
const STEP_OK: StepSpec = { label: 'open /', ok: true, shot: 'png0' };
/** 자동 화면 확인 사례(H6c-3b)의 바탕: web 서비스 하나(자동으로 여는 화면은 http 방식이라 브라우저를 쓰지 않는다) */
const AUTO_BASE = { managed: [['web', { path: 'web', template: 'nextjs' }]] };
const AUTO_WEB_API = { managed: [['api', { path: 'api', template: 'fastapi' }], ['web', { path: 'web', template: 'nextjs' }]] };
const AUTO_CFG = { service: 'web', mode: 'http', expectStatus: 200 };
const AUTO_SRC = 'export default function Page() { return null; }\n';
const AUTO_LIST_PAGE = "import { List } from '../../components/List';\nexport default function P() { return List; }\n";
/** studio.yaml(web 서비스 하나). `auto`는 `autoPageChecks`의 YAML 값이다 */
const yamlAuto = (auto: string | null): string => `version: 1\nname: demo\n${auto === null ? '' : `workflow:\n  autoPageChecks: ${auto}\n`}services:\n  web:\n    source: managed\n    template: nextjs\n    path: web\n    port: 3000\n    preview: browser\n    ready: { path: /, timeoutSeconds: 20 }\n`;
const COMPOSE_WEB = 'services:\n  web:\n    image: busybox:1.37\n    command: ["sleep", "3600"]\n';
const AUTO_YAML_FILES = (auto: string | null): Record<string, string> => ({ 'studio.yaml': yamlAuto(auto), 'compose.yaml': COMPOSE_WEB });
const AUTO_PAGE_DYN = 'web/app/orders/[id]/page.tsx';
const AUTO_BEGIN = { op: 'declaredBegin' };
/** 변경 전 기준 사례(H6c-2b)의 바탕: 바뀐 파일 셋(고친 파일·새로 만든 파일·실행 파일)의 기준 재료와, 실패하는 시험 */
const OK_BASELINE: BaselineSpec = { snapshot: { kind: 'ok', files: [{ path: 'api/a.py', content: 'print(0)\n', executable: false }, { path: 'api/new.py', content: null, executable: false }, { path: 'api/run.sh', content: '#!/bin/sh\n', executable: true }] } };
const FAILING_UNIT: SandboxScript = { exec: { 'api npm test': { exitCode: 1, stderr: 'expected 1 got 2' } } };
const storeFiles = (count: number, bytes: number): { path: string; bytes: number }[] => Array.from({ length: count }, (_, n) => ({ path: `api/f${n}.py`, bytes }));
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

  // ── 바뀐 파일이 있는 경로: 서비스 확인 콜백(c-1c)까지 끝까지 돈다 ──
  { name: 'e2e-changed-stops-at-stray-processes', kind: 'e2e', tracked: ['b.txt', 'a.txt'] },
  { name: 'e2e-changed-files-sorted-utf16', kind: 'e2e', tracked: ['\uFF5E.txt', '\u{10000}.txt', 'B.txt', 'a.txt'] },
  { name: 'e2e-changed-with-forged-record', kind: 'e2e', tracked: ['a.txt'], after: { 'docs/requirements.md': REQ_VERIFIED } },
  { name: 'e2e-changed-spec-weakened', kind: 'e2e', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_NONE }, tracked: ['studio.yaml'] },
  { name: 'e2e-changed-spec-added-unadopted', kind: 'e2e', workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_ADDED }, tracked: ['studio.yaml'] },
  { name: 'e2e-changed-spec-allowed-merged', kind: 'e2e', allow: true, workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_ADDED }, tracked: ['studio.yaml'] },
  { name: 'e2e-recheck-skips-changed-count', kind: 'e2e', recheck: true },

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

  // ── 서비스 확인(c-1c): 끝까지 도는 경로 ──
  { name: 'e2e-service-pass-single', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'] },
  { name: 'e2e-service-pass-two-services', kind: 'e2e', unordered: true, managed: WEB_SERVICES, before: { 'api/a.py': 'print(1)\n', 'web/b.ts': 'export {}\n' }, tracked: ['api/a.py', 'web/b.ts'] },
  { name: 'e2e-service-restart-fails', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { restart: { api: { message: '포트 3000 응답 없음' } }, logs: { api: ['starting', 'Error: boom'] } } },
  { name: 'e2e-service-restart-fails-exhausted-at-limit', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], attempts: 2, maxAttempts: 3, sandbox: { restart: { api: { message: '준비 안 됨' } } } },
  { name: 'e2e-service-partial-failure-one-of-two', kind: 'e2e', unordered: true, managed: WEB_SERVICES, before: { 'api/a.py': 'print(1)\n', 'web/b.ts': 'export {}\n' }, tracked: ['api/a.py', 'web/b.ts'], sandbox: { restart: { web: { message: '웹 준비 안 됨' } }, logs: { web: ['Error: web'] } } },
  { name: 'e2e-service-oom-killed', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { restart: { api: { message: '종료됨' } }, stats: [{ service: 'api', oomKilled: true, memoryLimitBytes: 536870912 }] } },
  { name: 'e2e-service-stats-and-logs-error-swallowed', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { restart: { api: { message: '준비 안 됨' } }, statsError: '통계 실패', logs: { api: ['a', 'b'] }, logsError: { api: '로그 끊김' } } },
  { name: 'e2e-service-sync-fails', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { syncError: { message: '컨테이너에 파일이 안 보임' } } },
  { name: 'e2e-service-sync-platform-failure-exhausted', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { syncError: { message: '도커가 응답하지 않습니다', platform: true } } },
  { name: 'e2e-service-restart-platform-failure-exhausted', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { restart: { api: { message: '도커 끊김', platform: true } } } },
  { name: 'e2e-service-stray-found-restarts-unchanged-service', kind: 'e2e', unordered: true, managed: WEB_SERVICES, before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { strays: [{ service: 'web', processes: [{ pid: 5, command: 'python -m http.server' }, { pid: 6, command: '' }, { pid: 7, command: 'a' }, { pid: 8, command: 'b' }] }] } },
  { name: 'e2e-service-stray-report-error', kind: 'e2e', unordered: true, managed: WEB_SERVICES, before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { strays: [{ service: 'web', error: 'ps를 읽지 못함' }] } },
  { name: 'e2e-service-stray-lookup-fails-restarts-all', kind: 'e2e', unordered: true, managed: WEB_SERVICES, before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], sandbox: { strayError: '컨테이너 상태를 읽지 못함' } },
  { name: 'e2e-service-secret-leak', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'key = "x"\n' }, tracked: ['api/a.py'], sandbox: { secrets: ['DB_URL'] } },
  { name: 'e2e-service-unmatched-file', kind: 'e2e', managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'README.md': '# x\n' }, tracked: ['README.md'] },
  { name: 'e2e-service-light-mode', kind: 'e2e', light: true, managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'] },
  { name: 'e2e-service-recheck-reloads-spec', kind: 'e2e', recheck: true, managed: WEB_SERVICES, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_NONE } },
  { name: 'e2e-service-spec-changed-reloads-declared-services', kind: 'e2e', unordered: true, workflow: { protectedPaths: ['config'] }, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED, 'app/x.ts': 'x\n' }, after: { 'studio.yaml': YAML_PROTECTED }, tracked: ['studio.yaml', 'app/x.ts'] },
  { name: 'e2e-service-spec-broken-keeps-old-declaration', kind: 'e2e', unordered: true, managed: [['api', { path: 'api', template: 'fastapi' }]], before: { 'api/a.py': 'print(1)\n', 'compose.yaml': COMPOSE, 'studio.yaml': YAML_PROTECTED }, after: { 'studio.yaml': YAML_BROKEN }, tracked: ['studio.yaml', 'api/a.py'] },
  { name: 'e2e-service-reserved-char-file-name', kind: 'e2e', managed: [['web', { path: 'web', template: 'nextjs' }]], before: { 'web/a.ts': 'x\n' }, tracked: ['web/a.ts'] },

  // ── 선언한 시험(H6c-2a): 끝까지 도는 경로 ──
  { name: 'e2e-tests-pass', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] } },
  { name: 'e2e-tests-fail-baseline-unknown', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { exitCode: 1, stderr: 'expected 1 got 2' } } } },
  { name: 'e2e-tests-fail-long-output-tail', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { exitCode: 2, stdout: Array.from({ length: 60 }, (_, n) => `줄 ${n}`).join('\n'), stderr: '끝\uE001' } } } },
  { name: 'e2e-tests-fail-exhausted-max-one', kind: 'e2e', ...TESTS_BASE, maxAttempts: 1, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { exitCode: 1 } } } },
  { name: 'e2e-tests-exec-error', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { error: { message: '컨테이너가 없습니다' } } } } },
  { name: 'e2e-tests-exec-error-platform', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { error: { message: '도커가 응답하지 않습니다', platform: true } } } } },
  { name: 'e2e-tests-oom-killed-revives', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { exitCode: 137, stderr: 'Killed' } }, stats: [{ service: 'api', oomKilled: true, memoryLimitBytes: 536870912 }] } },
  { name: 'e2e-tests-oom-killed-no-limit', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { exitCode: 137 } }, stats: [{ service: 'api', oomKilled: true }] } },
  { name: 'e2e-tests-oom-stats-error-swallowed', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { exitCode: 137 } }, statsError: '통계 실패' } },
  { name: 'e2e-tests-oom-other-service-not-revived', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { exitCode: 1 } }, stats: [{ service: 'web', oomKilled: true }, { service: 'api', oomKilled: false }] } },
  { name: 'e2e-tests-partial-failure-one-of-two', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { tests: [T_UNIT, T_WEB] }, managed: WEB_SERVICES, sandbox: { exec: { 'web pnpm e2e': { exitCode: 2, stderr: '화면 시험 실패' } } } },
  { name: 'e2e-tests-both-pass', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { tests: [T_UNIT, T_WEB] }, managed: WEB_SERVICES },
  { name: 'e2e-tests-max-attempts-retries-failing', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [{ ...T_UNIT, maxAttempts: 3 }] }, sandbox: { exec: { 'api npm test': { exitCode: 1, stderr: '불안정' } } } },
  { name: 'e2e-tests-clear-reports-uses-includes', kind: 'e2e', ...TESTS_BASE, managed: [['api', { path: 'api', template: 'fastapi', includes: ['shared', 'lib/x'] }]], workflow: { tests: [T_UNIT] } },
  { name: 'e2e-tests-service-not-managed', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [{ name: 'ghost-test', service: 'ghost', command: ['x'] }] }, sandbox: { exec: { 'ghost x': { error: { message: 'ghost 서비스가 없습니다' } } } } },
  { name: 'e2e-tests-reserved-char-name-and-output', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [{ name: '\uE001단위', service: 'api', command: ['npm', 'test'] }] }, sandbox: { exec: { 'api npm test': { exitCode: 1, stdout: '\uE001 출력' } } } },
  { name: 'e2e-tests-light-mode-skips', kind: 'e2e', light: true, ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { exec: { 'api npm test': { exitCode: 1 } } } },
  { name: 'e2e-tests-duplicate-name-graph-error', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT, { ...T_UNIT, command: ['npm', 'run', 'other'] }] } },

  // ── 선언한 시험 처리기(H6c-2a): 요청을 직접 넣어 TS 처리기와 견준다 ──
  { name: 'probe-declared-begin-tests', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT, { ...T_WEB, maxAttempts: 2 }, { name: '\uE001 이름', service: 'api', command: ['pytest', '-k', '가나'] }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-exec-results', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT, T_WEB] }, sandbox: { exec: { 'api npm test': { exitCode: 1, stdout: '출력\uE001', stderr: '오류' }, 'web pnpm e2e': { error: { message: '웹 컨테이너 없음', platform: true } } } }, requests: [{ op: 'declaredExec', service: 'api', command: ['npm', 'test'] }, { op: 'declaredExec', service: 'web', command: ['pnpm', 'e2e'] }] },
  { name: 'probe-declared-exec-ok-empty', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredExec', service: 'api', command: ['npm', 'test'] }] },
  { name: 'probe-declared-clear-reports', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT, T_WEB, { name: 'g', service: 'ghost', command: ['x'] }] }, requests: [{ op: 'declaredClearReports', service: 'api' }, { op: 'declaredClearReports', service: 'web' }, { op: 'declaredClearReports', service: 'ghost' }] },
  { name: 'probe-declared-stats', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, sandbox: { stats: [{ service: 'api', oomKilled: true, memoryLimitBytes: 536870912 }, { service: 'web', oomKilled: false }, { service: 'db', oomKilled: false, memoryLimitBytes: 0 }] }, requests: [{ op: 'declaredStats' }] },
  { name: 'probe-declared-stats-empty', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredStats' }] },
  { name: 'probe-declared-stats-fails', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, sandbox: { statsError: '통계 실패' }, requests: [{ op: 'declaredStats' }] },
  { name: 'probe-declared-restart', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT, T_WEB] }, sandbox: { restart: { web: { message: '준비 안 됨', platform: true } } }, requests: [{ op: 'declaredRestart', service: 'api' }, { op: 'declaredRestart', service: 'web' }] },
  { name: 'probe-declared-redact', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'declaredRedact', text: '비밀 없음', rethrow: false }, { op: 'declaredRedact', text: '\uE001 끝', rethrow: true }, { op: 'declaredRedact', text: '', rethrow: false }] },
  { name: 'probe-declared-page-data', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'declaredPageData', names: ['unit', 'e2e', '\uE001'] }, { op: 'declaredPageData', names: [] }] },
  { name: 'probe-declared-baseline-unknown', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredBaseline', service: 'api', command: ['npm', 'test'] }] },
  { name: 'probe-declared-throw-graph-error-is-fatal', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'declaredThrowGraphError', message: 'task id가 중복됩니다' }] },

  // ── 서비스 확인 처리기(c-1c): 요청을 직접 넣어 TS 처리기와 견준다 ──
  { name: 'probe-verify-begin-shape', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'verifyBegin', files: ['api/a.py', 'web/b.ts'] }, { op: 'verifyBegin', files: [] }, { op: 'verifyBegin', files: ['studio.yaml'] }] },
  { name: 'probe-verify-begin-reserved-char-files', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'verifyBegin', files: ['api/.py', 'web/�.ts'] }, { op: 'servicesForFiles' }] },
  { name: 'probe-services-for-files', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'verifyBegin', files: ['api/a.py', 'shared/s.ts', 'README.md', 'api2/x.py'] }, { op: 'servicesForFiles' }, { op: 'verifyBegin', files: ['studio.yaml'] }, { op: 'servicesForFiles' }, { op: 'verifyBegin', files: ['web/w.ts'] }, { op: 'servicesForFiles' }] },
  { name: 'probe-services-for-files-no-managed', kind: 'probe', requests: [{ op: 'verifyBegin', files: ['a.txt', 'studio.yaml'] }, { op: 'servicesForFiles' }] },
  { name: 'probe-load-project-ok-replaces-declaration', kind: 'probe', managed: WEB_SERVICES, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_NONE }, requests: [{ op: 'verifyBegin', files: ['app/x.ts', 'api/a.py'] }, { op: 'servicesForFiles' }, { op: 'loadProject' }, { op: 'servicesForFiles' }, { op: 'verifyBegin', files: ['app/x.ts'] }, { op: 'servicesForFiles' }] },
  { name: 'probe-load-project-broken-spec', kind: 'probe', managed: WEB_SERVICES, before: { 'compose.yaml': COMPOSE, 'studio.yaml': YAML_BROKEN }, requests: [{ op: 'verifyBegin', files: ['api/a.py'] }, { op: 'loadProject' }, { op: 'servicesForFiles' }] },
  { name: 'probe-sync-system-packages-no-dockerfile', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'verifyBegin', files: ['api/a.py'] }, { op: 'syncSystemPackages', services: ['api', 'web'] }, { op: 'syncSystemPackages', services: [] }] },
  { name: 'probe-sync-ok-uses-begin-files', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'verifyBegin', files: ['api/a.py'] }, { op: 'sync' }, { op: 'verifyBegin', files: ['web/b.ts'] }, { op: 'sync', files: ['무시'] }] },
  { name: 'probe-sync-fails', kind: 'probe', managed: WEB_SERVICES, sandbox: { syncError: { message: '반영 안 됨' } }, requests: [{ op: 'verifyBegin', files: ['api/a.py'] }, { op: 'sync' }] },
  { name: 'probe-sync-fails-platform', kind: 'probe', managed: WEB_SERVICES, sandbox: { syncError: { message: '도커 끊김', platform: true } }, requests: [{ op: 'verifyBegin', files: ['api/a.py'] }, { op: 'sync' }] },
  { name: 'probe-restart-ok-and-fails', kind: 'probe', managed: WEB_SERVICES, sandbox: { restart: { web: { message: '준비 안 됨' } } }, requests: [{ op: 'verifyBegin', files: ['api/a.py'] }, { op: 'restart', service: 'api' }, { op: 'restart', service: 'web' }] },
  { name: 'probe-restart-fails-platform', kind: 'probe', managed: WEB_SERVICES, sandbox: { restart: { api: { message: '도커 끊김', platform: true } } }, requests: [{ op: 'verifyBegin', files: ['api/a.py'] }, { op: 'restart', service: 'api' }] },
  { name: 'probe-stats-limit-formatting', kind: 'probe', managed: WEB_SERVICES, sandbox: { stats: [{ service: 'api', oomKilled: true, memoryLimitBytes: 536870912 }, { service: 'web', oomKilled: false }, { service: 'db', memoryLimitBytes: 0 }, { service: 'x', memoryLimitBytes: 1500 }, { service: 'y', memoryLimitBytes: 2147483648 }, { service: 'z', memoryLimitBytes: 1234567 }] }, requests: [{ op: 'verifyBegin', files: ['a'] }, { op: 'stats' }] },
  { name: 'probe-stats-fails', kind: 'probe', managed: WEB_SERVICES, sandbox: { statsError: '통계 실패' }, requests: [{ op: 'verifyBegin', files: ['a'] }, { op: 'stats' }] },
  { name: 'probe-logs-lines-and-tail', kind: 'probe', managed: WEB_SERVICES, sandbox: { logs: { api: Array.from({ length: 100 }, (_, n) => `줄 ${n}`), web: ['한 줄'] } }, requests: [{ op: 'verifyBegin', files: ['a'] }, { op: 'logs', service: 'api' }, { op: 'logs', service: 'web' }, { op: 'logs', service: 'none' }] },
  { name: 'probe-logs-fails-keeps-collected-lines', kind: 'probe', managed: WEB_SERVICES, sandbox: { logs: { api: ['a', 'b'] }, logsError: { api: '끊김' } }, requests: [{ op: 'verifyBegin', files: ['a'] }, { op: 'logs', service: 'api' }] },
  { name: 'probe-egress-denials-empty', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'verifyBegin', files: ['a'] }, { op: 'egressDenials', sinceMs: 1000 }] },
  { name: 'probe-sleep-short', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'verifyBegin', files: ['a'] }, { op: 'sleep', ms: 1 }] },
  { name: 'probe-find-secrets', kind: 'probe', managed: WEB_SERVICES, sandbox: { secrets: ['DB_URL', 'API_KEY'] }, requests: [{ op: 'verifyBegin', files: ['a'] }, { op: 'findSecrets', content: 'x=1' }, { op: 'findSecrets', content: '' }] },
  { name: 'probe-find-secrets-none', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'verifyBegin', files: ['a'] }, { op: 'findSecrets', content: 'x=1' }] },
  { name: 'probe-stray-processes-reports', kind: 'probe', managed: WEB_SERVICES, sandbox: { strays: [{ service: 'api', processes: [{ pid: 7, command: 'node a.js' }] }, { service: 'web', error: '읽지 못함' }] }, requests: [{ op: 'strayProcesses' }] },
  { name: 'probe-stray-processes-empty', kind: 'probe', managed: WEB_SERVICES, requests: [{ op: 'strayProcesses' }] },
  { name: 'probe-stray-processes-fails-returns-all-managed', kind: 'probe', managed: WEB_SERVICES, sandbox: { strayError: '상태를 읽지 못함' }, requests: [{ op: 'strayProcesses' }] },
  { name: 'probe-stray-processes-abort', kind: 'probe', abort: true, managed: WEB_SERVICES, requests: [{ op: 'strayProcesses' }] },


  // ── 동시 요청 확인(H6c-2c): 끝까지 도는 경로 ──
  { name: 'e2e-concurrency-pass', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { httpSeq: ONE_WINNER } },
  { name: 'e2e-concurrency-exactly-violated-all-succeed', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { http: { [BUY_URL]: { status: 201 } } } },
  { name: 'e2e-concurrency-all-conflict-zero-success', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { http: { [BUY_URL]: { status: 409 } } } },
  { name: 'e2e-concurrency-status-outside-allowed', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { httpSeq: [{ status: 201 }, { status: 500 }, { status: 500 }] } },
  { name: 'e2e-concurrency-redirect-status-not-success', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { http: { [BUY_URL]: { status: 302 } } } },
  { name: 'e2e-concurrency-partial-response-one-effect-error', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { httpSeq: [{ status: 201 }, { status: 409 }, { error: { message: '연결이 끊겼습니다' } }] } },
  { name: 'e2e-concurrency-all-effect-errors', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { http: { [BUY_URL]: { error: { message: '연결 거절' } } } } },
  { name: 'e2e-concurrency-effect-error-platform', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { http: { [BUY_URL]: { error: { message: '도커가 응답하지 않습니다', platform: true } } } } },
  { name: 'e2e-concurrency-endpoint-error', kind: 'e2e', ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { endpoint: { error: { message: 'api 컨테이너가 없습니다' } } } },
  { name: 'e2e-concurrency-endpoint-error-platform', kind: 'e2e', ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { endpoint: { error: { message: '도커가 응답하지 않습니다', platform: true } } } },
  { name: 'e2e-concurrency-path-leaves-host', kind: 'e2e', ...TESTS_BASE, workflow: { concurrencyChecks: [{ ...CONC_BUY, path: '//evil.example/buy' }] } },
  { name: 'e2e-concurrency-path-other-port', kind: 'e2e', ...TESTS_BASE, workflow: { concurrencyChecks: [{ ...CONC_BUY, path: 'http://127.0.0.1:2/buy' }] } },
  { name: 'e2e-concurrency-path-other-scheme', kind: 'e2e', ...TESTS_BASE, workflow: { concurrencyChecks: [{ ...CONC_BUY, path: 'file:///etc/passwd' }] } },
  { name: 'e2e-concurrency-then-value-matches', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_THEN] }, sandbox: { httpSeq: ONE_WINNER, http: { 'GET http://127.0.0.1:1/stock': { status: 200, text: '{"stock":0}' } } } },
  { name: 'e2e-concurrency-then-value-mismatch', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_THEN] }, sandbox: { httpSeq: ONE_WINNER, http: { 'GET http://127.0.0.1:1/stock': { status: 200, text: '{"stock":5}' } } } },
  { name: 'e2e-concurrency-then-value-reserved-char', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_THEN] }, sandbox: { httpSeq: ONE_WINNER, http: { 'GET http://127.0.0.1:1/stock': { status: 200, text: '{"stock":"\uE001값"}' } } } },
  { name: 'e2e-concurrency-then-request-fails', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_THEN] }, sandbox: { httpSeq: ONE_WINNER, http: { 'GET http://127.0.0.1:1/stock': { error: { message: '읽기 실패' } } } } },
  { name: 'e2e-concurrency-then-path-leaves-host', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [{ ...CONC_BUY, expect: { ...CONC_BUY.expect, then: { path: '//evil.example/stock', jsonPath: 'stock', equals: 0 } } }] }, sandbox: { httpSeq: ONE_WINNER } },
  { name: 'e2e-concurrency-at-most-pass', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [{ ...CONC_BUY, expect: { successCount: { atMost: 1 } } }] }, sandbox: { httpSeq: ONE_WINNER } },
  { name: 'e2e-concurrency-get-drops-body', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [{ name: 'ping', service: 'api', method: 'GET', path: '/ping', concurrent: 2, body: '{"x":1}', expect: { allStatusIn: [200] } }] } },
  { name: 'e2e-concurrency-two-checks-one-fails', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [{ ...CONC_BUY, expect: { allStatusIn: [201] } }, { ...CONC_BUY, name: 'other', path: '/other', expect: { allStatusIn: [201] } }] }, sandbox: { http: { [BUY_URL]: { status: 201 }, 'POST http://127.0.0.1:1/other': { status: 409 } } } },
  { name: 'e2e-concurrency-with-tests-pass', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { tests: [T_UNIT], concurrencyChecks: [CONC_BUY] }, sandbox: { httpSeq: ONE_WINNER } },
  { name: 'e2e-concurrency-with-tests-test-fails', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { tests: [T_UNIT], concurrencyChecks: [CONC_BUY] }, sandbox: { httpSeq: ONE_WINNER, exec: { 'api npm test': { exitCode: 1, stderr: '시험 실패' } } } },
  { name: 'e2e-concurrency-with-pages', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { concurrencyChecks: [CONC_BUY], pageChecks: [PAGE] }, sandbox: { http: { [BUY_URL]: { status: 409 } } } },

  // ── 동시 요청 확인(H6c-2c): 훅에 직접 넣는 요청 ──
  { name: 'probe-declared-endpoint', kind: 'probe', managed: WEB_SERVICES, workflow: { concurrencyChecks: [CONC_BUY] }, requests: [{ op: 'declaredEndpoint', service: 'api' }] },
  { name: 'probe-declared-endpoint-error', kind: 'probe', managed: WEB_SERVICES, workflow: { concurrencyChecks: [CONC_BUY] }, sandbox: { endpoint: { error: { message: '서비스가 없습니다', platform: true } } }, requests: [{ op: 'declaredEndpoint', service: 'api' }] },
  {
    name: 'probe-declared-resolve-url',
    kind: 'probe',
    managed: WEB_SERVICES,
    workflow: { concurrencyChecks: [CONC_BUY] },
    requests: [
      { op: 'declaredEndpoint', service: 'api' },
      ...['/buy', 'buy', '../x?y=1#z', '', '//evil.example/x', 'http://evil.example/x', 'http://127.0.0.1:2/x', 'http://127.0.0.1/x', 'https://127.0.0.1:1/x', 'http://127.0.0.1:1/ok', 'http://127.0.0.1:1/@x', 'javascript:alert(1)', 'data:text/plain,x', 'file:///etc/passwd', '\\\\evil.example\\x', 'http://localhost:1/x', 'http://127.0.0.1:1@evil.example/x', '/한글 경로?q=가나', '/\uE001'].map((path) => ({ op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path })),
    ],
  },
  { name: 'probe-declared-resolve-url-invalid-path', kind: 'probe', managed: WEB_SERVICES, workflow: { concurrencyChecks: [CONC_BUY] }, requests: [{ op: 'declaredEndpoint', service: 'api' }, { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: 'http://' }] },
  {
    name: 'probe-declared-request',
    kind: 'probe',
    managed: WEB_SERVICES,
    workflow: { concurrencyChecks: [CONC_BUY] },
    sandbox: { http: { [BUY_URL]: { status: 201, text: '{"ok":1,"메모":"\uE001"}' }, 'GET http://127.0.0.1:1/buy': { status: 404, text: '없음' }, 'PUT http://127.0.0.1:1/buy': { error: { message: '연결 거절', platform: true } } } },
    requests: [
      { op: 'declaredEndpoint', service: 'api' },
      { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '/buy' },
      { op: 'declaredRequest', href: 'http://127.0.0.1:1/buy', method: 'POST', headers: { 'x-test': '1' }, body: '{"id":1}' },
      { op: 'declaredRequest', href: 'http://127.0.0.1:1/buy', method: 'GET', headers: { accept: 'application/json' }, body: '{}' },
      { op: 'declaredRequest', href: 'http://127.0.0.1:1/buy', method: 'PUT' },
    ],
  },
  // ── Node와 일부러 다름(H6c-2c): 발급·승인하지 않은 주소는 TS는 그대로 따르고 이 엔진은 fatal ──
  { name: 'probe-declared-resolve-url-unissued-base-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { concurrencyChecks: [CONC_BUY] }, requests: [{ op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '/x' }] },
  { name: 'probe-declared-request-unapproved-href-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { concurrencyChecks: [CONC_BUY] }, requests: [{ op: 'declaredRequest', href: 'http://127.0.0.1:1/buy', method: 'POST' }] },
  { name: 'probe-declared-endpoint-undeclared-service-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { concurrencyChecks: [CONC_BUY] }, requests: [{ op: 'declaredEndpoint', service: 'web' }] },

  // ── Node와 일부러 다름: 선언한 검사가 있으면 TS는 계획을 답하고 이 엔진은 fatal ──
  // 요구사항 문서가 스키마를 통과하지 못해 TS는 JSON 블록·빈 목록으로 되돌아가지만 이 엔진은 id를 확인하지 못해 닫는다
  { name: 'probe-requirement-records-invalid-draft-rust-fatal', kind: 'probe', rustFatal: true, before: { 'docs/requirements.md': REQ_PLAIN }, after: { 'docs/requirements.md': LONG_TITLE }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-requirement-records-broken-json-block-rust-fatal', kind: 'probe', rustFatal: true, before: { 'docs/requirements.md': REQ_PLAIN }, after: { 'docs/requirements.md': `${REQ_PLAIN}\n<!-- b-studio-requirements\n{깨짐\n-->\n` }, requests: [{ op: 'requirementRecords' }] },
  { name: 'probe-declared-begin-tests-and-pages', kind: 'probe', workflow: { tests: [{ name: 'unit', service: 'api', command: ['npm', 'test'] }], pageChecks: [{ service: 'web', path: '/', mode: 'http' }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-tests-and-concurrency', kind: 'probe', workflow: { tests: [{ name: 'unit', service: 'api', command: ['npm', 'test'] }], concurrencyChecks: [{ name: 'c', service: 'api', method: 'GET', path: '/x', requests: 2, expectStatus: 200 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-tests-and-loads-rust-fatal', kind: 'probe', rustFatal: true, workflow: { tests: [{ name: 'unit', service: 'api', command: ['npm', 'test'] }], loadChecks: [{ name: 'l', service: 'api', path: '/x', requests: 5, concurrency: 1 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-tests-and-auto', kind: 'probe', workflow: { tests: [{ name: 'unit', service: 'api', command: ['npm', 'test'] }], autoPageChecks: { service: 'web', mode: 'http' } }, requests: [{ op: 'declaredBegin' }] },
  // 선언하지 않은 시험·서비스를 돌리라는 요청: TS는 그대로 돌리지만 이 엔진은 선언에서 읽은 것만 돌린다
  { name: 'probe-declared-exec-undeclared-command-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredExec', service: 'api', command: ['rm', '-rf', '/'] }] },
  { name: 'probe-declared-exec-undeclared-service-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredExec', service: 'web', command: ['npm', 'test'] }] },
  { name: 'probe-declared-clear-reports-undeclared-service-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredClearReports', service: 'web' }] },
  { name: 'probe-declared-restart-undeclared-service-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredRestart', service: 'web' }] },
  { name: 'probe-declared-begin-concurrency-and-pages', kind: 'probe', workflow: { concurrencyChecks: [CONC_BUY], pageChecks: [{ service: 'web', path: '/', mode: 'http' }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-pages', kind: 'probe', workflow: { pageChecks: [{ service: 'web', path: '/', mode: 'http' }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-concurrency', kind: 'probe', workflow: { concurrencyChecks: [{ name: 'c', service: 'api', method: 'GET', path: '/x', requests: 2, expectStatus: 200 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-loads-rust-fatal', kind: 'probe', rustFatal: true, workflow: { loadChecks: [{ name: 'l', service: 'api', path: '/x', requests: 5, concurrency: 1 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-auto', kind: 'probe', workflow: { autoPageChecks: { service: 'web', mode: 'http' } }, requests: [{ op: 'declaredBegin' }] },

  // ── 변경 전 기준 라벨(H6c-2b, ADR-315): 선언한 시험이 실패했을 때 `declaredBaseline`을 묻는다 ──
  { name: 'e2e-baseline-before', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } },
  { name: 'e2e-baseline-now', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 0 } } },
  { name: 'e2e-baseline-no-mark', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { ready: false, exitCode: 71, stdout: 'cp 실패' } } },
  { name: 'e2e-baseline-no-mark-exit-zero', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { ready: false, exitCode: 0 } } },
  { name: 'e2e-baseline-mark-not-first', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { rawStdout: `먼저 나온 글\n${BASELINE_READY_MARK}\n`, exitCode: 1 } } },
  { name: 'e2e-baseline-mark-without-newline', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { rawStdout: BASELINE_READY_MARK, exitCode: 1 } } },
  { name: 'e2e-baseline-exit-126', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 126 } } },
  { name: 'e2e-baseline-exit-127', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 127 } } },
  { name: 'e2e-baseline-exit-143', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 143 } } },
  { name: 'e2e-baseline-exit-none', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: null } } },
  { name: 'e2e-baseline-timeout', kind: 'e2e', ...TESTS_BASE, shortTimeoutMs: 100, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { hang: true } } },
  { name: 'e2e-baseline-exec-error', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { error: { message: '컨테이너가 없습니다' } } } },
  { name: 'e2e-baseline-exec-error-platform', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { error: { message: '도커가 응답하지 않습니다', platform: true } } } },
  { name: 'e2e-baseline-no-source', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, sandbox: { ...FAILING_UNIT } },
  ...['no-baseline', 'too-large', 'untracked-changes', 'unsupported-file', 'setup-failed'].map((reason): Scenario => ({ name: `e2e-baseline-material-unknown-${reason}`, kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: { snapshot: { kind: 'unknown', reason } }, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } })),
  { name: 'e2e-baseline-material-throws', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: { snapshot: { throws: 'git 실패' } }, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } },
  { name: 'e2e-baseline-store-file-limit-exact', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: { store: { files: storeFiles(MAX_BASELINE_FILES, 0) } }, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } },
  { name: 'e2e-baseline-store-file-limit-over', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: { store: { files: storeFiles(MAX_BASELINE_FILES + 1, 0) } }, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } },
  { name: 'e2e-baseline-store-bytes-limit-exact', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: { store: { files: [{ path: 'api/a.py', bytes: MAX_BASELINE_BYTES }, { path: 'api/gone.py', bytes: null }] } }, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } },
  { name: 'e2e-baseline-store-bytes-limit-over', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: { store: { files: [{ path: 'api/a.py', bytes: MAX_BASELINE_BYTES + 1 }] } }, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } },
  { name: 'e2e-baseline-store-bytes-limit-sum-over', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: { store: { files: [{ path: 'api/a.py', bytes: MAX_BASELINE_BYTES / 2 }, { path: 'api/b.py', bytes: MAX_BASELINE_BYTES / 2 + 1 }] } }, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } },
  { name: 'e2e-baseline-retries-cache-before', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [{ ...T_UNIT, maxAttempts: 3 }] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 1 } } },
  { name: 'e2e-baseline-retries-unknown-asks-again', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [{ ...T_UNIT, maxAttempts: 3 }] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { ready: false, exitCode: 71 } } },
  { name: 'e2e-baseline-exhausted-label-does-not-change-verdict', kind: 'e2e', ...TESTS_BASE, maxAttempts: 1, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { ...FAILING_UNIT, baselineExec: { exitCode: 0 } } },
  { name: 'e2e-baseline-oom-revived-skips-baseline', kind: 'e2e', ...TESTS_BASE, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { exec: { 'api npm test': { exitCode: 137, stderr: 'Killed' } }, stats: [{ service: 'api', oomKilled: true, memoryLimitBytes: 536870912 }], baselineExec: { exitCode: 1 } } },
  { name: 'probe-declared-baseline-labels', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT, T_WEB] }, baseline: OK_BASELINE, sandbox: { baselineExec: { exitCode: 1 } }, requests: [{ op: 'declaredBaseline', service: 'api', command: ['npm', 'test'] }, { op: 'declaredBaseline', service: 'api', command: ['npm', 'test'] }, { op: 'declaredBaseline', service: 'web', command: ['pnpm', 'e2e'] }] },
  { name: 'probe-declared-baseline-unknown-not-cached', kind: 'probe', managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { baselineExec: { ready: false } }, requests: [{ op: 'declaredBaseline', service: 'api', command: ['npm', 'test'] }, { op: 'declaredBaseline', service: 'api', command: ['npm', 'test'] }] },
  { name: 'probe-declared-baseline-abort', kind: 'probe', abort: true, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { baselineExec: { exitCode: 1 } }, requests: [{ op: 'declaredBaseline', service: 'api', command: ['npm', 'test'] }] },
  { name: 'probe-declared-baseline-timeout', kind: 'probe', shortTimeoutMs: 100, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { baselineExec: { hang: true } }, requests: [{ op: 'declaredBaseline', service: 'api', command: ['npm', 'test'] }] },
  { name: 'probe-declared-baseline-undeclared-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, baseline: OK_BASELINE, sandbox: { baselineExec: { exitCode: 1 } }, requests: [{ op: 'declaredBaseline', service: 'api', command: ['rm', '-rf', '/'] }] },

  // ── 화면 확인(H6c-3a, ADR-317): 선언한 pageChecks의 콜백(`declaredPageFetch`·`declaredServiceUrl`·`declaredBrowserRun`·`declaredWarn`)과 부산물 ──
  { name: 'e2e-page-http-pass', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE] } },
  { name: 'e2e-page-http-status-mismatch', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE] }, sandbox: { http: { [ROOT_URL]: { status: 404, text: '없음' } } } },
  { name: 'e2e-page-http-redirect-not-followed', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE] }, sandbox: { http: { [ROOT_URL]: { status: 302, text: '' } } } },
  { name: 'e2e-page-http-fetch-error', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE] }, sandbox: { http: { [ROOT_URL]: { error: { message: '연결 거절' } } } } },
  { name: 'e2e-page-http-fetch-error-platform', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE] }, sandbox: { http: { [ROOT_URL]: { error: { message: '도커가 응답하지 않습니다', platform: true } } } } },
  { name: 'e2e-page-http-expect-text-pass', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, expectText: ['환영'] }] }, sandbox: { http: { [ROOT_URL]: { status: 200, text: '<p>환영합니다</p>' } } } },
  { name: 'e2e-page-http-expect-text-missing', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, expectText: ['환영'] }] }, sandbox: { http: { [ROOT_URL]: { status: 200, text: '<p>안녕</p>' } } } },
  { name: 'e2e-page-http-body-reserved-char', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, expectText: ['값'] }] }, sandbox: { http: { [ROOT_URL]: { status: 200, text: '<p>값</p>' } } } },
  { name: 'e2e-page-path-leaves-host', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, path: '//evil.example/' }] } },
  { name: 'e2e-page-path-other-port', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, path: 'http://127.0.0.1:2/' }] } },
  { name: 'e2e-page-path-other-scheme', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, path: 'file:///etc/passwd' }] } },
  { name: 'e2e-page-endpoint-error', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE] }, sandbox: { endpoint: { error: { message: 'web 컨테이너가 없습니다' } } } },
  { name: 'e2e-page-endpoint-error-platform', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE] }, sandbox: { endpoint: { error: { message: '도커가 응답하지 않습니다', platform: true } } } },
  { name: 'e2e-page-two-pages-one-fails', kind: 'e2e', unordered: true, ...WEB_BASE, workflow: { pageChecks: [PAGE, { ...PAGE, path: '/cart' }] }, sandbox: { http: { 'GET http://127.0.0.1:1/cart': { status: 500, text: '오류' } } } },
  { name: 'e2e-page-with-tests-and-concurrency', kind: 'e2e', unordered: true, managed: [['api', { path: 'api', template: 'fastapi' }], ['web', { path: 'web', template: 'nextjs' }]], before: { 'api/a.py': 'print(1)\n' }, tracked: ['api/a.py'], workflow: { tests: [T_UNIT], concurrencyChecks: [{ ...CONC_BUY, expect: { allStatusIn: [201] } }], pageChecks: [PAGE] }, sandbox: { http: { [BUY_URL]: { status: 201 } } } },
  { name: 'e2e-page-browser-status-fails-blocked-recorded', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { browser: { 'http://127.0.0.1:1/': { blocked: ['http://evil.example/x'], result: { status: 500 } } } } },
  { name: 'e2e-page-api-value-pass', kind: 'e2e', unordered: true, ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, expectFromApi: { service: 'web', path: '/api/n', jsonPath: 'name' } }] }, sandbox: { http: { 'GET http://127.0.0.1:1/api/n': { status: 200, text: '{"name":"홍길동"}' }, [ROOT_URL]: { status: 200, text: '<p>홍길동</p>' } } } },
  { name: 'e2e-page-api-value-missing-on-page', kind: 'e2e', unordered: true, ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, expectFromApi: { service: 'web', path: '/api/n', jsonPath: 'name' } }] }, sandbox: { http: { 'GET http://127.0.0.1:1/api/n': { status: 200, text: '{"name":"홍길동"}' }, [ROOT_URL]: { status: 200, text: '<p>없음</p>' } } } },
  { name: 'e2e-page-api-path-leaves-host', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, expectFromApi: { service: 'web', path: '//evil.example/n', jsonPath: 'name' } }] } },
  { name: 'e2e-page-api-fetch-error', kind: 'e2e', unordered: true, ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE, expectFromApi: { service: 'web', path: '/api/n', jsonPath: 'name' } }] }, sandbox: { http: { 'GET http://127.0.0.1:1/api/n': { error: { message: '읽기 실패' } } } } },
  // 브라우저 모드
  { name: 'e2e-page-browser-pass-no-saver', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] } },
  { name: 'e2e-page-browser-pass-with-saver', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { save: 'ok', browser: { 'http://127.0.0.1:1/': { steps: [STEP_OK, { label: 'click', ok: true, detail: '눌렀다', shot: 'png1' }, { label: 'no-shot', ok: true }] } } } },
  { name: 'e2e-page-browser-save-fails-result-unchanged', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { save: 'fail' } },
  { name: 'e2e-page-browser-save-empty-id-dropped', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { save: 'empty' } },
  { name: 'e2e-page-browser-step-failed-no-saver', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, steps: [{ click: 'button' }] }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { stepFailed: { message: '1번째 단계 실패 (click button): 없음', steps: [STEP_OK, { label: 'click button', ok: false, detail: '없음', shot: 'png2' }] } } } } },
  { name: 'e2e-page-browser-step-failed-with-saver', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, steps: [{ click: 'button' }] }] }, sandbox: { save: 'ok', browser: { 'http://127.0.0.1:1/': { stepFailed: { message: '1번째 단계 실패 (click button): 없음', steps: [STEP_OK, { label: 'click button', ok: false, detail: '없음', shot: 'png2' }] } } } } },
  { name: 'e2e-page-browser-runner-error', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { browser: { 'http://127.0.0.1:1/': { error: { message: '러너가 터졌습니다' } } } } },
  { name: 'e2e-page-browser-runner-error-platform', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { browser: { 'http://127.0.0.1:1/': { error: { message: '도커 문제', platform: true } } } } },
  { name: 'e2e-page-browser-unavailable-no-fallback', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { browser: { 'http://127.0.0.1:1/': { unavailable: '헤드리스 브라우저를 실행할 수 없습니다: 없음' } } } },
  { name: 'e2e-page-browser-unavailable-fallback-probe', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, fallbackProbe: { service: 'web', path: '/health' } }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { unavailable: '헤드리스 브라우저를 실행할 수 없습니다: 없음' } }, http: { 'GET http://127.0.0.1:1/health': { status: 200, text: 'ok' } } } },
  { name: 'e2e-page-browser-unavailable-fallback-with-viewport-texts', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, expectInViewport: ['시작'], fallbackProbe: { service: 'web', path: '/health' } }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { unavailable: '헤드리스 브라우저를 실행할 수 없습니다: 없음' } } } },
  { name: 'e2e-page-browser-unavailable-fallback-fetch-error', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, fallbackProbe: { service: 'web', path: '/health' } }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { unavailable: '헤드리스 브라우저를 실행할 수 없습니다: 없음' } }, http: { 'GET http://127.0.0.1:1/health': { error: { message: '연결 거절' } } } } },
  { name: 'e2e-page-browser-unavailable-fallback-path-leaves-host', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, fallbackProbe: { service: 'web', path: '//evil.example/health' } }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { unavailable: '헤드리스 브라우저를 실행할 수 없습니다: 없음' } } } },
  { name: 'e2e-page-browser-page-errors-fail', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { browser: { 'http://127.0.0.1:1/': { result: { pageErrors: ['TypeError: x is undefined'] } } } } },
  { name: 'e2e-page-browser-blocked-requests-recorded', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [PAGE_B] }, sandbox: { browser: { 'http://127.0.0.1:1/': { blocked: ['http://evil.example/x', 'http://169.254.169.254/'] } } } },
  { name: 'e2e-page-browser-load-budget-pass', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, maxLoadMs: 500 }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { loadMs: 120 } } } },
  { name: 'e2e-page-browser-load-budget-exceeded', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, maxLoadMs: 100 }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { loadMs: 900 } } } },
  { name: 'e2e-page-browser-load-budget-not-measured', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, maxLoadMs: 100 }] } },
  { name: 'e2e-page-browser-viewport-and-texts', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, viewport: { width: 375, height: 667 }, expectInViewport: ['환영합니다'] }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { result: { viewportTexts: { width: 375, height: 667, findings: [{ text: '환영합니다', visible: true }] } } } } } },
  { name: 'e2e-page-browser-viewport-text-missing-from-result', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, viewport: { width: 375, height: 667 }, expectInViewport: ['환영합니다'] }] } },
  { name: 'e2e-page-browser-two-pages-names-differ', kind: 'e2e', unordered: true, ...WEB_BASE, workflow: { pageChecks: [PAGE_B, { ...PAGE_B, path: '/cart' }] }, sandbox: { save: 'ok', browser: { 'http://127.0.0.1:1/cart': { blocked: ['http://evil.example/y'], result: { status: 500 } } } } },
  { name: 'e2e-page-browser-text-reserved-char', kind: 'e2e', ...WEB_BASE, workflow: { pageChecks: [{ ...PAGE_B, expectText: ['값'] }] }, sandbox: { browser: { 'http://127.0.0.1:1/': { result: { text: '값' } } } } },
  { name: 'e2e-page-browser-allowed-origins-all-services', kind: 'e2e', ...WEB_BASE, managed: [['api', { path: 'api', template: 'fastapi' }], ['web', { path: 'web', template: 'nextjs' }]], workflow: { pageChecks: [PAGE_B] } },
  // ── 콜백 probe ──
  { name: 'probe-declared-begin-pages-with-steps-and-viewport', kind: 'probe', workflow: { pageChecks: [{ ...PAGE_B, viewport: { width: 375, height: 667 }, steps: [{ click: 'a' }, { fill: ['#q', 'x'] }] }, PAGE] }, requests: [{ op: 'declaredBegin' }] },
  {
    name: 'probe-declared-service-url',
    kind: 'probe',
    managed: WEB_SERVICES,
    workflow: { pageChecks: [{ ...PAGE_B, fallbackProbe: { service: 'api', path: '/health' } }] },
    requests: [
      { op: 'declaredEndpoint', service: 'api' },
      ...['/health', 'health', '../x?y=1#z', '', '//evil.example/x', 'http://127.0.0.1:2/x', 'https://127.0.0.1:1/x', 'file:///etc/passwd', 'data:text/plain,x', 'javascript:alert(1)', 'http://127.0.0.1:1@evil.example/x', '/한글 경로?q=가나', '/', '\\\\evil.example\\x', 'http://'].map((p) => ({ op: 'declaredServiceUrl', base: 'http://127.0.0.1:1', path: p })),
    ],
  },
  { name: 'probe-declared-endpoint-fallback-probe-service', kind: 'probe', managed: WEB_SERVICES, workflow: { pageChecks: [{ ...PAGE_B, fallbackProbe: { service: 'api', path: '/health' } }] }, requests: [{ op: 'declaredEndpoint', service: 'api' }, { op: 'declaredEndpoint', service: 'web' }] },
  { name: 'probe-declared-endpoint-api-expect-service', kind: 'probe', managed: WEB_SERVICES, workflow: { pageChecks: [{ ...PAGE, expectFromApi: { service: 'api', path: '/n', jsonPath: 'x' } }] }, requests: [{ op: 'declaredEndpoint', service: 'api' }] },
  {
    name: 'probe-declared-page-fetch',
    kind: 'probe',
    managed: WEB_SERVICES,
    workflow: { pageChecks: [PAGE] },
    sandbox: { http: { 'GET http://127.0.0.1:1/ok': { status: 200, text: '<p></p>' }, 'GET http://127.0.0.1:1/missing': { status: 404, text: '없음' }, 'GET http://127.0.0.1:1/redir': { status: 301, text: '' }, 'GET http://127.0.0.1:1/boom': { error: { message: '연결 거절', platform: true } } } },
    requests: [
      { op: 'declaredEndpoint', service: 'web' },
      ...['/ok', '/missing', '/redir', '/boom'].flatMap((p) => [{ op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: p }, { op: 'declaredPageFetch', href: `http://127.0.0.1:1${p}` }]),
      { op: 'declaredServiceUrl', base: 'http://127.0.0.1:1', path: '/viaurl' },
      { op: 'declaredPageFetch', href: 'http://127.0.0.1:1/viaurl' },
    ],
  },
  { name: 'probe-declared-page-fetch-unapproved-href-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE] }, requests: [{ op: 'declaredPageFetch', href: 'http://127.0.0.1:1/ok' }] },
  { name: 'probe-declared-page-fetch-other-origin-after-approval-rust-fatal', kind: 'probe', rustFatalFrom: 1, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE] }, requests: [{ op: 'declaredEndpoint', service: 'web' }, { op: 'declaredPageFetch', href: 'http://evil.example/' }] },
  { name: 'probe-declared-page-fetch-leaving-path-not-approved-rust-fatal', kind: 'probe', rustFatalFrom: 2, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE] }, requests: [{ op: 'declaredEndpoint', service: 'web' }, { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '//evil.example/x' }, { op: 'declaredPageFetch', href: 'http://evil.example/x' }] },
  { name: 'probe-declared-service-url-unissued-base-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE_B] }, requests: [{ op: 'declaredServiceUrl', base: 'http://127.0.0.1:1', path: '/x' }] },
  { name: 'probe-declared-endpoint-service-of-no-check-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE] }, requests: [{ op: 'declaredEndpoint', service: 'api' }] },
  {
    name: 'probe-declared-browser-run',
    kind: 'probe',
    managed: WEB_SERVICES,
    workflow: { pageChecks: [{ ...PAGE_B, viewport: { width: 375, height: 667 }, expectInViewport: ['시작'], maxLoadMs: 300, steps: [{ click: 'a' }] }, { ...PAGE_B, path: '/cart' }] },
    sandbox: { save: 'ok', browser: { 'http://127.0.0.1:1/cart': { stepFailed: { message: '단계 실패', steps: [STEP_OK] } } } },
    requests: [
      { op: 'declaredBegin' },
      { op: 'declaredEndpoint', service: 'web' },
      { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '/' },
      { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '/cart' },
      { op: 'declaredBrowserRun', auto: false, index: 0, name: '첫 화면', href: 'http://127.0.0.1:1/' },
      { op: 'declaredBrowserRun', auto: false, index: 1, name: '장바구니', href: 'http://127.0.0.1:1/cart' },
      { op: 'declaredPageData', names: ['첫 화면', '장바구니', '없는 이름'] },
    ],
  },
  { name: 'probe-declared-browser-run-unavailable', kind: 'probe', managed: WEB_SERVICES, workflow: { pageChecks: [PAGE_B] }, sandbox: { browser: { 'http://127.0.0.1:1/': { unavailable: '헤드리스 브라우저를 실행할 수 없습니다: 없음' } } }, requests: [{ op: 'declaredBegin' }, { op: 'declaredEndpoint', service: 'web' }, { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '/' }, { op: 'declaredBrowserRun', auto: false, index: 0, name: 'p', href: 'http://127.0.0.1:1/' }] },
  { name: 'probe-declared-browser-run-unapproved-href-rust-fatal', kind: 'probe', rustFatalFrom: 1, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE_B] }, requests: [{ op: 'declaredBegin' }, { op: 'declaredBrowserRun', auto: false, index: 0, name: 'p', href: 'http://127.0.0.1:1/' }] },
  { name: 'probe-declared-browser-run-other-origin-rust-fatal', kind: 'probe', rustFatalFrom: 2, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE_B] }, requests: [{ op: 'declaredBegin' }, { op: 'declaredEndpoint', service: 'web' }, { op: 'declaredBrowserRun', auto: false, index: 0, name: 'p', href: 'http://evil.example/' }] },
  { name: 'probe-declared-browser-run-auto-before-ready-rust-fatal', kind: 'probe', rustFatalFrom: 3, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE_B] }, requests: [{ op: 'declaredBegin' }, { op: 'declaredEndpoint', service: 'web' }, { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '/' }, { op: 'declaredBrowserRun', auto: true, index: 0, name: 'p', href: 'http://127.0.0.1:1/' }] },
  { name: 'probe-declared-browser-run-index-out-of-range-rust-fatal', kind: 'probe', rustFatalFrom: 3, managed: WEB_SERVICES, workflow: { pageChecks: [PAGE_B] }, requests: [{ op: 'declaredBegin' }, { op: 'declaredEndpoint', service: 'web' }, { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '/' }, { op: 'declaredBrowserRun', auto: false, index: 5, name: 'p', href: 'http://127.0.0.1:1/' }] },
  { name: 'probe-declared-warn-and-page-data', kind: 'probe', workflow: { pageChecks: [PAGE] }, requests: [{ op: 'declaredWarn', name: 'a', message: '[참고] 첫째' }, { op: 'declaredWarn', name: 'a', message: '[참고] 둘째 ' }, { op: 'declaredWarn', name: 'b', message: '[참고] 다른 이름' }, { op: 'declaredPageData', names: ['a', 'b', 'c'] }] },
  { name: 'probe-declared-begin-clears-maps', kind: 'probe', workflow: { pageChecks: [PAGE] }, requests: [{ op: 'declaredWarn', name: 'a', message: '앞' }, { op: 'declaredBegin' }, { op: 'declaredPageData', names: ['a'] }] },

  // ── 부하 확인(H6c-3c, ADR-319): 선언한 loadChecks의 콜백(`declaredLoadSupported`·`declaredRunLoad`) ──
  { name: 'e2e-load-pass', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95] } },
  { name: 'e2e-load-p95-exceeded', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { p95: 450 } } },
  { name: 'e2e-load-unanswered-requests-fail', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { statuses: { '200': 18 }, errors: { TIMEOUT: 2 } } } },
  { name: 'e2e-load-server-errors-fail', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { statuses: { '200': 15, '500': 5 } } } },
  { name: 'e2e-load-all-status-in-pass', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [{ ...LOAD_P95, expect: { p95Ms: 200, allStatusIn: [200, 409] } }] }, sandbox: { load: { statuses: { '200': 10, '409': 10 } } } },
  { name: 'e2e-load-status-outside-allowed', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [{ ...LOAD_P95, expect: { p95Ms: 200, allStatusIn: [200] } }] }, sandbox: { load: { statuses: { '200': 10, '409': 10 } } } },
  { name: 'e2e-load-success-count-latency-of', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [{ ...LOAD_P95, expect: { p95Ms: 200, latencyOf: [409], successCount: { exactly: 1 }, allStatusIn: [201, 409] } }] }, sandbox: { load: { statuses: { '201': 1, '409': 19 }, latencyCount: 19 } } },
  { name: 'e2e-load-success-count-at-most-exceeded', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [{ ...LOAD_P95, expect: { p95Ms: 200, successCount: { atMost: 1 } } }] }, sandbox: { load: { statuses: { '200': 20 } } } },
  { name: 'e2e-load-no-latency-samples', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [{ ...LOAD_P95, expect: { p95Ms: 200, latencyOf: [409] } }] }, sandbox: { load: { latencyCount: 0 } } },
  { name: 'e2e-load-runner-lag-noted', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { p95: 450, loopP99: 40 } } },
  { name: 'e2e-load-every-limit', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [{ ...LOAD_P95, expect: { p50Ms: 5, p95Ms: 200, p99Ms: 150, maxMs: 300 } }] } },
  { name: 'e2e-load-unsupported-platform-failure', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { unsupported: true } } },
  { name: 'e2e-load-runner-error-platform', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { error: { message: '도커가 응답하지 않습니다', platform: true } } } },
  { name: 'e2e-load-runner-error', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { error: { message: "'api' 서비스가 실행 중이 아니어서 부하 확인을 돌릴 수 없습니다 (상태: exited)" } } } },
  { name: 'e2e-load-two-checks-second-fails', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [LOAD_P95, { ...LOAD_P95, name: 'orders-p99', expect: { p99Ms: 100 } }] } },
  { name: 'e2e-load-request-fields', kind: 'e2e', ...TESTS_BASE, workflow: { loadChecks: [{ name: 'full', service: 'api', method: 'PUT', path: '/a/{{seq}}?x=1', headers: { 'x-k': 'v', 'x-trace': '{{uuid}}' }, body: '{"id":"{{uuid}}"}', concurrent: 4, warmup: 3, expect: { p99Ms: 500, latencyOf: [200, 409] } }] } },
  { name: 'e2e-load-with-tests-and-concurrency', kind: 'e2e', unordered: true, ...TESTS_BASE, workflow: { tests: [T_UNIT], concurrencyChecks: [{ ...CONC_BUY, expect: { allStatusIn: [201] } }], loadChecks: [LOAD_P95] }, sandbox: { http: { [BUY_URL]: { status: 201 } } } },
  { name: 'probe-declared-begin-loads', kind: 'probe', workflow: { loadChecks: [LOAD_P95] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-begin-tests-and-loads', kind: 'probe', workflow: { tests: [T_UNIT], loadChecks: [LOAD_P95, { ...LOAD_P95, name: 'full', headers: { 'x-k': 'v' }, body: '{}', warmup: 2 }] }, requests: [{ op: 'declaredBegin' }] },
  { name: 'probe-declared-load-supported', kind: 'probe', workflow: { loadChecks: [LOAD_P95] }, requests: [{ op: 'declaredLoadSupported' }] },
  { name: 'probe-declared-load-unsupported', kind: 'probe', workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { unsupported: true } }, requests: [{ op: 'declaredLoadSupported' }] },
  { name: 'probe-declared-run-load', kind: 'probe', managed: WEB_SERVICES, workflow: { loadChecks: [LOAD_P95] }, requests: [{ op: 'declaredBegin' }, { op: 'declaredRunLoad', request: LOAD_REQUEST }] },
  { name: 'probe-declared-begin-loads-clears-maps', kind: 'probe', workflow: { loadChecks: [LOAD_P95] }, requests: [{ op: 'declaredWarn', name: 'a', message: '앞' }, { op: 'declaredBegin' }, { op: 'declaredPageData', names: ['a'] }] },
  { name: 'probe-declared-run-load-error', kind: 'probe', managed: WEB_SERVICES, workflow: { loadChecks: [LOAD_P95] }, sandbox: { load: { error: { message: '러너 SECRET', platform: true } } }, requests: [{ op: 'declaredRunLoad', request: LOAD_REQUEST }] },
  // 선언한 부하 확인에서 만들지 않은 요청: TS는 받은 요청을 그대로 러너에 넘기지만 이 엔진은 선언에서 만든 것과 같을 때만 넘긴다
  { name: 'probe-declared-run-load-other-service-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { loadChecks: [LOAD_P95] }, requests: [{ op: 'declaredRunLoad', request: { ...LOAD_REQUEST, service: 'web' } }] },
  { name: 'probe-declared-run-load-other-path-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { loadChecks: [LOAD_P95] }, requests: [{ op: 'declaredRunLoad', request: { ...LOAD_REQUEST, path: '/admin' } }] },
  { name: 'probe-declared-run-load-bigger-than-declared-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { loadChecks: [LOAD_P95] }, requests: [{ op: 'declaredRunLoad', request: { ...LOAD_REQUEST, concurrent: 1000, requests: 10000 } }] },
  { name: 'probe-declared-run-load-no-declaration-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredRunLoad', request: LOAD_REQUEST }] },
  { name: 'probe-declared-load-supported-no-declaration-rust-fatal', kind: 'probe', rustFatal: true, managed: WEB_SERVICES, workflow: { tests: [T_UNIT] }, requests: [{ op: 'declaredLoadSupported' }] },

  // ── 자동 화면 확인(H6c-3b, ADR-318) ──
  { name: 'e2e-auto-changed-page', kind: 'e2e', ...AUTO_BASE, before: { 'web/app/orders/page.tsx': AUTO_SRC }, tracked: ['web/app/orders/page.tsx'], workflow: { autoPageChecks: AUTO_CFG } },
  { name: 'e2e-auto-followed-import', kind: 'e2e', ...AUTO_BASE, before: { 'web/app/orders/page.tsx': AUTO_LIST_PAGE, 'web/components/List.tsx': 'export const List = 1;\n' }, tracked: ['web/components/List.tsx'], workflow: { autoPageChecks: AUTO_CFG } },
  { name: 'e2e-auto-follow-imports-off', kind: 'e2e', ...AUTO_BASE, before: { 'web/app/orders/page.tsx': AUTO_LIST_PAGE, 'web/components/List.tsx': 'export const List = 1;\n' }, tracked: ['web/components/List.tsx'], workflow: { autoPageChecks: { ...AUTO_CFG, followImports: false } } },
  { name: 'e2e-auto-dynamic-route-fallback', kind: 'e2e', ...AUTO_BASE, before: { [AUTO_PAGE_DYN]: AUTO_SRC }, tracked: [AUTO_PAGE_DYN], workflow: { autoPageChecks: AUTO_CFG } },
  { name: 'e2e-auto-sample-params-in-spec', kind: 'e2e', ...AUTO_BASE, before: { [AUTO_PAGE_DYN]: AUTO_SRC }, tracked: [AUTO_PAGE_DYN], workflow: { autoPageChecks: { ...AUTO_CFG, sampleParams: { id: '555' } } } },
  { name: 'e2e-auto-sample-id-from-api', kind: 'e2e', ...AUTO_WEB_API, before: { [AUTO_PAGE_DYN]: AUTO_SRC }, tracked: [AUTO_PAGE_DYN], workflow: { autoPageChecks: { ...AUTO_CFG, sampleIdFrom: { service: 'api', path: '/orders', jsonPath: '0.id' } } }, sandbox: { http: { 'GET http://127.0.0.1:1/orders': { status: 200, text: '[{"id":"42"}]' } } } },
  { name: 'e2e-auto-sample-id-from-api-unusable-value', kind: 'e2e', ...AUTO_WEB_API, before: { [AUTO_PAGE_DYN]: AUTO_SRC }, tracked: [AUTO_PAGE_DYN], workflow: { autoPageChecks: { ...AUTO_CFG, sampleIdFrom: { service: 'api', path: '/orders', jsonPath: '0.id' } } }, sandbox: { http: { 'GET http://127.0.0.1:1/orders': { status: 200, text: '[{"id":"../x"}]' } } } },
  { name: 'e2e-auto-in-run-sample-params-accepted', kind: 'e2e', unordered: true, ...AUTO_BASE, allow: true, before: { ...AUTO_YAML_FILES('{ service: web, mode: http, expectStatus: 200 }'), [AUTO_PAGE_DYN]: AUTO_SRC }, after: AUTO_YAML_FILES('{ service: web, mode: http, expectStatus: 200, sampleParams: { id: "555" } }'), tracked: ['studio.yaml', AUTO_PAGE_DYN], workflow: { autoPageChecks: AUTO_CFG } },
  { name: 'e2e-auto-in-run-sample-params-shadowed', kind: 'e2e', unordered: true, ...AUTO_BASE, allow: true, before: { ...AUTO_YAML_FILES('{ service: web, mode: http, expectStatus: 200 }'), [AUTO_PAGE_DYN]: AUTO_SRC, 'web/app/orders/new/page.tsx': AUTO_SRC }, after: AUTO_YAML_FILES('{ service: web, mode: http, expectStatus: 200, sampleParams: { id: new } }'), tracked: ['studio.yaml', AUTO_PAGE_DYN], workflow: { autoPageChecks: AUTO_CFG } },
  { name: 'e2e-auto-in-run-sample-params-rejected-segment', kind: 'e2e', unordered: true, ...AUTO_BASE, allow: true, before: { ...AUTO_YAML_FILES('{ service: web, mode: http, expectStatus: 200 }'), [AUTO_PAGE_DYN]: AUTO_SRC }, after: AUTO_YAML_FILES('{ service: web, mode: http, expectStatus: 200, sampleParams: { id: "a.b" } }'), tracked: ['studio.yaml', AUTO_PAGE_DYN], workflow: { autoPageChecks: AUTO_CFG } },
  { name: 'e2e-auto-declared-overlap-skipped', kind: 'e2e', ...AUTO_BASE, before: { 'web/app/orders/page.tsx': AUTO_SRC }, tracked: ['web/app/orders/page.tsx'], workflow: { pageChecks: [{ service: 'web', path: '/orders', mode: 'http', expectStatus: 200 }], autoPageChecks: AUTO_CFG } },
  { name: 'e2e-auto-page-fails', kind: 'e2e', ...AUTO_BASE, before: { 'web/app/orders/page.tsx': AUTO_SRC }, tracked: ['web/app/orders/page.tsx'], workflow: { autoPageChecks: AUTO_CFG }, sandbox: { http: { 'GET http://127.0.0.1:1/orders': { status: 500, text: 'boom' } } } },
  // 그래프가 일부만 만들어진 사례는 e2e로 두지 않는다: 건너뜀 check의 글에 걸린 시간(ms)이 들어가 실행마다 다르다. 응답은 probe가 견준다(`probe-auto-import-graph-unreadable-big-file`)
  { name: 'e2e-auto-no-changed-files', kind: 'e2e', ...AUTO_BASE, before: { 'web/app/orders/page.tsx': AUTO_SRC }, workflow: { autoPageChecks: AUTO_CFG } },

  { name: 'probe-auto-declared-begin-config', kind: 'probe', ...AUTO_WEB_API, workflow: { autoPageChecks: { service: 'web', mode: 'browser', expectStatus: 200, maxPages: 7, viewport: { width: 390, height: 844 }, sampleParams: { slug: 'a-b', '7': 'x', id: '555' }, sampleIdFrom: { service: 'api', path: '/o', jsonPath: '0.id' }, dynamicRouteProbe: false, followImports: false } }, requests: [AUTO_BEGIN] },
  { name: 'probe-auto-declared-begin-minimal-config', kind: 'probe', ...AUTO_BASE, workflow: { autoPageChecks: { service: 'web' } }, requests: [AUTO_BEGIN] },
  { name: 'probe-auto-changed-files', kind: 'probe', ...AUTO_BASE, tracked: ['web/b.ts', 'web/a.ts', 'studio.yaml'], workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoChangedFiles' }] },
  { name: 'probe-auto-latest-unchanged', kind: 'probe', ...AUTO_BASE, tracked: ['web/a.ts'], workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoLatest' }] },
  { name: 'probe-auto-latest-spec-missing', kind: 'probe', ...AUTO_BASE, tracked: ['studio.yaml'], workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoLatest' }] },
  { name: 'probe-auto-latest-loaded-with-values', kind: 'probe', ...AUTO_BASE, before: AUTO_YAML_FILES('{ service: web, mode: http, sampleParams: { id: "555", slug: a-b }, sampleIdFrom: { service: web, path: /o, jsonPath: "0.id" } }'), tracked: ['studio.yaml'], workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoLatest' }] },
  { name: 'probe-auto-latest-loaded-without-auto', kind: 'probe', ...AUTO_BASE, before: AUTO_YAML_FILES(null), tracked: ['studio.yaml'], workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoLatest' }] },
  { name: 'probe-auto-latest-loaded-without-values', kind: 'probe', ...AUTO_BASE, before: AUTO_YAML_FILES('{ service: web, mode: http }'), tracked: ['studio.yaml'], workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoLatest' }] },
  { name: 'probe-auto-latest-failed-broken-spec', kind: 'probe', ...AUTO_BASE, before: { 'studio.yaml': YAML_BROKEN, 'compose.yaml': COMPOSE_WEB }, tracked: ['studio.yaml'], workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoLatest' }] },
  { name: 'probe-auto-shadows-found-and-none', kind: 'probe', ...AUTO_BASE, before: { [AUTO_PAGE_DYN]: AUTO_SRC, 'web/app/orders/new/page.tsx': AUTO_SRC, 'web/public/orders/hello': 'x' }, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoShadows', servicePath: 'web', pageFile: AUTO_PAGE_DYN, values: [['id', 'new']], check: ['id'] }, { op: 'autoShadows', servicePath: 'web', pageFile: AUTO_PAGE_DYN, values: [['id', 'hello']], check: ['id'] }, { op: 'autoShadows', servicePath: 'web', pageFile: AUTO_PAGE_DYN, values: [['id', '555']], check: ['id'] }] },
  { name: 'probe-auto-shadows-route-group-and-pages-router', kind: 'probe', ...AUTO_BASE, before: { 'web/app/(shop)/orders/[id]/page.tsx': AUTO_SRC, 'web/app/(other)/orders/new/page.tsx': AUTO_SRC, 'web/pages/orders/old.tsx': AUTO_SRC }, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoShadows', servicePath: 'web', pageFile: 'web/app/(shop)/orders/[id]/page.tsx', values: [['id', 'new']], check: ['id'] }, { op: 'autoShadows', servicePath: 'web', pageFile: 'web/app/(shop)/orders/[id]/page.tsx', values: [['id', 'old']], check: ['id'] }] },
  { name: 'probe-auto-shadows-link-on-the-way-is-unknown', kind: 'probe', ...AUTO_BASE, before: { [AUTO_PAGE_DYN]: AUTO_SRC, 'outside/x.txt': 'x' }, links: { 'web/pages': '../outside' }, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoShadows', servicePath: 'web', pageFile: AUTO_PAGE_DYN, values: [['id', 'new']], check: ['id'] }] },
  { name: 'probe-auto-import-graph-basic-and-alias', kind: 'probe', ...AUTO_BASE, before: { 'web/tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}', 'web/app/page.tsx': "import { x } from '@/lib/x';\nimport { y } from './y';\nexport default x + y;\n", 'web/app/y.ts': 'export const y = 1;\n', 'web/src/lib/x.ts': 'export const x = 1;\n', 'web/styles.css': 'a{}\n', 'web/README.md': 'x\n' }, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoImportGraph', servicePath: 'web' }] },
  { name: 'probe-auto-import-graph-hidden-names-and-skipped-dirs', kind: 'probe', ...AUTO_BASE, before: { 'web/app/page.tsx': AUTO_SRC, 'web/.env.ts': "export const KEY = 'SECRET';\n", 'web/node_modules/pkg/index.ts': 'export const x = 1;\n', 'web/.next/server/page.ts': 'export const y = 1;\n', 'web/dist/out.ts': 'export const z = 1;\n', 'web/__tests__/a.ts': 'export const t = 1;\n', 'web/components/a.test.ts': 'export const t = 1;\n' }, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoImportGraph', servicePath: 'web' }] },
  { name: 'probe-auto-import-graph-unreadable-big-file', kind: 'probe', ...AUTO_BASE, before: { 'web/app/page.tsx': AUTO_SRC }, bigFiles: { 'web/big.ts': 300 * 1024, 'web/b2.ts': 262145 }, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoImportGraph', servicePath: 'web' }] },
  { name: 'probe-auto-import-graph-service-missing-dir', kind: 'probe', ...AUTO_BASE, before: { 'other/a.ts': 'export const a = 1;\n' }, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoImportGraph', servicePath: 'web' }] },
  { name: 'probe-auto-ready-and-browser-run-auto', kind: 'probe', ...WEB_BASE, workflow: { autoPageChecks: AUTO_CFG }, sandbox: { browser: { 'http://127.0.0.1:1/orders': { loadMs: 12 } } }, requests: [AUTO_BEGIN, { op: 'declaredAutoReady', pages: [{ service: 'web', path: '/orders', mode: 'browser', expectStatus: 200, allowConsoleErrors: false, noHorizontalScroll: false, viewport: null }] }, { op: 'declaredEndpoint', service: 'web' }, { op: 'declaredResolveUrl', base: 'http://127.0.0.1:1', path: '/orders' }, { op: 'declaredBrowserRun', auto: true, index: 0, name: 'web /orders (자동)', href: 'http://127.0.0.1:1/orders' }, { op: 'declaredPageData', names: ['web /orders (자동)'] }] },
  { name: 'probe-auto-ready-clears-page-data', kind: 'probe', ...WEB_BASE, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'declaredWarn', name: 'a', message: '앞' }, { op: 'declaredAutoReady', pages: [] }, { op: 'declaredPageData', names: ['a'] }] },
  { name: 'probe-auto-ops-before-begin-rust-fatal', kind: 'probe', rustFatal: true, ...AUTO_BASE, workflow: { autoPageChecks: AUTO_CFG }, requests: [{ op: 'autoChangedFiles' }] },
  { name: 'probe-auto-import-graph-undeclared-path-rust-fatal', kind: 'probe', rustFatalFrom: 1, ...AUTO_BASE, before: { 'other/a.ts': 'export const a = 1;\n' }, workflow: { autoPageChecks: AUTO_CFG }, requests: [AUTO_BEGIN, { op: 'autoImportGraph', servicePath: 'other' }] },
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

if (AUTO_PAGE_MAX !== 10) throw new Error(`AUTO_PAGE_MAX가 ${AUTO_PAGE_MAX}로 바뀌었습니다. crates/jangseung-io/src/gate_host/reads.rs의 AUTO_PAGE_MAX를 같이 고치세요`);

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

/** 대본대로 답하는 가짜 샌드박스. `ensureInfra`·`egressDenials`는 없다(이 엔진이 쓰지 않는 길) */
function fakeSandbox(script: SandboxScript, execLog: Json[], baselineLog: Json[], loadLog: Json[]): Record<string, unknown> {
  return {
    ...(script.load?.unsupported ? {} : { runLoad: fakeRunLoad(script.load ?? {}, loadLog) }),
    // 선언한 시험(H6c-2a). 부른 서비스·명령을 적어 둔다(Rust 효과도 같은 기록을 남겨 견준다)
    exec: async (service: string, command: string[], options: { signal?: AbortSignal; input?: string } = {}) => {
      // 표준 입력을 넣은 실행은 변경 전 기준(H6c-2b)뿐이다. 스크립트 원문은 같을 때만 `<SCRIPT>`로 줄여 적는다(원문 자체는 따로 견준다)
      if (options.input !== undefined) return baselineExec(script, baselineLog, service, command, options as { signal?: AbortSignal; input: string });
      execLog.push({ service, command });
      const entry = script.exec?.[`${service} ${command.join(' ')}`];
      if (entry?.error) throw new SandboxError(entry.error.message, undefined, { platform: entry.error.platform === true });
      return { exitCode: entry?.exitCode ?? 0, stdout: entry?.stdout ?? '', stderr: entry?.stderr ?? '' };
    },
    endpoint: async () => {
      if (script.endpoint?.error) throw new SandboxError(script.endpoint.error.message, undefined, { platform: script.endpoint.error.platform === true });
      return { url: script.endpoint?.url ?? 'http://127.0.0.1:1' };
    },
    redact: (text: string) => text,
    // 항상 둔다: 없으면 TS는 `unsupported`로 검사를 건너뛰고 이 엔진은 그렇게 답하지 않는다
    strayProcesses: async ({ signal }: { signal?: AbortSignal } = {}) => {
      // 진짜 샌드박스는 취소 신호를 지켜 끊긴다. 글은 Rust 호스트의 취소 응답과 같게 맞춘다
      if (signal?.aborted) throw new Error('취소돼 서비스 안의 프로세스를 확인하지 않았습니다');
      if (script.strayError !== undefined) throw new Error(script.strayError);
      return script.strays ?? [];
    },
    sync: async () => {
      if (script.syncError) throw new SandboxError(script.syncError.message, undefined, { platform: script.syncError.platform === true });
      return { elapsedMs: 3 };
    },
    restart: async (service: string) => {
      const failure = script.restart?.[service];
      if (failure) throw new SandboxError(failure.message, undefined, { platform: failure.platform === true });
    },
    stats: async () => {
      if (script.statsError !== undefined) throw new Error(script.statsError);
      return (script.stats ?? []).map((usage) => ({ service: usage.service, state: 'running', oomKilled: usage.oomKilled, memoryLimitBytes: usage.memoryLimitBytes }));
    },
    // 진짜 샌드박스는 `tail: 60`을 지켜 마지막 60줄만 준다
    async *logs(options: { services: string[]; tail?: number }) {
      const service = String(options.services[0]);
      for (const line of (script.logs?.[service] ?? []).slice(-(options.tail ?? 1000))) yield { text: line };
      const error = script.logsError?.[service];
      if (error !== undefined) throw new Error(error);
    },
    findSecrets: () => script.secrets ?? [],
  };
}

/** 대본대로 재는 부하 러너(H6c-3c). 부른 요청을 적어 두고(Rust 효과도 같은 기록을 남겨 견준다), 요청의 건수·연결 수에 맞는 값을 낸다 */
function fakeRunLoad(load: LoadScript, loadLog: Json[]): (request: LoadRequest) => Promise<LoadResult> {
  return async (request) => {
    loadLog.push(JSON.parse(JSON.stringify(request)) as Json);
    if (load.error) throw new SandboxError(load.error.message, undefined, { platform: load.error.platform === true });
    const statuses = load.statuses ?? { '200': request.requests };
    const errors = load.errors ?? {};
    const completed = Object.values(statuses).reduce((sum, amount) => sum + amount, 0);
    const count = load.latencyCount ?? completed;
    return {
      requests: request.requests,
      concurrent: request.concurrent,
      threads: 1,
      completed,
      elapsedMs: 100,
      statuses,
      errors,
      latency: count === 0 ? { count } : { count, p50: 10, p95: load.p95 ?? 150, p99: 160, max: 170 },
      connect: { count: request.concurrent, p50: 1, p95: 2, p99: 3, max: 4, errors: 0 },
      loopDelay: { p99: load.loopP99 ?? 1, max: 2 },
      warmup: { requests: request.warmup ?? 0, errors: 0 },
    };
  };
}

/** 입력이 길면 길이와 sha256만 적는다(Rust도 같은 규칙으로 적는다) */
const describeInput = (input: string): Json | string => (input.length <= 4000 ? input : { len: input.length, sha256: createHash('sha256').update(input).digest('hex') });

async function baselineExec(script: SandboxScript, baselineLog: Json[], service: string, command: string[], options: { signal?: AbortSignal; input: string }): Promise<{ exitCode: number | undefined; stdout: string; stderr: string }> {
  // 진짜 샌드박스는 이미 선 취소 신호를 보고 시작하지 않는다
  if (options.signal?.aborted) throw options.signal.reason;
  baselineLog.push({ service, command: command[2] === BASELINE_SCRIPT ? [command[0], command[1], '<SCRIPT>', ...command.slice(3)] : command, input: describeInput(options.input) });
  const entry = script.baselineExec ?? {};
  if (entry.hang) {
    // `AbortSignal.timeout`의 타이머는 이벤트 루프를 붙잡지 않는다: 기다리는 동안 따로 붙잡아 둔다
    const keepAlive = setInterval(() => undefined, 50);
    try {
      await new Promise<never>((_, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
      });
    } finally {
      clearInterval(keepAlive);
    }
  }
  if (entry.error) throw new SandboxError(entry.error.message, undefined, { platform: entry.error.platform === true });
  const stdout = entry.rawStdout ?? `${entry.ready === false ? '' : `${BASELINE_READY_MARK}\n`}${entry.stdout ?? ''}`;
  return { exitCode: entry.exitCode === null ? undefined : (entry.exitCode ?? 1), stdout, stderr: '' };
}

/** 기준 재료 명세 → TS 기준 출처 */
function baselineSource(spec: BaselineSpec | undefined): BaselineSource | undefined {
  if (!spec) return undefined;
  if ('store' in spec) {
    const files = spec.store.files;
    const store = {
      pendingChanges: async () => files.map((file) => ({ file: file.path })),
      pendingExcludedFiles: async () => [],
      blobAt: async (file: string) => {
        const found = files.find((candidate) => candidate.path === file)!;
        return found.bytes === null ? { kind: 'missing' as const } : { kind: 'file' as const, content: Buffer.from('x'.repeat(found.bytes)), executable: found.executable === true };
      },
    };
    return baselineFromCheckpoints(store as never, () => '0123456789abcdef0123456789abcdef01234567');
  }
  const snapshot = spec.snapshot;
  if ('throws' in snapshot) return { load: async () => Promise.reject(new Error(snapshot.throws)) };
  if (snapshot.kind === 'unknown') return { load: async () => ({ kind: 'unknown', reason: snapshot.reason as never }) };
  return { load: async () => ({ kind: 'ok', files: snapshot.files.map((file) => ({ path: file.path, content: file.content === null ? null : Buffer.from(file.content), executable: file.executable })) }) };
}

/** 대본대로 답하는 서비스 요청(H6c-2c). 실제 `requestService`가 GET에는 본문을 보내지 않는 것도 같게 적는다 */
function fakeRequestService(script: SandboxScript, httpLog: Json[]): (url: string, init: { method: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; text: string }> {
  let index = 0;
  return async (url, init) => {
    const entry = script.httpSeq?.[index] ?? script.http?.[`${init.method} ${url}`];
    index += 1;
    httpLog.push({ href: url, method: init.method, headers: init.headers ?? null, body: init.method === 'GET' ? null : (init.body ?? null) });
    if (entry?.error) throw new SandboxError(entry.error.message, undefined, { platform: entry.error.platform === true });
    return { status: entry?.status ?? 200, text: entry?.text ?? '{}' };
  };
}

/** 대본대로 답하는 브라우저 러너(H6c-3a). 부른 인자(신호 제외)를 적어 둔다 */
function fakeBrowser(script: SandboxScript, browserLog: Json[]): (url: string, options: BrowserPageOptions) => Promise<BrowserPageResult> {
  const stepsOf = (specs: StepSpec[]): BrowserPageStep[] => specs.map((spec) => ({ label: spec.label, ok: spec.ok, ...(spec.detail !== undefined ? { detail: spec.detail } : {}), ...(spec.shot !== undefined ? { screenshot: Buffer.from(spec.shot) } : {}) }));
  return async (url, options) => {
    browserLog.push({
      href: url,
      viewport: options.viewport ?? null,
      viewportTexts: options.viewportTexts ?? null,
      steps: options.steps ?? null,
      measureLoad: options.measureLoad ?? null,
      capture: options.capture ?? null,
      allowedOrigins: options.allowedOrigins ?? null,
    });
    const entry = script.browser?.[url] ?? {};
    if (entry.unavailable !== undefined) throw new BrowserUnavailableError(entry.unavailable);
    if (entry.stepFailed) throw new StepFailedError(entry.stepFailed.message, stepsOf(entry.stepFailed.steps ?? []));
    if (entry.error) throw new SandboxError(entry.error.message, undefined, { platform: entry.error.platform === true });
    return {
      status: 200,
      text: '환영합니다',
      pageErrors: [],
      consoleErrors: [],
      failedRequests: [],
      mediaErrors: [],
      blockedRequests: entry.blocked ?? [],
      horizontalOverflowPx: 0,
      steps: stepsOf(entry.steps ?? [STEP_OK]),
      ...(entry.loadMs !== undefined ? { loadMs: entry.loadMs } : {}),
      ...(entry.result as object | undefined),
    } as BrowserPageResult;
  };
}

/** 대본대로 답하는 스크린샷 저장. 없으면 `undefined`(저장할 곳이 없다) */
function fakeSave(script: SandboxScript, saveLog: Json[]): ((input: { name: string; data: Buffer; contentType: 'image/png' | 'image/jpeg' }) => Promise<string>) | undefined {
  if (script.save === undefined) return undefined;
  return async (input) => {
    saveLog.push({ name: input.name, data: input.data.toString('base64'), contentType: input.contentType });
    if (script.save === 'fail') throw new Error('디스크 가득');
    return script.save === 'empty' ? '' : `art:${input.name}`;
  };
}

async function run(scenario: Scenario, tmp: string): Promise<Json> {
  const root = path.join(tmp, 'project');
  mkdirSync(root, { recursive: true });
  const project = { root, spec: scenario.workflow ? { workflow: scenario.workflow } : {}, managed: scenario.managed ?? [] } as unknown as LoadedProject;
  for (const [file, text] of Object.entries(scenario.before ?? {})) put(root, file, text);
  for (const [file, bytes] of Object.entries(scenario.bigFiles ?? {})) put(root, file, 'a'.repeat(bytes));
  for (const [file, target] of Object.entries(scenario.links ?? {})) {
    mkdirSync(dirname(path.join(root, file)), { recursive: true });
    symlinkSync(target, path.join(root, file));
  }
  const workspace = new Workspace(root);
  const events: AgentEvent[] = [];
  const execLog: Json[] = [];
  const httpLog: Json[] = [];
  const baselineLog: Json[] = [];
  const browserLog: Json[] = [];
  const loadLog: Json[] = [];
  const saveLog: Json[] = [];
  const controller = new AbortController();
  const requestService = fakeRequestService(scenario.sandbox ?? {}, httpLog);
  const gate = await VerificationGate.create({
    project,
    sandbox: fakeSandbox(scenario.sandbox ?? {}, execLog, baselineLog, loadLog) as never,
    requestService,
    // 화면 확인의 페이지 요청도 같은 대본·같은 기록을 쓴다(GET, 머리·본문 없음)
    pageFetcher: async (url) => requestService(url, { method: 'GET' }),
    browserRunner: fakeBrowser(scenario.sandbox ?? {}, browserLog),
    ...(scenario.sandbox?.save !== undefined ? { saveArtifact: fakeSave(scenario.sandbox, saveLog)! } : {}),
    workspace,
    allowBreaking: false,
    maxVerifyAttempts: scenario.maxAttempts ?? 3,
    signal: controller.signal,
    platformRetryDelayMs: 1,
    onEvent: (event) => events.push(event),
    allowCheckChanges: scenario.allow === true,
    ...(scenario.recheck ? { recheck: true } : {}),
    ...(scenario.baseline ? { baseline: baselineSource(scenario.baseline)! } : {}),
    ...(scenario.light ? { verify: 'light' as const } : {}),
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
        const response = JSON.parse(await hook(wire)) as Json;
        // `autoImportGraph`의 `elapsedMs`는 걸린 시간이라 실행마다 다르다. 수인지만 확인하고 0으로 바꿔 적는다(Rust 시험도 같은 바꿈을 한다)
        if (request.op === 'autoImportGraph' && response.ok === true) {
          if (typeof response.elapsedMs !== 'number') throw new Error('elapsedMs가 수가 아닙니다');
          response.elapsedMs = 0;
        }
        probes.push({ wire, response });
      }
      return JSON.stringify({ ok: false, kind: 'input', message: 'probe' });
    }
    const wrapped = async (text: string): Promise<string> => {
      const request = JSON.parse(text) as Json;
      const response = await hook(text);
      // `egressDenials`의 `sinceMs`는 재시작을 시작한 시각이라 기계·실행마다 다르다. 수인지만 견주도록 0으로 바꿔 적는다(Rust 시험도 같은 바꿈을 한다)
      const recorded = JSON.parse(text) as Json;
      if (recorded.op === 'egressDenials') {
        if (typeof recorded.sinceMs !== 'number') throw new Error('egressDenials의 sinceMs가 수가 아닙니다');
        recorded.sinceMs = 0;
      }
      const recordedResponse = JSON.parse(response) as Json;
      if (request.op === 'autoImportGraph' && recordedResponse.ok === true) {
        if (typeof recordedResponse.elapsedMs !== 'number') throw new Error('elapsedMs가 수가 아닙니다');
        recordedResponse.elapsedMs = 0;
      }
      ops.push({ op: request.op, request: recorded, response: recordedResponse });
      return response;
    };
    return original(input, wrapped);
  };
  // 변경 전 기준의 시간 초과 사례: 시험 시간 상한(10분)의 `AbortSignal.timeout`만 짧게 바꾼다(끝나면 되돌린다)
  const originalTimeout = AbortSignal.timeout;
  if (scenario.shortTimeoutMs !== undefined) {
    const short = scenario.shortTimeoutMs;
    AbortSignal.timeout = (ms: number) => originalTimeout.call(AbortSignal, ms === 10 * 60_000 ? short : ms);
  }
  let outcome: Json;
  try {
    outcome = { value: await gate.check() };
  } catch (error) {
    outcome = { threw: message(error) };
  } finally {
    mutableNative.gateCheckRun = original;
    AbortSignal.timeout = originalTimeout;
  }
  // 서비스·파일 사이의 순서가 실행마다 다른 사례는 짝을 정렬해 적는다(다시 만들어도 같은 파일이 나온다)
  if (scenario.unordered) ops.sort((a, b) => (JSON.stringify([a.request, a.response]) < JSON.stringify([b.request, b.response]) ? -1 : 1));
  // 프로젝트 폴더 경로는 기계마다 다르다: 비교 전에 `<R>`로 바꾼다(Rust 시험도 같은 바꿈을 한다)
  if (scenario.unordered) execLog.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (scenario.unordered) httpLog.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (scenario.unordered) loadLog.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (scenario.unordered) browserLog.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (scenario.unordered) saveLog.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (scenario.unordered) baselineLog.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  const result = { ops, probes: probes ?? null, outcome, fields: fieldsOf(gate), events: JSON.parse(JSON.stringify(events)), execCalls: execLog, httpCalls: httpLog, baselineCalls: baselineLog, browserCalls: browserLog, loadCalls: loadLog, saveCalls: saveLog };
  return JSON.parse(JSON.stringify(result).split(root).join('<R>')) as Json;
}

const world = realpathSync(mkdtempSync(path.join(tmpdir(), 'gatehostvec-')));
const out: Json[] = [
  // 기준 스크립트·표시·상한은 TS 상수를 그대로 적는다(Rust 상수가 바이트까지 같은지 견준다)
  { name: 'const-baseline', kind: 'const', script: BASELINE_SCRIPT, readyMark: BASELINE_READY_MARK, maxFiles: MAX_BASELINE_FILES, maxBytes: MAX_BASELINE_BYTES },
];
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
// 컨테이너 안 경로(`/tmp/b-studio-test-report.json` 등 상수)는 기계에 달린 값이 아니므로 `tmpdir()` 글자 자체는 보지 않고 이번 실행의 고유 폴더만 본다
if (text.includes(world)) {
  console.error(`벡터에 임시 경로가 들어갔습니다: ${out.filter((item) => JSON.stringify(item).includes(world)).map((item) => String(item.name)).join(', ')}`);
  process.exit(1);
}
writeFileSync(OUT, text);
console.log(`${out.length}개 사례 -> ${OUT}`);
