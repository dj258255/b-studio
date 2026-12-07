import { describe, expect, it } from 'vitest';
import type { SessionSnapshot } from '@/lib/studio-events';
import { buildAgentOverview, withDeskFacts, type SessionOverviewSource } from './agents-overview';

// #1675: 세션의 브랜치와 바뀐 파일 수가 desk가 읽는 항목까지 닿는가. 모르는 값은 싣지 않는다

function snapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return { id: 's1', projectId: 'orders', projectName: 'orders', workDir: '/tmp/orders', status: 'ready', mode: 'claude-code', running: true, services: [], checkpoints: [], owner: 'kim', ...overrides };
}
const source = (): SessionOverviewSource => ({ snapshot: snapshot(), updatedAt: '2026-12-07T10:00:00Z', recent: [] });
const base = { terminal: () => undefined, costUsd: () => undefined };
const build = (deps: Parameters<typeof withDeskFacts>[1]) => buildAgentOverview({ sessions: withDeskFacts([source()], deps), plans: [], fleets: [] }).items[0]!;

describe('항목의 브랜치와 바뀐 파일 수', () => {
  it('withDeskFacts가 붙이고 항목까지 실린다. 0개도 실린다', () => {
    expect(build({ ...base, branch: () => 'b-studio/orders-s1', pendingFiles: () => 3 })).toMatchObject({ branch: 'b-studio/orders-s1', pendingFiles: 3 });
    expect(build({ ...base, pendingFiles: () => 0 }).pendingFiles).toBe(0);
  });

  it('모르면 싣지 않는다(의존성을 주지 않은 경우 포함)', () => {
    for (const item of [build({ ...base, branch: () => undefined, pendingFiles: () => undefined }), build(base)]) {
      expect('branch' in item).toBe(false);
      expect('pendingFiles' in item).toBe(false);
    }
  });

  it('브랜치 이름의 제어 문자를 거르고, 거른 뒤 빈 글이면 싣지 않는다', () => {
    expect(build({ ...base, branch: () => 'feat/\x1b[31mx\n' }).branch).toBe('feat/x');
    expect('branch' in build({ ...base, branch: () => '\x1b[31m\n' })).toBe(false);
  });

  it('보이기만 한다: 상태·개입 사유·게이트는 표시가 있든 없든 같다', () => {
    const plain = build(base);
    const marked = build({ ...base, branch: () => 'x', pendingFiles: () => 9 });
    expect({ ...marked, branch: undefined, pendingFiles: undefined }).toEqual({ ...plain, branch: undefined, pendingFiles: undefined });
  });
});
