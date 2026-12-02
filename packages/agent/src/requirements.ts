/**
 * 명세 → 요구사항 → 검증 추적(ADR-079).
 *
 * Kiro(requirements.md/design.md/tasks.md, 작업 상태)와 GitHub Spec Kit(/specify → /clarify(질문 5개 이하) → /tasks,
 * "코드가 아니라 스펙을 고친다"는 카카오페이 실천)를 참고하되, 두 도구 모두 요구사항과 "무엇이 증명하는가"를 잇지 않는다.
 * 이 모듈은 그 이음매다: 과제 명세를 인수 조건이 있는 요구사항으로 나누고(추출), 사람이 읽고 고칠 수 있는 파일로
 * 남기고(직렬화·역직렬화), 체크포인트·테스트·게이트 결과에서 "이 요구사항이 됐다는 증거"를 모아 상태를 매긴다(추적).
 *
 * PR 리뷰(pr-review.ts)·작업 계획(task-plan.ts)과 같은 "도구 없이 한 번만 묻는다"(ModelAsk) 방식을 재사용한다 —
 * 추출 모델에게 파일 읽기·명령 실행 도구를 주지 않고 명세 글만 준다. 모델을 부를 수 없는 백엔드에서는 호출하는 쪽
 * (studio의 sessions.ts)이 결정론적 대체 파서(extractRequirementsHeuristically)로 넘어간다.
 *
 * 이 파일의 함수는 모두 순수 함수다(파일 IO·네트워크 없음) — studio의 sessions.ts가 파일 읽기/쓰기·세션 상태 조회를 맡고,
 * 여기 함수들은 입력을 받아 값을 돌려주기만 한다(테스트하기 쉽게, 그리고 studio 밖에서도 재사용할 수 있게).
 *
 * 순수 판정(언급 id 찾기, 내용 해시·개정, 상태·검증 출처, 린트, 재추출 병합, 요약·입력창 글 등)은 Rust
 * (`crates/bstudio-guard/src/requirements.rs`, ADR-191 3단계 3j)가 한다. 마크다운 읽기·쓰기 규칙은 `requirements_markdown.rs`(3ab)가 한다.
 * 여기에는 zod 스키마·타입, 모델·파일을 부르는 함수, 마크다운 읽기의 zod 검증과 갈래(몸통 → JSON 블록), 테스트 파일 스캔(발견기 캐시), 추적 매트릭스 조립과,
 * 같은 이름·시그니처로 네이티브 모듈을 부르는 얇은 껍데기만 남았다. 옛 구현(`requirements-legacy.ts`)은 #1347에서 지웠다.
 */
import { decodeNative, encodeLoneSurrogates, encodeNative, native } from '@b-studio/sandbox';
import { z } from 'zod';

import { decodeLoneSurrogates } from './lone-surrogates';

export const REQUIREMENT_KINDS = ['api', 'ui', 'data', 'nonfunctional', 'docs'] as const;

export const REQUIREMENT_PRIORITIES = ['must', 'should', 'could'] as const;

/** 한 문서에 담을 수 있는 요구사항 수 상한. 명세 하나 분량을 넘어서면 추출이 잘못됐다고 본다 */
export const MAX_REQUIREMENTS = 60;

/** "## 가정" 절에 담을 수 있는 가정 수 상한 */
export const MAX_ASSUMPTIONS = 10;

/** 요구사항 id는 영구적이다 — 절대 다시 매기거나 재사용하지 않는다(ADR-090). 시나리오 id(R4.1)는 SCENARIO_ID를 따로 쓴다 */
const REQUIREMENT_ID = /^R[1-9][0-9]*$/;
const SCENARIO_ID = /^R[1-9][0-9]*\.[1-9][0-9]*$/;

export const EARS_PATTERNS = ['ubiquitous', 'event', 'state', 'unwanted', 'optional'] as const;

/** EARS(Easy Approach to Requirements Syntax, alistairmavin.com/ears) 한 문장. "…해야 한다"로 끝나는 단수 서술 하나만 담는다 */
export const EarsSchema = z.object({
  pattern: z.enum(EARS_PATTERNS),
  statement: z.string().min(1).max(500),
});
export type Ears = z.infer<typeof EarsSchema>;

/** Gherkin 스타일 Given-When-Then 시나리오 하나. id는 소속 요구사항 id로 시작한다(R4의 시나리오는 R4.1, R4.2…) */
export const ScenarioSchema = z.object({
  id: z.string().regex(SCENARIO_ID, 'R4.1 형태의 시나리오 id여야 합니다'),
  given: z.string().min(1).max(500),
  when: z.string().min(1).max(500),
  then: z.string().min(1).max(500),
});
export type Scenario = z.infer<typeof ScenarioSchema>;

/**
 * 시나리오 id의 앞부분을 요구사항 id에 맞춘다(`R6.2` → `R7.2`). 재추출 병합이 모델이 붙인 id(R6)를 기존 id(R7)로
 * 바꿀 때 시나리오 id는 그대로 남아, 저장 검증(시나리오 id는 요구사항 id로 시작)에 걸리거나 추적 매트릭스가 테스트를
 * 엉뚱한 요구사항에 붙였다. 뒤 번호는 유지하고, 겹치면 다음 빈 번호를 쓴다
 */
export function alignScenarioIds<T extends { id: string; scenarios?: ReadonlyArray<{ id: string }> }>(requirement: T): T {
  if (!requirement.scenarios || requirement.scenarios.length === 0) return requirement;
  const ids = native.reqCoreAlignedScenarioIds(
    requirement.id,
    requirement.scenarios.map((scenario) => scenario.id),
  );
  if (!ids) return requirement;
  return { ...requirement, scenarios: requirement.scenarios.map((scenario, index) => ({ ...scenario, id: ids[index]! })) };
}

/** 비기능 요구사항(kind: nonfunctional)의 측정 가능한 기준. QVscribe류 요구사항 스멜 검사가 요구하는 "수치화된 임계값"을 강제한다 */
export const NfrSchema = z.object({
  metric: z.string().min(1).max(200),
  threshold: z.string().min(1).max(200),
  condition: z.string().min(1).max(300),
  method: z.string().min(1).max(300),
});
export type Nfr = z.infer<typeof NfrSchema>;

