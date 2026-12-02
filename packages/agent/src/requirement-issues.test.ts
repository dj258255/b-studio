import { describe, expect, it } from 'vitest';
import { assertAllowedRequirementEndpoint, buildRequirementsAddendum, buildReviewRequirementsContext, buildStatusComment, buildTrackingIssueBody, extractRequirementMentions, requirementLabelSet, RequirementEndpointError, type RequirementForIssues } from './requirement-issues';

function req(overrides: Partial<RequirementForIssues> = {}): RequirementForIssues {
  return { id: 'R1', title: '로그인 API', kind: 'api', priority: 'must', acceptance: ['이메일·비밀번호로 로그인한다', '실패하면 401을 준다'], ...overrides };
}

describe('라벨 집합', () => {
  it('b-studio:req, kind, priority, status 네 개를 만든다', () => {
    expect(requirementLabelSet(req({ kind: 'ui', priority: 'should' }), '작업 중')).toEqual(['b-studio:req', 'kind:ui', 'priority:should', 'status:작업 중']);
  });
});

describe('추적 이슈 본문', () => {
  it('표에는 하위 이슈가 있는 요구사항만, 체크리스트에는 could·docs만 담는다', () => {
    const body = buildTrackingIssueBody('orders', [
      { requirement: { id: 'R1', title: '로그인', kind: 'api', priority: 'must' }, status: '검증됨', issue: 10, checklistOnly: false },
      { requirement: { id: 'R2', title: '로고 바꾸기', kind: 'ui', priority: 'could' }, status: '미착수', checklistOnly: true },
    ]);
    expect(body).toContain('| R1 | 로그인 | api | must | 검증됨 | #10 |');
    expect(body).not.toContain('| R2 |');
    expect(body).toContain('- [ ] R2. 로고 바꾸기');
  });

  it('검증된 체크리스트 항목은 체크 표시가 붙는다', () => {
    const body = buildTrackingIssueBody('orders', [{ requirement: { id: 'R3', title: 'README', kind: 'docs', priority: 'must' }, status: '검증됨', checklistOnly: true }]);
    expect(body).toContain('- [x] R3. README');
  });

  it('첫 줄은 "주기적으로 갱신"이 아니라 이슈 발행·PR 만들기 때 갱신한다고 말한다(버그 리포트 — 실제로 다시 쓰는 경로가 없었다)', () => {
    const body = buildTrackingIssueBody('orders', []);
    expect(body).not.toContain('주기적으로');
    expect(body).toContain('이슈를 발행하거나 PR을 만들 때 상태를 다시 씁니다');
  });

  it('updatedAt을 주면 마지막 갱신 시각을 첫 줄에 적는다(안 주면 적지 않는다)', () => {
    const withTimestamp = buildTrackingIssueBody('orders', [], { updatedAt: '2026-10-06T09:00:00.000Z' });
    expect(withTimestamp).toContain('마지막 갱신: 2026-10-06T09:00:00.000Z');

    const withoutTimestamp = buildTrackingIssueBody('orders', []);
    expect(withoutTimestamp).not.toContain('마지막 갱신');
  });
});

describe('상태 반영 고정 댓글', () => {
  it('근거가 없으면 빈 줄로 대신한다', () => {
    expect(buildStatusComment('R1', '미착수', [])).toContain('| (근거 없음) | - | - | - | - |');
  });
});

describe('PR 본문 조립', () => {
  it('검증됨 + 이슈 있는 요구사항만 Closes를, 전부 Implements를 단다', () => {
    const addendum = buildRequirementsAddendum([
      { id: 'R1', rev: 2, issue: 10, status: '검증됨' },
      { id: 'R2', issue: 11, status: '작업 중' },
    ]);
    expect(addendum).toContain('Closes #10');
    expect(addendum).not.toContain('Closes #11');
    expect(addendum).toContain('Implements: R1@rev2');
    expect(addendum).toContain('Implements: R2');
    expect(addendum).toContain('기본 브랜치로 열릴 때만');
  });

  it('요구사항이 없으면 빈 문자열', () => {
    expect(buildRequirementsAddendum([])).toBe('');
  });

  it('includeCloses: false면 Implements 줄만 돌려준다(Closes는 다른 곳에서 이미 적었을 때 중복을 막는다)', () => {
    const addendum = buildRequirementsAddendum(
      [
        { id: 'R1', rev: 2, issue: 10, status: '검증됨' },
        { id: 'R2', issue: 11, status: '검증됨' },
      ],
      { includeCloses: false },
    );
    expect(addendum).not.toContain('Closes');
    expect(addendum).toContain('Implements: R1@rev2');
    expect(addendum).toContain('Implements: R2');
  });

  it('커밋 제목에서 [R4] 형태의 언급을 순서대로, 중복 없이 뽑는다', () => {
    expect(extractRequirementMentions(['요청: [R4] 로그인', '요청: [R2] 목록', '요청: [R4] 로그인 보완'])).toEqual(['R4', 'R2']);
  });

  it('AI 리뷰 문맥에 요구사항 제목·시나리오를 압축해 담는다', () => {
    const context = buildReviewRequirementsContext([{ id: 'R1', title: '로그인', scenarios: [{ id: 'R1.1', given: 'a', when: 'b', then: 'c' }] }]);
    expect(context).toContain('R1. 로그인');
    expect(context).toContain('Given a When b Then c');
  });
});

describe('API 경로 화이트리스트', () => {
  it('이슈·하위 이슈·댓글·라벨 경로는 통과한다', () => {
    for (const path of [
      '/repos/acme/orders/issues',
      '/repos/acme/orders/issues/42',
      '/repos/acme/orders/issues/42/comments',
      '/repos/acme/orders/issues/comments/9001',
      '/repos/acme/orders/issues/42/sub_issues',
      '/repos/acme/orders/labels',
    ]) {
      expect(() => assertAllowedRequirementEndpoint(path)).not.toThrow();
    }
  });

  it('협업자·권한·설정·웹훅·브랜치 보호 경로는 절대 허용하지 않는다', () => {
    for (const path of [
      '/repos/acme/orders/collaborators/bob',
      '/repos/acme/orders/collaborators/bob/permission',
      '/repos/acme/orders',
      '/repos/acme/orders/hooks',
      '/repos/acme/orders/branches/main/protection',
      '/orgs/acme/members',
      '/user',
    ]) {
      expect(() => assertAllowedRequirementEndpoint(path)).toThrow(RequirementEndpointError);
    }
  });

  it('화이트리스트 패턴 자체가 owner/repo 밖으로 새지 않는다(슬래시가 더 있으면 거부)', () => {
    expect(() => assertAllowedRequirementEndpoint('/repos/acme/orders/issues/42/comments/extra')).toThrow(RequirementEndpointError);
  });
});

