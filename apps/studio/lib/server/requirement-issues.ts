/**
 * 요구사항(docs/requirements.md) → GitHub 이슈 상태 동기화 orchestrator(ADR-092).
 *
 * 순수 계산(본문·고정 댓글·라벨)은 `@jangseung/agent`의 `requirement-issues.ts`가 맡는다. 이 파일은 그 계산을 원격에 실제로 쓰고
 * (`updateIssue`·`postComment`·`updateComment`), 발행 기록(어떤 요구사항이 몇 번 이슈인지)을 세션 작업 복사본의 사이드카 파일에서 읽는다.
 * 이슈를 새로 만들어 발행하던 코드는 웹 화면과 함께 쓸 곳이 없어 지웠다(#1560). 사이드카는 옛 버전이 남긴 파일을 읽기만 한다.
 *
 * **세션(`sessions.ts`)을 import하지 않는다.** 이 모듈의 함수는 전부 `RequirementIssuesContext`(원격·토큰·
 * 프로젝트 루트)와 순수 데이터(요구사항·상태)만 받는다 — `sessions.ts`가 이 모듈을 부르는 쪽(task-plans.ts가
 * sessions.ts를 부르는 것과 같은 방향)이라, 반대 방향으로 순환 참조가 생기지 않는다.
 *
 * **`docs/requirements.md`를 고치지 않는다.** 발행 기록(이슈 번호·rev·발행 해시)은 별도 파일 `docs/requirements.issues.json`에 있다.
 */
import { buildStatusComment, buildTrackingIssueBody, findPinnedStatusComment, listIssueComments, postComment, REQUIREMENT_LABEL, requirementLabelSet, updateComment, updateIssue, Workspace, type GateCheckResult, type Requirement, type RemoteLocation, type RequirementStatus, type TestMatch } from '@jangseung/agent';

export const REQUIREMENT_ISSUES_FILE = 'docs/requirements.issues.json';

export interface RequirementIssuesContext {
  root: string;
  remote: RemoteLocation;
  token: string;
  projectName: string;
}

interface StoredRecord {
  issue: number;
  rev: number;
  publishedHash: string;
  publishedAt: string;
}

interface StoredFile {
  tracking?: { issue: number; url: string };
  byId: Record<string, StoredRecord>;
}

async function loadStore(root: string): Promise<StoredFile> {
  try {
    const raw = await new Workspace(root).read(REQUIREMENT_ISSUES_FILE);
    const parsed = JSON.parse(raw) as Partial<StoredFile>;
    return { tracking: parsed.tracking, byId: parsed.byId ?? {} };
  } catch {
    return { byId: {} };
  }
}

function isChecklistOnly(requirement: Pick<Requirement, 'kind' | 'priority'>): boolean {
  return requirement.priority === 'could' || requirement.kind === 'docs';
}

export interface TrackingIssueRefreshResult {
  /** 이미 발행한 추적 이슈가 있어 본문을 실제로 다시 썼는가. 한 번도 "이슈로 발행"을 하지 않았으면 false(조용히 건너뛴다 — PR
   * 만들기가 추적 이슈를 새로 만들지는 않는다, 그건 "이슈로 발행" 버튼의 몫이다) */
  updated: boolean;
  issue?: number;
}

/**
 * PR을 실제로 만들 때(exportSession) 추적 이슈 본문의 표를 지금 요구사항 상태로 다시 쓴다(버그 리포트: 발행 때
 * 만든 표가 "주기적으로 갱신"된다는 문구와 달리, 실제로 그 표를 다시 쓰는 경로가 없어 발행 당시 상태로 멈춰 있었다).
 * 하위 이슈는 건드리지 않는다(만들거나 라벨을 바꾸지 않는다 — 그건 "이슈로 발행"·`syncSessionRequirementIssueStatus`의
 * 몫이다). 이슈가 닫혀 있어도 다시 열지 않는다(updateIssue에 state를 주지 않는다 — 본문만 고친다).
 */
export async function refreshTrackingIssueBody(
  ctx: RequirementIssuesContext,
  requirements: readonly Requirement[],
  statusById: Readonly<Record<string, RequirementStatus>>,
): Promise<TrackingIssueRefreshResult> {
  const store = await loadStore(ctx.root);
  if (!store.tracking) return { updated: false };
  const rows = requirements.map((requirement) => ({
    requirement,
    status: statusById[requirement.id] ?? ('미착수' as RequirementStatus),
    issue: store.byId[requirement.id]?.issue,
    checklistOnly: isChecklistOnly(requirement),
  }));
  const trackingBody = buildTrackingIssueBody(ctx.projectName, rows, { updatedAt: new Date().toISOString() });
  await updateIssue(ctx.remote, store.tracking.issue, { body: trackingBody, labels: [REQUIREMENT_LABEL] }, { token: ctx.token });
  return { updated: true, issue: store.tracking.issue };
}