/**
 * 추적 정보. `issue`·`rev`·`hash`는 저장소 이슈 발행을 맡은 다른 모듈(requirement-issues.ts)이 그대로 읽으므로
 * 이름을 바꾸지 않는다. `supersedes`는 재추출로 요구사항이 쪼개질 때 새 항목이 옛 항목을 가리키는 자리다.
 */
export const TraceSchema = z.object({
  issue: z.number().int().positive().optional(),
  dependsOn: z.array(z.string().regex(REQUIREMENT_ID)).max(20).optional(),
  supersedes: z.string().regex(REQUIREMENT_ID).optional(),
});

/**
 * 사람이 "직접 확인함"으로 남긴 검증 기록(ADR-103). 테스트·게이트처럼 자동으로 돌지 않는 요구사항(문서, UI를
 * 디자인과 맞춰 보는 것, could 우선순위 항목 등)도 사람이 직접 보고 확인했다는 사실을 증거로 남길 수 있게 한다.
 * docs/requirements.md 몸통에 "- 확인: 범수 · 2026-10-01 · 체크포인트 c57d72f · 메모 …"로 그대로 보인다(저장소에
 * 같이 남아 커밋·PR에 실린다). computeRequirementStatus는 자동 증거(게이트·테스트 탭 실행)가 실패면 이 기록이
 * 있어도 절대 뒤집지 않는다. 내용이 개정되면(revisedAt 갱신) 다른 증거와 같은 규칙으로 "재확인 필요"에 들어간다.
 */
export const ManualVerificationSchema = z.object({
  /** 확인한 사람(세션을 연 사용자 이름) */
  by: z.string().min(1).max(100),
  /** 확인한 날짜(YYYY-MM-DD). 시각까지는 담지 않는다 — 몸통 줄이 사람이 읽기 좋아야 한다 */
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}/, 'YYYY-MM-DD 형태여야 합니다'),
  /** 확인한 시점의 체크포인트(짧은 sha) */
  sha: z.string().min(4).max(40),
  /** "무엇을 어떻게 확인했나" — 빈 메모는 받지 않는다(그냥 누른 버튼과 구분한다) */
  note: z.string().min(1).max(500),
});
export type ManualVerification = z.infer<typeof ManualVerificationSchema>;

export const RequirementSchema = z
  .object({
    id: z.string().regex(REQUIREMENT_ID, 'R1, R2… 형태의 id여야 합니다'),
    title: z.string().min(1).max(200),
    kind: z.enum(REQUIREMENT_KINDS),
    /** 테스트 가능한 인수 조건. "~하면 ~한다" 같은 확인 가능한 문장이어야 한다(제목을 되풀이하는 문장은 안 된다) */
    acceptance: z.array(z.string().min(1).max(500)).min(1).max(20),
    priority: z.enum(REQUIREMENT_PRIORITIES),
    /** 개정 번호. 1부터 시작하고, 내용(ears+scenarios+nfr+title)의 해시가 바뀌면 오른다 */
    rev: z.number().int().min(1).optional(),
    ears: EarsSchema.optional(),
    /** 최대 20개 — 한 요구사항이 이보다 많은 시나리오를 필요로 하면 요구사항을 쪼개야 한다는 신호로 본다 */
    scenarios: z.array(ScenarioSchema).max(20).optional(),
    /** kind가 nonfunctional이면 있어야 lintRequirement가 "Ready"로 본다 — 옛 문서와 호환하려고 스키마에서는 선택이다 */
    nfr: NfrSchema.optional(),
    trace: TraceSchema.optional(),
    /** ears+scenarios+nfr+title의 안정적 해시(computeRequirementHash). 저장할 때마다 다시 계산해 이전 값과 다르면 개정이 오른다 */
    hash: z.string().optional(),
    /** 마지막으로 개정이 오른 시각(ISO 8601). 그 뒤에 생긴 증거만 "재확인됨"으로 인정한다(computeRequirementStatus) */
    revisedAt: z.string().optional(),
    /** 사람이 "직접 확인함"으로 남긴 기록(ADR-103). "확인 취소"를 누르면 지운다 */
    manualVerification: ManualVerificationSchema.optional(),
  })
  .refine((value) => (value.scenarios ?? []).every((scenario) => scenario.id.startsWith(`${value.id}.`)), {
    message: '시나리오 id는 소속 요구사항 id로 시작해야 합니다(예: R4의 시나리오는 R4.1)',
  });
export type Requirement = z.infer<typeof RequirementSchema>;

/** "## 가정" 절의 항목 하나. 데이터 규모·동시성/트래픽(명세가 실마리를 줄 때만)·페이지네이션/인덱스 같은 성능 관련 제약 — 서버 사양은 다루지 않는다 */
export const AssumptionSchema = z.string().min(1).max(300);

/** "## 사람이 할 일" 절에 담을 수 있는 항목 수 상한 */
export const MAX_MANUAL_STEPS = 20;
export const ManualStepItemSchema = z.string().min(1).max(300);

/**
 * 요구사항 목록에서 "사람이 할 일"로 보이는 항목을 걷어내 manualSteps로 옮긴다. 모델이 직접 낸 manualSteps에
 * 이어 붙이므로, 모델이 이미 올바르게 분류했어도(중복 없이) 결정론적 가드가 한 번 더 확인하는 이중 안전망이 된다.
 */
export function partitionManualSteps(requirements: readonly Requirement[], manualSteps: readonly string[] = []): { requirements: Requirement[]; manualSteps: string[] } {
  const result = decodeNative<{ movedIndexes: number[]; manualSteps: string[] }>(native.reqCorePartitionManualSteps(encodeNative(requirements), [...manualSteps]));
  const moved = new Set(result.movedIndexes);
  return { requirements: requirements.filter((_, index) => !moved.has(index)), manualSteps: result.manualSteps };
}

export interface ReferencedFile {
  path: string;
  exists: boolean;
  sizeBytes?: number;
  /** JSON이면 최상위 키·배열 길이 요약("posts 42개, comments 2,076개"), 그 밖은 앞 몇 줄 */
  preview?: string;
}

