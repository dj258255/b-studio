import { describe, expect, it } from 'vitest';
import * as issues from './requirement-issues';

// 옛 TS(#1063 전)가 같은 입력에 낸 값을 JSON으로 박았다. 옛 TS에 돌리면 의도한 차이만 실패해야 한다(이 묶음은 의도한 차이 없음).
// 본문·고정 댓글·라벨·API 경로 허용 목록의 경계를 밟는다(이슈를 만들어 발행하던 쪽의 벡터는 #1560에서 지웠다).
// 인자 `null`은 옛 코드의 `undefined`(JSON에는 undefined가 없다)다. 결과 `{"__undefined":true}`는 `undefined`, `{"__throws":…}`는 던짐이다.
interface Vector { fn: string; args: unknown[]; out: unknown }

const VECTORS: Vector[] = [
  {"fn":"requirementLabelSet","args":[{"kind":"api","priority":"must"},"검증됨"],"out":["b-studio:req","kind:api","priority:must","status:검증됨"]},
  {"fn":"requirementLabelSet","args":[{"kind":"docs","priority":"could"},"진행 중"],"out":["b-studio:req","kind:docs","priority:could","status:진행 중"]},
  {"fn":"buildTrackingIssueBody","args":["P",[]],"out":"`P`의 `docs/requirements.md`에서 자동으로 만든 요구사항 추적 이슈입니다. **파일이 원본입니다** — 이슈를 발행하거나 PR을 만들 때 상태를 다시 씁니다.\n\n| id | 제목 | 종류 | 우선순위 | 상태 | 하위 이슈 |\n| --- | --- | --- | --- | --- | --- |"},
  {"fn":"buildTrackingIssueBody","args":["P",[{"requirement":{"id":"R1","title":"tR1","kind":"api","priority":"must"},"status":"검증됨","issue":5,"checklistOnly":false},{"requirement":{"id":"R2","title":"tR2","kind":"api","priority":"must"},"status":"미검증","checklistOnly":false},{"requirement":{"id":"R3","title":"tR3","kind":"api","priority":"must"},"status":"검증됨","checklistOnly":true},{"requirement":{"id":"R4","title":"tR4","kind":"api","priority":"must"},"status":"미검증","checklistOnly":true}]],"out":"`P`의 `docs/requirements.md`에서 자동으로 만든 요구사항 추적 이슈입니다. **파일이 원본입니다** — 이슈를 발행하거나 PR을 만들 때 상태를 다시 씁니다.\n\n| id | 제목 | 종류 | 우선순위 | 상태 | 하위 이슈 |\n| --- | --- | --- | --- | --- | --- |\n| R1 | tR1 | api | must | 검증됨 | #5 |\n| R2 | tR2 | api | must | 미검증 | - |\n\n### 체크리스트 전용(could·docs — 하위 이슈를 만들지 않습니다)\n- [x] R3. tR3\n- [ ] R4. tR4"},
  {"fn":"buildTrackingIssueBody","args":["P",[{"requirement":{"id":"R1","title":"tR1","kind":"api","priority":"must"},"status":"검증됨","issue":0,"checklistOnly":false}],{"updatedAt":"2026-11-10T00:00:00Z"}],"out":"`P`의 `docs/requirements.md`에서 자동으로 만든 요구사항 추적 이슈입니다. **파일이 원본입니다** — 이슈를 발행하거나 PR을 만들 때 상태를 다시 씁니다. 마지막 갱신: 2026-11-10T00:00:00Z.\n\n| id | 제목 | 종류 | 우선순위 | 상태 | 하위 이슈 |\n| --- | --- | --- | --- | --- | --- |\n| R1 | tR1 | api | must | 검증됨 | #0 |"},
  {"fn":"buildTrackingIssueBody","args":["P",[{"requirement":{"id":"R1","title":"tR1","kind":"api","priority":"must"},"status":"검증됨","issue":5,"checklistOnly":false}],{"updatedAt":""}],"out":"`P`의 `docs/requirements.md`에서 자동으로 만든 요구사항 추적 이슈입니다. **파일이 원본입니다** — 이슈를 발행하거나 PR을 만들 때 상태를 다시 씁니다.\n\n| id | 제목 | 종류 | 우선순위 | 상태 | 하위 이슈 |\n| --- | --- | --- | --- | --- | --- |\n| R1 | tR1 | api | must | 검증됨 | #5 |"},
  {"fn":"buildTrackingIssueBody","args":["P",[{"requirement":{"id":"R3","title":"tR3","kind":"api","priority":"must"},"status":"검증됨","checklistOnly":true}],{}],"out":"`P`의 `docs/requirements.md`에서 자동으로 만든 요구사항 추적 이슈입니다. **파일이 원본입니다** — 이슈를 발행하거나 PR을 만들 때 상태를 다시 씁니다.\n\n| id | 제목 | 종류 | 우선순위 | 상태 | 하위 이슈 |\n| --- | --- | --- | --- | --- | --- |\n\n### 체크리스트 전용(could·docs — 하위 이슈를 만들지 않습니다)\n- [x] R3. tR3"},
  {"fn":"buildStatusComment","args":["R1","검증됨",[{"scenario":"R1.1","test":"t.test.ts","result":"통과","commit":"abc123","gate":"ok"},{"scenario":"R1.2","result":"실패"},{"scenario":"R1.3","test":"","result":"","commit":"","gate":""}]],"out":"<!-- b-studio:req-status id=R1 -->\n**상태: 검증됨**\n\n| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |\n| --- | --- | --- | --- | --- |\n| R1.1 | t.test.ts | 통과 | abc123 | ok |\n| R1.2 | - | 실패 | - | - |\n| R1.3 |  |  |  |  |\n\n이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.\n<!-- /b-studio:req-status -->"},
  {"fn":"buildStatusComment","args":["R1","미검증",[]],"out":"<!-- b-studio:req-status id=R1 -->\n**상태: 미검증**\n\n| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |\n| --- | --- | --- | --- | --- |\n| (근거 없음) | - | - | - | - |\n\n이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.\n<!-- /b-studio:req-status -->"},
  {"fn":"findPinnedStatusComment","args":[[{"body":"x"},{"body":"<!-- b-studio:req-status id=R1 -->\n**상태: 검증됨**\n\n| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |\n| --- | --- | --- | --- | --- |\n| R1.1 | t.test.ts | 통과 | abc123 | ok |\n| R1.2 | - | 실패 | - | - |\n| R1.3 |  |  |  |  |\n\n이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.\n<!-- /b-studio:req-status -->"},{"body":"<!-- b-studio:req-status id=R2 -->\n**상태: 검증됨**\n\n| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |\n| --- | --- | --- | --- | --- |\n| (근거 없음) | - | - | - | - |\n\n이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.\n<!-- /b-studio:req-status -->"}],"R1"],"out":{"body":"<!-- b-studio:req-status id=R1 -->\n**상태: 검증됨**\n\n| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |\n| --- | --- | --- | --- | --- |\n| R1.1 | t.test.ts | 통과 | abc123 | ok |\n| R1.2 | - | 실패 | - | - |\n| R1.3 |  |  |  |  |\n\n이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.\n<!-- /b-studio:req-status -->"}},
  {"fn":"findPinnedStatusComment","args":[[{"body":"x"}],"R1"],"out":{"__undefined":true}},
  {"fn":"findPinnedStatusComment","args":[[{"body":"<!-- b-studio:req-status id=R2 -->\n**상태: 검증됨**\n\n| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |\n| --- | --- | --- | --- | --- |\n| (근거 없음) | - | - | - | - |\n\n이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.\n<!-- /b-studio:req-status -->"},{"body":"<!-- b-studio:req-status id=R1 -->\n**상태: 검증됨**\n\n| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |\n| --- | --- | --- | --- | --- |\n| R1.1 | t.test.ts | 통과 | abc123 | ok |\n| R1.2 | - | 실패 | - | - |\n| R1.3 |  |  |  |  |\n\n이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.\n<!-- /b-studio:req-status -->"}],"R2"],"out":{"body":"<!-- b-studio:req-status id=R2 -->\n**상태: 검증됨**\n\n| 시나리오 | 테스트 | 결과 | 커밋 | 게이트 |\n| --- | --- | --- | --- | --- |\n| (근거 없음) | - | - | - | - |\n\n이 댓글은 jangseung이 자동으로 갱신합니다(새 댓글을 남기지 않고 이 댓글만 고칩니다). 직접 고치지 마세요.\n<!-- /b-studio:req-status -->"}},
  {"fn":"extractRequirementMentions","args":[["요청: [R4] 결제 [R4] [R5]","[R0] [R10] [R1.1] [r2] [R] [R12]",""]],"out":["R4","R5","R10","R12"]},
  {"fn":"extractRequirementMentions","args":[[]],"out":[]},
  {"fn":"buildRequirementsAddendum","args":[[]],"out":""},
  {"fn":"buildRequirementsAddendum","args":[[{"id":"R1","status":"검증됨","issue":5,"rev":2},{"id":"R2","status":"미검증","issue":6},{"id":"R3","status":"검증됨"}]],"out":"\n\nCloses #5\nImplements: R1@rev2\nImplements: R2\nImplements: R3\n\n(`Closes #n`은 이 PR이 기본 브랜치로 열릴 때만 이슈를 자동으로 닫습니다.)"},
  {"fn":"buildRequirementsAddendum","args":[[{"id":"R1","status":"검증됨","issue":5,"rev":2},{"id":"R2","status":"검증됨","issue":0}],{"includeCloses":false}],"out":"\n\nImplements: R1@rev2\nImplements: R2"},
  {"fn":"buildRequirementsAddendum","args":[[{"id":"R1","status":"미검증","issue":5}]],"out":"\n\nImplements: R1"},
  {"fn":"buildRequirementsAddendum","args":[[{"id":"R1","status":"검증됨","issue":5}],{"includeCloses":true}],"out":"\n\nCloses #5\nImplements: R1\n\n(`Closes #n`은 이 PR이 기본 브랜치로 열릴 때만 이슈를 자동으로 닫습니다.)"},
  {"fn":"buildReviewRequirementsContext","args":[[]],"out":""},
  {"fn":"buildReviewRequirementsContext","args":[[{"id":"R1","title":"t"},{"id":"R2","title":"u","scenarios":[]},{"id":"R3","title":"v","scenarios":[{"id":"R3.1","given":"g","when":"w","then":"t"},{"id":"R3.2","given":"g2","when":"w2","then":"t2"}]}]],"out":"[이 PR이 구현하는 요구사항]\n- R1. t\n- R2. u\n- R3. v — Given g When w Then t / Given g2 When w2 Then t2"},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues"],"out":{"__undefined":true}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/42"],"out":{"__undefined":true}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/42/comments"],"out":{"__undefined":true}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/comments/7"],"out":{"__undefined":true}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/42/sub_issues"],"out":{"__undefined":true}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/labels"],"out":{"__undefined":true}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/x"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a//issues"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/c/issues"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/42/comments/extra"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/collaborators"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues\n"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/٣"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/user"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":[""],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/42/sub_issues/1"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/hooks"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/labels/x"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/labels/"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/c/issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos//b/issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": [" /repos/a/b/issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues "], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/v1/repos/a/b/issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues?x=1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/c/issues/1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos//b/issues/1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1/"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": [" /repos/a/b/issues/1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1 "], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/v1/repos/a/b/issues/1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1?x=1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1a"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/-1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/c/issues/1/comments"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos//b/issues/1/comments"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1/comments/"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": [" /repos/a/b/issues/1/comments"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1/comments "], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/v1/repos/a/b/issues/1/comments"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1/comments?x=1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues//comments"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1a/comments"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/-1/comments"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/c/issues/comments/1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos//b/issues/comments/1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/comments/1/"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": [" /repos/a/b/issues/comments/1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/comments/1 "], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/v1/repos/a/b/issues/comments/1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/comments/1?x=1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/comments/"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/comments/1a"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/comments/-1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/c/issues/1/sub_issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos//b/issues/1/sub_issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1/sub_issues/"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": [" /repos/a/b/issues/1/sub_issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1/sub_issues "], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/v1/repos/a/b/issues/1/sub_issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1/sub_issues?x=1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues//sub_issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/1a/sub_issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/issues/-1/sub_issues"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/c/labels"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos//b/labels"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/labels/"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": [" /repos/a/b/labels"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/labels "], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/v1/repos/a/b/labels"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn": "assertAllowedRequirementEndpoint", "args": ["/repos/a/b/labels?x=1"], "out": {"__throws": "RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/42/comments/x"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/comments/7/x"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/42/sub_issues/x"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/42x"],"out":{"__throws":"RequirementEndpointError"}},
  {"fn":"assertAllowedRequirementEndpoint","args":["/repos/a/b/issues/x42"],"out":{"__throws":"RequirementEndpointError"}}
];

function call(fn: string, args: unknown[]): unknown {
  const f = (issues as unknown as Record<string, (...a: unknown[]) => unknown>)[fn]!;
  // 옛 벡터 생성기가 undefined 인자를 JSON으로 쓰며 null이 됐다. 선택 인자(requirementId)만 해당한다
  const fixed = args.map((a, i) => (a === null && fn === 'isStatusComment' && i === 1 ? undefined : a));
  try {
    const out = f(...fixed);
    return out === undefined ? { __undefined: true } : out;
  } catch (error) {
    return { __throws: (error as Error).name };
  }
}

describe('requirement-issues 벡터: 옛 TS가 낸 값과 글자까지 같다', () => {
  it.each(VECTORS.map((v, i) => ({ ...v, title: `${i} ${v.fn}` })))('$title', ({ fn, args, out }) => {
    expect(JSON.stringify(call(fn, args))).toBe(JSON.stringify(out));
  });
});