export interface RequirementSyncEvidence {
  id: string;
  kind: string;
  priority: string;
  status: RequirementStatus;
  checkpoints: ReadonlyArray<{ shortSha: string }>;
  tests: ReadonlyArray<TestMatch>;
  gateChecks: ReadonlyArray<GateCheckResult>;
}

function evidenceRows(evidence: RequirementSyncEvidence): Array<{ scenario: string; test?: string; result: string; commit?: string; gate?: string }> {
  const commit = evidence.checkpoints[0]?.shortSha;
  const gate = evidence.gateChecks.map((check) => `${check.name}(${check.ok ? '통과' : '실패'})`).join(', ') || undefined;
  if (evidence.tests.length === 0) return [{ scenario: '(테스트 없음)', result: evidence.status, commit, gate }];
  return evidence.tests.map((test) => ({ scenario: test.name, test: test.file, result: evidence.status, commit, gate }));
}

/**
 * 체크포인트 뒤 백그라운드 이슈 상태 반영이 실패했을 때 대화에 남길 글(#813). 예전에는 오류 목록과 예외를 모두 버려 GitHub
 * 이슈 상태가 조용히 어긋났다. 실패 사유는 세 개까지 적는다
 */
export function issueSyncFailureNotice(details: readonly string[]): string {
  const shown = details.slice(0, 3).join('; ');
  const rest = details.length > 3 ? ` 외 ${details.length - 3}건` : '';
  return `요구사항 이슈 상태를 GitHub에 반영하지 못했습니다. 다음 체크포인트 때 다시 시도합니다: ${shown}${rest}`;
}

export interface RequirementSyncResult {
  updated: string[];
  errors: Array<{ id: string; message: string }>;
}

/**
 * 발행된 하위 이슈마다 상태를 반영한다: 고정 댓글(시나리오·테스트·결과·커밋·게이트 표)을 편집하고 상태 라벨을 바꾼다.
 * `prMerged`가 참이면(이 세션의 PR이 병합됐다는 뜻 — 호출하는 쪽이 판단해 넘긴다) 검증됨인 요구사항의 하위 이슈를 닫는다.
 * 그 밖에는 이슈를 닫지 않는다("검증됨 + PR 병합" 둘 다 확인됐을 때만 닫는다 — `Closes #n`은 기본 브랜치 병합에서만 동작하므로
 * 이 함수가 그 조건을 한 번 더 확인하는 안전망이다).
 */
export async function syncRequirementIssueStatus(ctx: RequirementIssuesContext, evidences: readonly RequirementSyncEvidence[], { prMerged = false }: { prMerged?: boolean } = {}): Promise<RequirementSyncResult> {
  const store = await loadStore(ctx.root);
  const updated: string[] = [];
  const errors: Array<{ id: string; message: string }> = [];

  for (const evidence of evidences) {
    const record = store.byId[evidence.id];
    if (!record) continue;
    try {
      const comments = await listIssueComments(ctx.remote, record.issue, { token: ctx.token });
      const body = buildStatusComment(evidence.id, evidence.status, evidenceRows(evidence));
      const pinned = findPinnedStatusComment(comments, evidence.id);
      if (pinned) {
        if (pinned.body !== body) await updateComment(ctx.remote, pinned.id, body, { token: ctx.token });
      } else {
        await postComment(ctx.remote, record.issue, body, { token: ctx.token });
      }
      await updateIssue(ctx.remote, record.issue, { labels: requirementLabelSet(evidence, evidence.status) }, { token: ctx.token });
      if (prMerged && evidence.status === '검증됨') {
        await updateIssue(ctx.remote, record.issue, { state: 'closed' }, { token: ctx.token });
      }
      updated.push(evidence.id);
    } catch (error) {
      errors.push({ id: evidence.id, message: describe(error) });
    }
  }
  return { updated, errors };
}

/**
 * 요구사항 id마다 발행된 하위 이슈 번호를 찾는다(발행되지 않았으면 빠진다). 사이드카 파일만 읽어(원격·토큰 없이도 동작한다)
 * PR 본문의 `Closes #n`·AI 리뷰 문맥·"이 요구사항 작업" 프리필 조립에 쓴다.
 */
export async function publishedIssueNumbers(root: string, ids: readonly string[]): Promise<Record<string, number>> {
  const store = await loadStore(root);
  const result: Record<string, number> = {};
  for (const id of ids) {
    const issue = store.byId[id]?.issue;
    if (issue !== undefined) result[id] = issue;
  }
  return result;
}

/** 이 프로젝트가 발행한 요구사항 추적 이슈(사이드카의 tracking 필드). 없으면(아직 발행하지 않았으면) undefined */
export async function publishedTrackingIssue(root: string): Promise<{ issue: number; url: string } | undefined> {
  const store = await loadStore(root);
  return store.tracking;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