// ---------------------------------------------------------------------------
// 모호한 점에 추천 값 채우기: 업계 관례에 근거한 답·근거·출처를 한 번 더 묻는다(ModelAsk 재사용).
// claude-code 백엔드는 이 호출에 한해 WebSearch/WebFetch만 여는 선택적 경로가 있다(claude-code-ask.ts의 webTools) —
// 그 경로가 없는 api 백엔드나 도구가 없을 때는 모델 지식만으로 답하고, 호출하는 쪽(studio)이 "출처 확인 필요"로 표시한다.
// ---------------------------------------------------------------------------

export const RecommendationSourceSchema = z.object({
  url: z.string().min(1).max(500),
  title: z.string().min(1).max(200).optional(),
});

export const RecommendationSchema = z.object({
  question: z.string().min(1).max(300),
  answer: z.string().min(1).max(500),
  rationale: z.string().min(1).max(300),
  sources: z.array(RecommendationSourceSchema).max(2).default([]),
  /** 'spec'이면 명세(또는 참조 파일)가 이미 답을 정해 준 경우, 'practice'면 명세가 열어 둔 부분이라 업계 관례로 채운 경우 */
  basis: z.enum(['spec', 'practice']).catch('practice'),
  /** basis가 'spec'일 때만 있다 — 명세 원문에서 그대로 가져온 근거 문장(서버가 specText에 실제로 있는지 검증한다) */
  specQuote: z.string().min(1).max(500).optional(),
});
export type Recommendation = z.infer<typeof RecommendationSchema>;

// ---------------------------------------------------------------------------
// 사람이 읽는 마크다운 저장/불러오기(docs/requirements.md)
// ---------------------------------------------------------------------------

/** 세션 작업 복사본에 쓰는 자리. 체크포인트 diff·PR·다음 세션에 그대로 남는다(=제출물의 일부) */
export const REQUIREMENTS_FILE = native.reqCoreRequirementsFile();

/**
 * "재확인 필요"는 검증됨보다 낮은 확신으로 다룬다(requirementConfidence) — 내용이 바뀐 뒤 아직 새 증거로
 * 다시 확인되지 않은 상태다(Doorstop/sphinx-needs류 도구의 "suspect" 링크와 같은 개념).
 */
export type RequirementStatus = '미착수' | '작업 중' | '검증됨' | '재확인 필요' | '실패';

/**
 * 요구사항 문서의 읽기·쓰기 규칙(줄 읽기, 절 읽기, JSON 블록 찾기, 몸통과 블록 값 합치기, 쓰기)은 Rust
 * (`crates/bstudio-guard/src/requirements_markdown.rs`, ADR-191 3단계 3ab)가 한다. 여기에는 zod 검증과 그 결과로 가르는 갈래만 남았다.
 * 글자는 `encodeLoneSurrogates`해서 보내고 결과는 `decodeLoneSurrogates`로 푼다(짝 없는 서로게이트가 경계에서 U+FFFD로 합쳐지지 않게).
 * 사람 확인 기록을 막는 쪽에서 읽는 3x(`requirement-integrity.ts`)는 같은 Rust 모듈의 정규식·줄 나누기·JSON 블록 찾기를 쓴다.
 */
const LEGACY_JSON_BLOCK = z.array(RequirementSchema);
const JSON_BLOCK_SHAPE = z.object({
  requirements: z.array(RequirementSchema),
  assumptions: z.array(AssumptionSchema).optional(),
  manualSteps: z.array(ManualStepItemSchema).optional(),
});

/** 값 안의 모든 글자(키 포함)에 `map`을 적용한 복사본 */
function mapText<T>(value: T, map: (text: string) => string): T {
  if (typeof value === 'string') return map(value) as T;
  if (Array.isArray(value)) return value.map((item) => mapText(item, map)) as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [map(key), mapText(item, map)])) as T;
  return value;
}

function readBody(raw: string): { drafts: unknown[]; jsonBlock: string | null; assumptions: string[]; manualSteps: string[] } {
  return mapText(decodeNative<ReturnType<typeof readBody>>(native.reqMdParseBody(encodeLoneSurrogates(raw))), decodeLoneSurrogates);
}

/**
 * 몸통에서 읽지 못하는(또는 몸통에 아예 줄이 없는 옛 문서의) 기술 메타데이터 — hash·revisedAt은 몸통에 절대 쓰지 않으므로
 * 항상 JSON 블록에서만 채운다. rev·ears·scenarios·nfr·trace는 몸통 값을 우선하고(사람이 손으로 고쳤을 수 있다),
 * 몸통에 그 줄이 아예 없을 때만 JSON 블록 값으로 메운다(합치는 규칙은 Rust). 블록의 글자는 몸통을 읽은 Rust가 찾은 같은 블록이다.
 */
function mergeExtendedFieldsFromJsonBlock(requirements: readonly Requirement[], jsonBlock: string | null): Requirement[] {
  if (jsonBlock === null) return [...requirements];
  let stored: Requirement[] = [];
  try {
    const shaped = JSON_BLOCK_SHAPE.safeParse(JSON.parse(jsonBlock));
    if (shaped.success) stored = shaped.data.requirements;
  } catch {
    return [...requirements];
  }
  if (stored.length === 0) return [...requirements];
  const merged = native.reqMdMerge(encodeNative(mapText(requirements, encodeLoneSurrogates)), encodeNative(mapText(stored, encodeLoneSurrogates)));
  return mapText(decodeNative<Requirement[]>(merged), decodeLoneSurrogates);
}

/**
 * 요구사항 목록을 사람이 읽는 마크다운으로 바꾼다: 요구사항마다 헤딩·종류/우선순위/개정·(있으면) EARS·시나리오·인수
 * 조건·(있으면) NFR·추적·상태 줄을 두고, assumptions가 있으면 "## 가정" 절을, manualSteps가 있으면 "## 사람이 할 일
 * (에이전트 금지)" 절(저장소 권한·협업자 추가, 이메일 제출 같은 절차 — 요구사항이 아니다)을 이어 붙이고, 끝에 안정적으로
 * 다시 읽을 수 있는 HTML 주석 JSON 블록(requirements·assumptions·manualSteps, hash·revisedAt까지 포함한 전체 필드)을 붙인다.
 * statusById에 없는 요구사항은 "미착수"로 쓴다(상태는 저장 시점의 스냅샷일 뿐이고, 다시 읽을 때는 증거로 새로 계산한다).
 */
