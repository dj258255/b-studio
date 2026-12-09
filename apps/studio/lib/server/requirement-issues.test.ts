import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  updateIssue: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  listIssueComments: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []),
  updateComment: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  postComment: vi.fn<(...args: unknown[]) => Promise<{ url?: string }>>(async () => ({})),
}));

vi.mock('@jangseung/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/agent')>();
  return {
    ...actual,
    updateIssue: spies.updateIssue,
    listIssueComments: spies.listIssueComments,
    updateComment: spies.updateComment,
    postComment: spies.postComment,
  };
});

import { parseRemote, Workspace, type Requirement } from '@jangseung/agent';
import {
  publishedTrackingIssue,
  refreshTrackingIssueBody,
  syncRequirementIssueStatus,
  type RequirementIssuesContext,
  issueSyncFailureNotice,
  REQUIREMENT_ISSUES_FILE,
} from './requirement-issues';

const remote = parseRemote('git@github.com:acme/orders.git', {});

function req(overrides: Partial<Requirement> = {}): Requirement {
  return { id: 'R1', title: '로그인 API', kind: 'api', priority: 'must', acceptance: ['이메일·비밀번호로 로그인한다'], ...overrides };
}

/** 발행 기록 사이드카(이슈로 발행하던 코드는 지웠다 — 옛 버전이 남긴 파일을 그대로 흉내 낸다) */
async function seedPublished(byId: Record<string, number>, tracking?: { issue: number; url: string }): Promise<void> {
  const stored = { ...(tracking ? { tracking } : {}), byId: Object.fromEntries(Object.entries(byId).map(([id, issue]) => [id, { issue, rev: 1, publishedHash: 'h', publishedAt: '2026-01-01T00:00:00.000Z' }])) };
  await new Workspace(root).write(REQUIREMENT_ISSUES_FILE, JSON.stringify(stored));
}

let root: string;
let ctx: RequirementIssuesContext;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'b-studio-req-issues-'));
  ctx = { root, remote, token: 'ghp_test', projectName: 'orders' };
  spies.updateIssue.mockReset().mockResolvedValue(undefined);
  spies.listIssueComments.mockReset().mockResolvedValue([]);
  spies.updateComment.mockReset().mockResolvedValue(undefined);
  spies.postComment.mockReset().mockResolvedValue({});
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('refreshTrackingIssueBody(PR을 만들 때 추적 이슈 본문을 지금 상태로 다시 쓴다)', () => {
  it('한 번도 "이슈로 발행"을 한 적이 없으면(추적 이슈가 없으면) 아무것도 쓰지 않는다', async () => {
    const result = await refreshTrackingIssueBody(ctx, [req()], { R1: '검증됨' });
    expect(result).toEqual({ updated: false });
    expect(spies.updateIssue).not.toHaveBeenCalled();
  });

  it('발행한 뒤에는 추적 이슈 본문 표를 지금 요구사항 상태로 다시 쓴다', async () => {
    await seedPublished({ R1: 10 }, { issue: 1, url: 'https://github.com/acme/orders/issues/1' });

    spies.updateIssue.mockClear();
    const result = await refreshTrackingIssueBody(ctx, [req()], { R1: '검증됨' }); // PR을 만들 때는 "검증됨"

    expect(result).toEqual({ updated: true, issue: 1 });
    expect(spies.updateIssue).toHaveBeenCalledOnce();
    const [remoteArg, issueNumber, input] = spies.updateIssue.mock.calls[0]!;
    expect(remoteArg).toBe(remote);
    expect(issueNumber).toBe(1);
    expect((input as { body: string }).body).toContain('검증됨');
    expect((input as { body: string }).body).toContain('#10'); // 하위 이슈 링크도 그대로 들어간다
  });

  it('추적 이슈가 닫혀 있어도 본문만 고치고 다시 열지 않는다(state를 주지 않는다)', async () => {
    await seedPublished({ R1: 10 }, { issue: 1, url: 'https://github.com/acme/orders/issues/1' });

    spies.updateIssue.mockClear();
    await refreshTrackingIssueBody(ctx, [req()], { R1: '검증됨' });

    const input = spies.updateIssue.mock.calls[0]![2] as Record<string, unknown>;
    expect(input).not.toHaveProperty('state');
  });

  it('본문 첫 줄이 "주기적으로 갱신"이 아니라 발행·PR 만들기 때 갱신한다는 사실과 마지막 갱신 시각을 말한다', async () => {
    await seedPublished({ R1: 10 }, { issue: 1, url: 'https://github.com/acme/orders/issues/1' });

    spies.updateIssue.mockClear();
    await refreshTrackingIssueBody(ctx, [req()], { R1: '검증됨' });

    const body = (spies.updateIssue.mock.calls[0]![2] as { body: string }).body;
    expect(body).not.toContain('주기적으로');
    expect(body).toContain('이슈를 발행하거나 PR을 만들 때 상태를 다시 씁니다');
    expect(body).toMatch(/마지막 갱신: \d{4}-\d{2}-\d{2}T/);
  });
});

