/**
 * 요구사항(docs/requirements.md) → GitHub 이슈 발행·동기화(ADR-092).
 *
 * 한 방향(파일 → 이슈)이다: `docs/requirements.md`가 언제나 원본이고, 이슈는 그 내용을 보여 주는 거울이다.
 * 추적 이슈 하나("요구사항: <프로젝트>")와 must·should 요구사항마다 하위 이슈 하나를 만든다(task-plans.ts의
 * `publishPlanIssues`가 작업 계획에 쓰는 "추적 이슈 + 하위 이슈" 패턴을 그대로 재사용했다). could·docs는
 * 추적 이슈의 체크리스트 항목으로만 남는다(하위 이슈를 만들지 않는다).
 *
 * 이 파일은 순수 함수만 담는다(파일 IO·네트워크 없음) — studio의 `apps/studio/lib/server/requirement-issues.ts`가
 * `packages/agent/src/repository.ts`의 이슈 API 호출과 세션 작업 복사본 읽기/쓰기를 맡고, 여기 함수들은
 * 입력(요구사항·원격 이슈 스냅샷)을 받아 "무엇을 할지"(발행 계획)와 "본문에 무엇을 쓸지"만 계산한다.
 *
 * `requirements.ts`의 `Requirement`가 이미 `rev`·`hash`·`ears`·`scenarios`·`nfr`·`trace` 필드를 갖고 있다(ADR-090).
 * 이 모듈은 그 타입을 그대로 쓰지 않고 구조적으로 호환되는 별도 타입(`RequirementForIssues`)을 선언해 두는데,
 * 이유는 결합을 낮추기 위해서다(이슈 발행은 요구사항 추적과 독립적으로 테스트·재사용하고 싶다) — 필드 이름·모양은
 * `Requirement`와 반드시 같아야 한다(예전에 `ears`를 string, `nfr`을 string[]로 잘못 선언해 두었던 적이 있다 —
 * `Requirement`는 `ears: {pattern, statement}`, `nfr: {metric, threshold, condition, method}`다. 모양이 어긋나면
 * 이슈 본문에 EARS·시나리오·NFR이 전부 빠진 채로 발행된다, 버그 리포트 참고).
 *
 * 문안·판정은 Rust(`crates/jangseung-guard/src/requirement_issues.rs`, ADR-191 3단계 3c)가 한다. 여기에는 타입과, 같은 이름·시그니처로 네이티브 모듈을 부르는 얇은 껍데기만 남았다.
 */
import { encodeNative, native } from '@jangseung/sandbox';
import type { Ears, Nfr, RequirementStatus, Scenario } from './requirements';

// ---------------------------------------------------------------------------
// 타입: `Requirement`(requirements.ts)와 같은 모양이되, 결합을 낮추려고 구조적으로만 호환시킨다
// ---------------------------------------------------------------------------

/** 요구사항 ↔ 이슈·다른 요구사항의 관계. requirements.ts의 Trace와 이름을 맞췄다 */
export interface RequirementTrace {
  issue?: number;
  dependsOn?: readonly string[];
  /** 옛 항목을 가리키는 요구사항 id 하나(재추출로 쪼개질 때). requirements.ts의 Trace와 모양을 맞춘다(배열이 아니다) */
  supersedes?: string;
}

/** 마지막으로 이 요구사항을 이슈로 발행했을 때의 기록. requirements.ts의 JSON 블록에 관대하게 얹는 필드다 */
export interface RequirementPublishedRecord {
  issue: number;
  /** requirementContentHash가 그때 계산한 값(우리가 이슈에 쓴 내용의 해시 — "우리가 저장한 해시") */
  hash: string;
  /** ISO 8601 */
  at: string;
}

/**
 * 이 모듈이 다루는 요구사항의 최소 모양. `Requirement`(requirements.ts)와 필드 이름·모양을 반드시 맞춘다.
 * 이 모듈은 그 필드들이 없어도(undefined) 안전하게 동작한다(EARS·시나리오·NFR이 없으면 그 절을 아예 쓰지 않는다).
 */
export interface RequirementForIssues {
  id: string;
  title: string;
  kind: string;
  priority: string;
  acceptance: readonly string[];
  rev?: number;
  hash?: string;
  ears?: Ears;
  scenarios?: readonly Scenario[];
  nfr?: Nfr;
  trace?: RequirementTrace;
  published?: RequirementPublishedRecord;
}

export const REQUIREMENT_LABEL = native.reqIssueLabel();