export function serializeRequirementsMarkdown(
  requirements: readonly Requirement[],
  statusById: Readonly<Record<string, RequirementStatus>> = {},
  assumptions: readonly string[] = [],
  manualSteps: readonly string[] = [],
): string {
  const input = encodeNative(mapText({ requirements, statusById, assumptions, manualSteps }, encodeLoneSurrogates));
  return decodeLoneSurrogates(native.reqMdSerialize(input));
}

/**
 * docs/requirements.md를 다시 읽는다. 사람이 헤딩·제목·인수 조건·EARS·시나리오·NFR·추적을 손으로 고쳐도(구조 표지 —
 * "## R1.", "종류: … · 우선순위: …", "인수 조건:" 등 — 는 그대로 둔 채) 그 값을 그대로 반영한다(사람 편집을 우선한다).
 * hash·revisedAt은 몸통에 없는 값이라 항상 끝의 JSON 블록에서 채운다(mergeExtendedFieldsFromJsonBlock). "## 가정" 절도
 * 같은 자리에서 읽되, 절이 통째로 지워졌으면 가정 없음으로 본다. 구조가 깨져 요구사항을 하나도 못 읽으면 끝의 JSON 블록
 * (마지막으로 저장한 값, 새 형식 {requirements, assumptions}·이 기능 전에 저장된 옛 형식 배열 둘 다 읽는다)으로 되돌아간다.
 * 둘 다 실패하면 빈 배열을 돌려준다 — 호출하는 쪽이 "명세를 다시 뽑아 주세요"로 안내한다.
 */
export function parseRequirementsMarkdown(raw: string): { requirements: Requirement[]; assumptions: string[]; manualSteps: string[] } {
  const body = readBody(raw);
  const parsedFromMarkdown = body.drafts.map((draft) => RequirementSchema.safeParse(draft));
  if (body.drafts.length > 0 && parsedFromMarkdown.every((result) => result.success)) {
    const requirements = mergeExtendedFieldsFromJsonBlock(
      parsedFromMarkdown.map((result) => (result as z.ZodSafeParseSuccess<Requirement>).data),
      body.jsonBlock,
    );
    return { requirements, assumptions: body.assumptions, manualSteps: body.manualSteps };
  }

  if (body.jsonBlock !== null) {
    try {
      const json = JSON.parse(body.jsonBlock);
      const shaped = JSON_BLOCK_SHAPE.safeParse(json);
      if (shaped.success) return { requirements: shaped.data.requirements, assumptions: shaped.data.assumptions ?? [], manualSteps: shaped.data.manualSteps ?? [] };
      const legacy = LEGACY_JSON_BLOCK.safeParse(json);
      if (legacy.success) return { requirements: legacy.data, assumptions: [], manualSteps: [] };
    } catch {
      // 주석 블록도 사람이 손으로 깨뜨렸을 수 있다 — 아래에서 빈 배열로 마무리한다
    }
  }
  return { requirements: [], assumptions: [], manualSteps: [] };
}

// ---------------------------------------------------------------------------
// 추적: 체크포인트·테스트·게이트 결과에서 증거를 모아 상태를 매긴다
// ---------------------------------------------------------------------------

export interface CheckpointRef {
  sha: string;
  shortSha: string;
  /** 커밋 메시지 전체(제목+본문). "요청: [R3] …" 형태로 id가 들어가거나, "Implements: R3@rev2" 트레일러가 들어간다 */
  message: string;
  /** 커밋 시각(ISO 8601, git `%cI`). 있으면 "개정 후 새 증거인지"(재확인 필요 해제) 판정에 쓴다 */
  createdAt?: string;
}

export interface TestMatch {
  file: string;
  name: string;
}

export interface GateCheckResult {
  name: string;
  ok: boolean;
}

/**
 * "테스트" 탭(ADR-084)이 지금 체크포인트(HEAD)에서 돌린 결과 중 이 요구사항 id가 붙은 테스트 행을 모은 증거 하나
 * (studio의 sessions.ts가 체크포인트 SHA가 같고 커밋하지 않은 변경이 없을 때만 만든다 — 그 밖의 실행은 "증거 없음"으로 본다).
 * 게이트가 test 단계를 돌리지 않은 세션도(사람이 테스트 탭에서 직접 "전체 실행"을 눌렀을 뿐이라도) 이 증거로
 * 검증됨/실패를 매길 수 있다.
 */
export interface TestRunEvidence {
  /** 실행 시각(ISO 8601). "근거 보기"가 사람이 읽는 시각으로 보여준다 */
  at: string;
  sha: string;
  shortSha: string;
  /** 이 요구사항 id가 붙은 테스트 중 통과한 수 */
  passed: number;
  /** 이 요구사항 id가 붙은 테스트 중 실패한 수. 하나라도 있으면 "실패"로 매긴다 */
  failed: number;
}

/**
 * 문서(docs/requirements.md가 아니라 README.md·docs/**\/*.md 같은 프로젝트 문서) 안에서 요구사항의 인수 조건을
 * 찾은 결과(ADR-103). kind: 'docs' 요구사항은 테스트·게이트가 돌지 않으므로, README 제목·문단에서 인수 조건이
 * 말하는 내용을 찾았는지로 대신 증거를 삼는다. apps/studio/lib/submission-checklist.ts의 matchAcceptanceAgainstDocs가
 * 만든다(README 항목 탐지를 그 모듈과 공유한다) — 이 모듈(packages/agent)은 파일을 읽지 않는 순수 함수만 두므로
 * 매칭 결과를 데이터로만 받는다.
 */
export interface DocEvidence {
  /** 매칭을 시도한 인수 조건 줄 */
  matched: string[];
  /** 문서에서 찾지 못한 인수 조건 줄("근거 보기"가 "빠진 조건"으로 보여준다) */
  missing: string[];
  /** matched.length === matched.length + missing.length && 그 합이 0보다 클 때 */
  satisfied: boolean;
  /** "README.md(설계 결정, 상태 설계)" 같은 한 줄 출처 요약. 하나도 못 찾았으면 없다 */
  sourceSummary?: string;
}