describe('publishedTrackingIssue(56번 버그: PR 본문에서 추적 이슈를 가리킨다)', () => {
  it('발행하지 않았으면 undefined다', async () => {
    expect(await publishedTrackingIssue(root)).toBeUndefined();
  });

  it('발행한 뒤에는 사이드카에 남긴 추적 이슈를 돌려준다', async () => {
    await seedPublished({ R1: 201 }, { issue: 1, url: 'https://github.com/acme/orders/issues/1' });

    expect(await publishedTrackingIssue(root)).toEqual({ issue: 1, url: 'https://github.com/acme/orders/issues/1' });
  });
});

describe('syncRequirementIssueStatus', () => {
  it('고정 댓글이 없으면 새로 달고, 있으면 편집만 한다(새 댓글을 남기지 않는다)', async () => {
    await seedPublished({ R1: 10 }, { issue: 1, url: 'https://github.com/acme/orders/issues/1' });

    const evidence = { id: 'R1', kind: 'api', priority: 'must', status: '검증됨' as const, checkpoints: [{ shortSha: 'abc1234' }], tests: [{ file: 'a.test.ts', name: 'it R1 로그인' }], gateChecks: [{ name: 'test', ok: true }] };

    spies.listIssueComments.mockResolvedValueOnce([]);
    const first = await syncRequirementIssueStatus(ctx, [evidence]);
    expect(first.updated).toEqual(['R1']);
    expect(spies.postComment).toHaveBeenCalledOnce();
    const posted = spies.postComment.mock.calls[0]![2] as string;
    expect(posted).toContain('it R1 로그인');

    spies.listIssueComments.mockResolvedValueOnce([{ id: 55, body: posted }]);
    const second = await syncRequirementIssueStatus(ctx, [evidence]);
    expect(second.updated).toEqual(['R1']);
    expect(spies.updateComment).not.toHaveBeenCalled(); // 내용이 그대로면 편집도 하지 않는다
    expect(spies.postComment).toHaveBeenCalledOnce(); // 여전히 처음 한 번만
  });

  it('prMerged면 검증됨 요구사항의 이슈를 닫는다', async () => {
    await seedPublished({ R1: 10 }, { issue: 1, url: 'https://github.com/acme/orders/issues/1' });

    const evidence = { id: 'R1', kind: 'api', priority: 'must', status: '검증됨' as const, checkpoints: [], tests: [], gateChecks: [] };
    await syncRequirementIssueStatus(ctx, [evidence], { prMerged: true });
    expect(spies.updateIssue).toHaveBeenCalledWith(remote, 10, { state: 'closed' }, expect.anything());
  });

  it('prMerged가 아니면 닫지 않는다', async () => {
    await seedPublished({ R1: 10 }, { issue: 1, url: 'https://github.com/acme/orders/issues/1' });
    spies.updateIssue.mockClear();

    const evidence = { id: 'R1', kind: 'api', priority: 'must', status: '검증됨' as const, checkpoints: [], tests: [], gateChecks: [] };
    await syncRequirementIssueStatus(ctx, [evidence]);
    expect(spies.updateIssue).not.toHaveBeenCalledWith(remote, 10, { state: 'closed' }, expect.anything());
  });

  it('발행되지 않은 요구사항은 건너뛴다', async () => {
    const evidence = { id: 'R9', kind: 'api', priority: 'must', status: '미착수' as const, checkpoints: [], tests: [], gateChecks: [] };
    const result = await syncRequirementIssueStatus(ctx, [evidence]);
    expect(result).toEqual({ updated: [], errors: [] });
  });
});

describe('issueSyncFailureNotice (#813)', () => {
  it('실패 사유를 세 개까지 적고 나머지는 건수로 알린다', () => {
    expect(issueSyncFailureNotice(['REQ-1: 401 Bad credentials'])).toBe('요구사항 이슈 상태를 GitHub에 반영하지 못했습니다. 다음 체크포인트 때 다시 시도합니다: REQ-1: 401 Bad credentials');
    expect(issueSyncFailureNotice(['a', 'b', 'c', 'd', 'e'])).toMatch(/: a; b; c 외 2건$/);
  });
});