/** 라벨 집합: b-studio:req, kind:<종류>, priority:<우선순위>, status:<상태>(그대로 한글). 없으면 저장소에 만든다(라벨 생성은 허용된 동작이다) */
export function requirementLabelSet(requirement: Pick<RequirementForIssues, 'kind' | 'priority'>, status: RequirementStatus): string[] {
  return native.reqIssueLabelSet(encodeNative({ kind: requirement.kind, priority: requirement.priority }), status);
}

export interface TrackingRow {
  requirement: Pick<RequirementForIssues, 'id' | 'title' | 'kind' | 'priority'>;
  status: RequirementStatus;
  issue?: number;
  checklistOnly: boolean;
}

/**
 * 추적 이슈 본문: 요구사항마다 표 한 줄(종류·우선순위·상태·하위 이슈 링크) + could·docs만 담는 체크리스트 절.
 * `updatedAt`을 주면 첫 줄에 마지막 갱신 시각을 적는다
 */
export function buildTrackingIssueBody(projectName: string, rows: readonly TrackingRow[], options: { updatedAt?: string } = {}): string {
  return native.reqIssueBuildTrackingBody(projectName, encodeNative(rows), options.updatedAt);
}

export interface RequirementEvidenceRow {
  scenario: string;
  test?: string;
  result: string;
  commit?: string;
  gate?: string;
}

/** 하위 이슈에 고정할 상태 댓글 본문(표: 시나리오 | 테스트 | 결과 | 커밋 | 게이트). 매번 이 댓글을 통째로 다시 만들어 편집한다 */
export function buildStatusComment(requirementId: string, status: RequirementStatus, rows: readonly RequirementEvidenceRow[]): string {
  return native.reqIssueBuildStatusComment(requirementId, status, encodeNative(rows));
}

/** 댓글 목록에서 이 요구사항의 고정 상태 댓글을 찾는다(없으면 새로 만든다 — studio orchestrator가 처리) */
export function findPinnedStatusComment<T extends { body: string }>(comments: readonly T[], requirementId: string): T | undefined {
  // `RegExp.test(body)`가 본문을 문자열로 바꾸던 것(undefined → "undefined")과 같게 넘긴다
  const position = native.reqIssueFindPinnedStatusComment(
    comments.map((comment) => String(comment.body)),
    requirementId,
  );
  return position < 0 ? undefined : comments[position];
}

export interface ImplementedRequirementRef {
  id: string;
  rev?: number;
  issue?: number;
  status: RequirementStatus;
}

/** 세션 커밋 제목("요청: [R4] …" 등)에서 "[R4]" 형태로 언급된 요구사항 id를 순서대로, 중복 없이 뽑는다 */
export function extractRequirementMentions(texts: readonly string[]): string[] {
  return native.reqIssueExtractMentions([...texts]);
}

/**
 * PR 본문에 덧붙일 절을 만든다: 검증됨 + 이슈가 있는 요구사항만 `Closes #n`(병합되면 자동으로 닫는다),
 * 구현한 요구사항 전부 `Implements: Rn`(또는 `Rn@revN`).
 *
 * `includeCloses: false`를 주면 `Implements:` 줄만 돌려준다 — 같은 이슈 번호를 본문 맨 위에서 이미 `Closes #n`으로 적었을 때 중복을 막는다
 */
export function buildRequirementsAddendum(refs: readonly ImplementedRequirementRef[], options: { includeCloses?: boolean } = {}): string {
  return native.reqIssueBuildAddendum(encodeNative(refs), Boolean(options.includeCloses ?? true));
}

/** AI 리뷰 라운드 프롬프트에 덧붙일 압축 목록: 이 PR이 구현한 요구사항의 제목·시나리오 */
export function buildReviewRequirementsContext(entries: readonly Pick<RequirementForIssues, 'id' | 'title' | 'scenarios'>[]): string {
  return native.reqIssueBuildReviewContext(encodeNative(entries.map((entry) => ({ id: entry.id, title: entry.title, scenarios: entry.scenarios }))));
}

export class RequirementEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequirementEndpointError';
  }
}

/** repository.ts의 이슈·라벨·댓글 호출이 실제로 fetch하기 직전에 부른다. 허용 목록(이슈·하위 이슈·댓글·라벨, owner/repo 뒤부터) 밖이면 네트워크를 타지 않고 던진다 */
export function assertAllowedRequirementEndpoint(pathname: string): void {
  if (!native.reqIssueIsAllowedEndpoint(pathname)) {
    throw new RequirementEndpointError(`요구사항 발행기가 허용되지 않은 API 경로를 부르려 했습니다(협업자·권한·설정·웹훅 등은 절대 부르지 않습니다): ${pathname}`);
  }
}