export interface RequirementEvidence {
  checkpoints: CheckpointRef[];
  tests: TestMatch[];
  gateChecks: GateCheckResult[];
  /** 테스트 탭 실행 증거(있으면). 게이트 확인(gateChecks)이 있으면 그쪽을 우선한다(기존 규칙 그대로) */
  testRun?: TestRunEvidence;
  /** kind: 'docs' 요구사항의 문서 매칭 증거(있으면) */
  docEvidence?: DocEvidence;
  /**
   * 요구사항에 시나리오가 있는데 아직 자동 근거(테스트·게이트)로 확인되지 않은 시나리오 id(`findUnverifiedScenarioIds`).
   * 비어 있지 않으면 테스트·게이트 근거만으로는 "검증됨"이 되지 않고 "작업 중"에 머문다(ADR-155, ADR-147 결정 2를 대체).
   * 문서 확인·사람 확인은 이 목록이 남아 있어도 검증됨을 만든다(그때 출처는 문서·사람 확인으로 표시한다).
   * 시나리오가 없거나 전부 확인됐으면 없다(빈 배열을 넣지 않는다).
   */
  missingScenarios?: string[];
  /**
   * 요구사항 id가 붙은 테스트 중 지금 체크포인트의 게이트 실행에 결과가 하나도 없는 것(다그푸딩 마찰 152,
   * `findUnexecutedTests`). 상태(computeRequirementStatus)는 바꾸지 않고 근거로만 보여준다 — "검증됨"이라도
   * 이 목록이 있으면 그 테스트는 이번 판정에 실제로 기여하지 않았다는 뜻이다. 없으면 없다(빈 배열을 넣지 않는다).
   */
  unexecutedTests?: UnexecutedTestInfo[];
}

/** 요구사항 id가 붙었지만 지금 체크포인트에서 돈 게이트 실행 결과에 나타나지 않은 테스트 하나(다그푸딩 마찰 152) */
export interface UnexecutedTestInfo {
  file: string;
  name: string;
  /**
   * test-discovery.ts가 정적으로 찾은 실행 환경 조건부 표시(JUnit `@Tag`·`@Testcontainers`·`@EnabledIf…` 류,
   * pytest 커스텀 마커)를 "·"로 이어 붙인 추정 사유. 어디까지나 추정이다 — 실제로 그래서 안 돈 것인지 b-studio는
   * 확인하지 않는다. 아무 표시도 못 찾았으면 없다
   */
  reason?: string;
}

/**
 * 텍스트에서 `\bR\d+(\.\d+)?\b` 토큰(요구사항 id·시나리오 id)을 모두 뽑는다. "R1"이 "R10"의 일부로 걸리지 않는다.
 * "R1~R32"·"R1-R32"·"R1–R32"(en dash) 같은 범위 표기 안의 양 끝 id는 개별 언급으로 보지 않고 뺀다 — `requirementRangeLabel`(studio의
 * sessions.ts)이 "여러 요구사항을 한 번에 저장했다"는 커밋 메시지 범위 라벨로 이 모양을 쓰고, 양 끝 id는 "그 id를 직접 작업했다"는
 * 언급이 아니라 집계일 뿐이다(다그푸딩 마찰 136). "R1 그리고 R32 확인"처럼 범위 구두점 없이 따로 나오는 언급은 그대로 각각 센다.
 * 규칙은 Rust(`crates/bstudio-guard/src/requirements.rs`, ADR-191 3단계 3j)에 있다
 */
export function findMentionedIds(text: string): string[] {
  return native.reqCoreFindMentionedIds(text);
}

/** 커밋 메시지·PR 본문의 "Implements: R4" / "Implements: R4.1@rev2" 트레일러를 찾는다(자유 언급보다 우선하는 명시적 증거) */
export interface ImplementsTrailer {
  id: string;
  rev?: number;
}
export function extractImplementsTrailers(text: string): ImplementsTrailer[] {
  return decodeNative<ImplementsTrailer[]>(native.reqCoreImplementsTrailers(text));
}

/**
 * id를 가리키는 체크포인트를 찾는다. 명시적 "Implements:" 트레일러가 있는 체크포인트가 하나라도 있으면 그것만 증거로
 * 삼고(사람이 의도적으로 남긴 기록이 더 믿을 만하다), 없으면 자유 언급(커밋 제목·본문에 id가 나타나는 것)으로 대신한다.
 */
export function findCheckpointMentions(checkpoints: readonly CheckpointRef[], id: string): CheckpointRef[] {
  return native.reqCoreCheckpointMentionIndexes(
    checkpoints.map((checkpoint) => checkpoint.message),
    id,
  ).map((index) => checkpoints[index]!);
}

export function findGateCheckMentions(gateChecks: readonly GateCheckResult[], id: string): GateCheckResult[] {
  return native.reqCoreGateCheckMentionIndexes(
    gateChecks.map((check) => check.name),
    id,
  ).map((index) => gateChecks[index]!);
}

export interface ScannedFile {
  path: string;
  content: string;
}

export function isLikelyTestFile(filePath: string): boolean {
  return native.reqCoreIsLikelyTestFile(filePath);
}

/**
 * 시험 파일 하나에서 Rust가 뽑은 색인(JSON). 시험 이름·경로는 `encodeLoneSurrogates`한 글자다(짝 없는 서로게이트가 U+FFFD로 합쳐져
 * 서로 다른 시험이 같아지지 않게). 시험 파일이 아니면 null.
 * 요구사항 탭은 요구사항마다 같은 파일 목록을 다시 훑는데(요구사항 32개 × 테스트 파일 376개에서 요청 한 번에 파일 해석이 약 2만 번,
 * 4~5초 — 트러블슈팅 122), 파일 내용은 그 사이 바뀌지 않는다. 파일 객체별로 한 번만 만들고(WeakMap) 내용이 달라졌으면 다시 만든다
 */
interface CachedTestFileIndex {
  content: string;
  path: string;
  json: string | null;
}
const TEST_FILE_INDEXES = new WeakMap<ScannedFile, CachedTestFileIndex>();

function testFileIndexJson(file: ScannedFile): string | null {
  const cached = TEST_FILE_INDEXES.get(file);
  if (cached && cached.content === file.content && cached.path === file.path) return cached.json;
  const json = native.reqTraceFileIndex(encodeLoneSurrogates(file.path), encodeLoneSurrogates(file.content)) ?? null;
  TEST_FILE_INDEXES.set(file, { content: file.content, path: file.path, json });
  return json;
}

/** 훑을 파일 목록의 색인 배열(JSON). 시험 파일이 아닌 자리는 null */
function indexesJson(files: readonly ScannedFile[]): string {
  return `[${files.map((file) => testFileIndexJson(file) ?? 'null').join(',')}]`;
}

/** 추적표·시나리오 입력에 넣는 `testFiles`: `[{ path, index }]`(경로는 인코딩한 글자) */
function indexedTestFilesJson(files: readonly ScannedFile[]): string {
  return `[${files.map((file) => `{"path":${JSON.stringify(encodeLoneSurrogates(file.path))},"index":${testFileIndexJson(file) ?? 'null'}}`).join(',')}]`;
}

/** `{ 이름: 값, … }` 꼴 JSON에 이미 만든 `testFiles` 조각을 끼운다. 값이 undefined인 키는 뺀다 */
function traceInputJson(parts: Record<string, unknown>, files: readonly ScannedFile[]): string {
  const entries = Object.entries(parts).filter(([, value]) => value !== undefined);
  return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${encodeNative(value)}`).join(',')},"testFiles":${indexedTestFilesJson(files)}}`;
}

function matchesFromFound(files: readonly ScannedFile[], json: string): TestMatch[] {
  return (JSON.parse(json) as Array<[number, string]>).map(([position, name]) => ({ file: files[position]!.path, name: decodeLoneSurrogates(name) }));
}

/**
 * 작업 복사본의 테스트 파일에서 id를 언급하는 테스트 이름을 찾는다.
 * Jest/Vitest/Playwright의 it('R3 …')·test('R3 …')와 JUnit의 @DisplayName("R3 …")·메서드 이름(testR3Login 등)을 본다.
 * 규칙은 Rust(`crates/bstudio-guard/src/requirements_trace.rs`, ADR-191 3단계 3z)에 있다
 */
export function scanTestFilesForRequirementId(files: readonly ScannedFile[], id: string): TestMatch[] {
  return matchesFromFound(files, native.reqTraceScanRequirement(indexesJson(files), encodeLoneSurrogates(id)));
}

/**
 * 저장(apply) 시점에 부른다: 내용이 드리프트됐으면 개정을 올리고 새 해시·시각을 적는다. 기록된 해시가 없으면
 * (처음 저장하거나 이 기능 이전 문서) 개정 1로 채우기만 하고 "바뀌었다"고 보지 않는다 — 비교할 이전 값이 없기 때문이다.
 * 이때 revisedAt도 손대지 않는다(건드리면 방금 저장한 요구사항이 전부 "재확인 필요"로 보인다 — 비교 기준이 없는
 * 첫 저장은 바뀐 게 아니라 그냥 "지금 상태를 처음 기록"하는 것이기 때문이다. computeRequirementStatus 참고).
 */
export function reviseRequirementIfChanged(requirement: Requirement, now: string = new Date().toISOString()): Requirement {
  const revised = native.reqCoreRevise(encodeNative(requirement), now);
  return revised ? decodeNative<Requirement>(revised) : requirement;
}

/**
 * 다음 요구사항이 이전 요구사항과 id로 이어진다면(사람이 직접 고친 경우 등, 재추출 병합과 달리 id는 그대로다)
 * 이전의 개정 관련 필드(rev·hash·revisedAt)를 먼저 물려받는다 — 클라이언트가 그 필드를 안 보내도(대개 그렇다)
 * 서버가 신뢰할 수 있는 기준점을 잃지 않는다. 다음 쪽이 이미 값을 갖고 있으면(재추출 병합 등) 그 값을 존중한다.
 */
export function carryForwardRequirementRevision(next: Requirement, previous: Requirement | undefined): Requirement {
  if (!previous) return next;
  const decoded = decodeNative<Record<string, unknown>>(native.reqCoreCarryForward(encodeNative(next), encodeNative(previous)));
  // 옛 구현은 `{...next, rev: next.rev ?? previous.rev, …}`라 값이 없어도 네 키가 자리를 차지했다(이어지는 개정이 그 자리를 쓴다). 같은 순서로 되살린다
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(next)) result[key] = decoded[key];
  for (const key of ['rev', 'hash', 'revisedAt', 'manualVerification']) if (!(key in result)) result[key] = decoded[key];
  return result as unknown as Requirement;
}

/**
 * 이 id로 docs/requirements.md에 저장된 적이 한 번도 없으면(previouslySaved가 없다), 들어온 요구사항이 들고
 * 있는 rev·hash·revisedAt은 "이 파일의 이전 상태"가 아니다 — 다른 세션에서 이어받은 추출 결과 사이드카(통합
 * 세션이 레인 세션의 draft를 물려받는 경우 등)나 재추출 미리보기가 붙여 둔 값일 수 있다. 그걸 진짜 이전 저장값으로
 * 오인해 carryForwardRequirementRevision·reviseRequirementIfChanged에 넘기면, 파일 입장에서는 분명 첫 저장(개정
 * 1이어야 한다)인데도 개정이 오르고 revisedAt이 찍혀 그 전에 쌓인 체크포인트·테스트 증거가 전부 "재확인 필요"로
 * 둔갑한다("첫 저장은 개정이 아니다", 버그 리포트). 저장된 적이 있으면(previouslySaved 있음) 손대지 않는다 — 그
 * 경우의 rev·hash·revisedAt 판단은 carryForwardRequirementRevision·reviseRequirementIfChanged가 그대로 맡는다.
 */
export function discardRevisionIfNeverSaved(requirement: Requirement, previouslySaved: Requirement | undefined): Requirement {
  if (previouslySaved) return requirement;
  return decodeNative<Requirement>(native.reqCoreDiscardRevision(encodeNative(requirement)));
}

/**
 * 상태 규칙(ADR-079, 재확인 필요는 ADR-090, 문서 확인·사람 확인은 ADR-103): 내용이 지금 드리프트돼 있으면(아직
 * 저장 전) 곧바로 재확인 필요. 드리프트는 없지만(저장돼 반영됨) 최근에 개정이 올랐다면, 그 시각 뒤에 생긴
 * 체크포인트·게이트 확인·테스트 탭 실행·사람 확인이 하나라도 있어야 "재확인됨"으로 보고 평소 규칙으로 넘어간다
 * — 없으면 재확인 필요에 머문다. 문서 확인(docEvidence)은 항상 "지금 저장소 상태"를 다시 본 결과라 시점을
 * 비교할 필요가 없다(저절로 신선하다). 평소 규칙: 미착수 → 작업 중(체크포인트가 참조하거나 테스트가 있다, 또는
 * 문서 매칭이 일부라도 됐다) → 검증됨(id가 붙은 게이트 확인이 모두 통과, 없으면 테스트 탭 실행이 통과, 없으면
 * 문서의 인수 조건을 모두 찾았거나 사람이 직접 확인했다) / 실패(게이트가 하나라도 실패, 또는 테스트 탭 실행에
 * 실패가 있다). 게이트 확인·테스트 탭 실행 증거가 있으면 그것이 늘 우선한다(기존 규칙 그대로) — 실패했다면
 * 문서 확인·사람 확인이 있어도 절대 뒤집지 않는다("사람 확인이 실패한 테스트를 이기지 않는다").
 * 시나리오가 있는 요구사항은 자동 근거(게이트·테스트 탭 실행)만으로 검증됨이 되려면 시나리오가 전부 확인돼야 한다
 * (evidence.missingScenarios가 비어 있어야 한다, ADR-155). 남은 시나리오가 있으면 통과한 자동 근거는 "작업 중"까지만
 * 올리고, 실패는 그대로 우선한다. 시나리오 자신의 평가에는 missingScenarios가 없으므로 이 조건이 재귀로 걸리지 않는다.
 */
export function computeRequirementStatus(evidence: RequirementEvidence, requirement?: Requirement): RequirementStatus {
  return native.reqCoreStatus(encodeNative(evidence), requirement ? encodeNative(requirement) : null) as RequirementStatus;
}

/**
 * "검증됨"을 만든 증거의 종류. "근거 보기"·"올리기 전 점검" 메시지가 자동(게이트·테스트 탭)·문서 확인·사람 확인을
 * 구분해 보여준다(ADR-103) — computeRequirementStatus와 같은 우선순위(자동 > 문서 확인 > 사람 확인)를 따른다.
 * 검증됨이 아니면 'none'이다.
 */
export function requirementVerificationSource(evidence: RequirementEvidence, requirement?: Requirement): 'test' | 'docs' | 'manual' | 'none' {
  return native.reqCoreVerificationSource(encodeNative(evidence), requirement ? encodeNative(requirement) : null) as 'test' | 'docs' | 'manual' | 'none';
}

/** Devin 스타일 확신 표시. 검증됨=🟢, 작업 중·재확인 필요=🟡(둘 다 "더 봐야 한다"), 그 밖(미착수·실패)=🔴 */
export function requirementConfidence(status: RequirementStatus): '🟢' | '🟡' | '🔴' {
  return native.reqCoreConfidence(status) as '🟢' | '🟡' | '🔴';
}

export interface RequirementCoverage {
  total: number;
  verified: number;
  mustTotal: number;
  mustVerified: number;
  /** "12개 중 9개 검증됨" */
  text: string;
  /** must인데 검증되지 않은 게 있을 때만 있다. 화면이 강조 표시에 쓴다 */
  mustGapText?: string;
  /** 상태가 "재확인 필요"인 요구사항 수(개정 후 아직 새 증거가 없는 것) */
  needsRecheck: number;
  /** needsRecheck가 있을 때만 있다. 화면이 강조 표시에 쓴다 */
  needsRecheckText?: string;
}

export function summarizeCoverage(requirements: readonly Requirement[], statusById: Readonly<Record<string, RequirementStatus>>): RequirementCoverage {
  return decodeNative<RequirementCoverage>(native.reqCoreSummarizeCoverage(encodeNative(requirements), encodeNative(statusById)));
}

// ---------------------------------------------------------------------------
// 대화 입력창 채우기(chat-draft-context.tsx가 채우고, 절대 자동으로 보내지 않는다)
// ---------------------------------------------------------------------------

/** "이 요구사항 작업" 버튼이 채우는 글 */
export function buildRequirementWorkPrefill(requirement: Requirement): string {
  return native.reqCoreWorkPrefill(encodeNative(requirement));
}

/** "전체 계획 세우기" 버튼이 채우는 글. must 요구사항을 순서대로 나열한다(레인을 나눌지는 에이전트가 스스로 정한다) */
export function buildAllMustHavesPrefill(requirements: readonly Requirement[]): string {
  return native.reqCoreAllMustPrefill(encodeNative(requirements));
}

// ---------------------------------------------------------------------------
// 요구사항 스멜 린트(ADR-090): QVscribe류 도구가 잡는 "약한 표현"과 구조적 흠을 결정론적으로 찾는다.
// 모델 호출 없이 문자열만 본다 — 추출 모델이 프롬프트 규칙을 놓쳐도 화면에서 바로 잡아낼 안전망이다.
// ---------------------------------------------------------------------------

export interface RequirementLintWarning {
  /** 기계가 구분하는 코드(테스트·화면이 분기에 쓴다) */
  code: 'weak-word' | 'no-scenario' | 'nfr-missing' | 'multiple-must-statements' | 'not-ears-shaped';
  /** 사람이 읽는 한 줄 설명 */
  message: string;
  /** true면 requirementIsReady를 막는다(반드시 고쳐야 할 흠), false면 권고만 한다 */
  mustFix: boolean;
}

/**
 * 요구사항 하나를 결정론적으로 점검한다: 약한 표현(한국어·영어), 시나리오 없음, nonfunctional인데 NFR 없음,
 * 한 EARS 문장에 "해야 한다"가 여럿(요구사항이 사실 여러 개), EARS 문장이 "…해야 한다" 형태가 아님(권고만).
 */
export function lintRequirement(requirement: Requirement): RequirementLintWarning[] {
  return decodeNative<RequirementLintWarning[]>(native.reqCoreLintRequirement(encodeNative(requirement)));
}

/** must-fix 경고가 하나도 없으면 Ready. 권고성 경고(mustFix: false)는 Ready를 막지 않는다 */
export function requirementIsReady(requirement: Requirement): boolean {
  return native.reqCoreRequirementIsReady(encodeNative(requirement));
}

/** 문서 전체의 "Ready" 배지: 필수(must) 요구사항이 모두 Ready일 때만 켠다(선택·권장 요구사항의 흠은 배지를 막지 않는다) */
export function requirementsReadyBadge(requirements: readonly Requirement[]): boolean {
  return native.reqCoreReadyBadge(encodeNative(requirements));
}

export type RequirementDiffStatus = 'added' | 'changed' | 'unchanged' | 'removed';

export interface RequirementDiffEntry {
  status: RequirementDiffStatus;
  id: string;
  /** added/changed/unchanged일 때의 최종 값(병합 결과 merged에 실제로 들어가는 값과 같다) */
  requirement: Requirement;
  /** changed/removed일 때만 있다 — 이전에 저장돼 있던 값 */
  previous?: Requirement;
}

/** 지금 체크포인트에서 돈 테스트 탭 실행 결과를 테스트 하나하나 단위로, 그 테스트 이름에 붙은 요구사항·시나리오 id별로
 * 펼친 목록(studio의 buildMatrixTestRunRows가 만든다). RequirementEvidence.testRun(목록이 쓰는 집계된 통과·실패 수)과는
 * 결이 달라(매트릭스는 테스트 하나하나를 보여줘야 한다) 따로 둔다 — 한 테스트가 여러 id를 언급하면 id마다 한 행씩 있다 */
export interface MatrixTestRunRow {
  id: string;
  file: string;
  name: string;
  status: 'pass' | 'fail' | 'skip' | 'not-run';
  at: string;
  sha: string;
  shortSha: string;
  /** studio가 test-discovery.ts의 envConditionalReasons를 이어 붙인 추정 사유(없으면 없다). findUnexecutedTests가 읽는다 */
  reason?: string;
}

/** 테스트 이름·경로를 Rust로 보내는 글자로(짝 없는 서로게이트가 U+FFFD로 합쳐지지 않게). 나머지 필드는 그대로 둔다 */
function encodeTestLike<T extends { name: string; file: string }>(test: T): T {
  return { ...test, name: encodeLoneSurrogates(test.name), file: encodeLoneSurrogates(test.file) };
}

function encodeRunRows(rows: readonly MatrixTestRunRow[] | undefined): MatrixTestRunRow[] | undefined {
  return rows?.map(encodeTestLike);
}

/**
 * 요구사항에 시나리오가 있는데, 그 시나리오 id로는 아직 `computeRequirementStatus`가 "검증됨"을 주지 않는 시나리오
 * id만 모은다(다그푸딩 마찰 140). 추적 매트릭스(`buildTraceabilityMatrix`)가 시나리오 행마다 계산하는 것과 같은
 * `buildScenarioEvidence`+`computeRequirementStatus`를 그대로 재사용한다 — 두 곳이 "시나리오가 검증됐다"를
 * 다른 기준으로 매기면 요구사항 카드와 매트릭스가 서로 다른 답을 보여주게 된다.
 * ADR-155: 이 목록은 이제 요구사항 상태에도 쓰인다 — 비어 있지 않으면 테스트·게이트 근거만으로는 검증됨이 아니다.
 * 그래서 "자동 근거로 확인됐는가"만 본다: 사람 확인(요구사항 전체에 대한 것)과 문서 확인은 시나리오 상태를 전부
 * 검증됨으로 만들어 버리므로 시나리오 평가에서 뺀다. 시나리오 평가의 증거에는 missingScenarios가 없어
 * computeRequirementStatus의 새 조건이 재귀로 걸리지 않는다(시나리오에는 하위 시나리오가 없다).
 * 규칙은 Rust(`requirements_trace.rs`, 3단계 3z)가 가진다
 */
export function findUnverifiedScenarioIds(
  requirement: Requirement,
  checkpoints: readonly CheckpointRef[],
  testFiles: readonly ScannedFile[],
  gateChecks: readonly GateCheckResult[],
  testRunRows: readonly MatrixTestRunRow[],
  parentEvidence: RequirementEvidence,
): string[] {
  return JSON.parse(
    native.reqTraceUnverifiedScenarioIds(traceInputJson({ requirement, checkpoints, gateChecks, testRunRows: encodeRunRows(testRunRows), parentEvidence }, testFiles)),
  ) as string[];
}

/**
 * 요구사항 id가 붙은 테스트 중 지금 체크포인트에서 돈 게이트 실행 결과에 하나도 나타나지 않는 것을 찾는다
 * (다그푸딩 마찰 152, BE-commerce R12의 `LiveOrderConcurrencyTest`처럼 `@Tag("integration")`로 기본 test
 * 태스크에서 빠지는 테스트가 발견은 되는데 실행 기록은 전혀 없는 경우).
 * testRunRows는 studio의 `buildMatrixTestRunRows`가 이미 "그 서비스가 지금 체크포인트에서 실제로 돈 실행만"
 * 골라 둔 것(testRunMatchesHead) — 서비스 자체가 안 돌았으면 애초에 이 목록에 들어오지 않는다. 그래서 여기서
 * status가 'not-run'이라는 건 "서비스는 돌았는데 이 테스트만 보고서에 없다"는 뜻이지, "아무것도 안 돌았다"는
 * 뜻이 아니다. 상태는 바꾸지 않는다(`computeRequirementStatus`를 다시 부르지 않는다) — 보여주기만 한다.
 */
export function findUnexecutedTests(requirementId: string, testRunRows: readonly MatrixTestRunRow[]): UnexecutedTestInfo[] {
  return decodeNative<UnexecutedTestInfo[]>(native.reqCoreUnexecutedTests(requirementId, encodeNative(testRunRows)));
}

