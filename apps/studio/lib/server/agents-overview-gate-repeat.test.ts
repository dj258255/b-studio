import { describe, expect, it } from 'vitest';
import type { SessionSnapshot } from '@/lib/studio-events';
import { buildAgentOverview, withDeskFacts, type SessionOverviewSource } from './agents-overview';

// 같은 게이트 실패가 되풀이되는 중이라는 표시(#1568)가 desk·`studio status`가 읽는 항목까지 닿는가

function snapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return { id: 's1', projectId: 'orders', projectName: 'orders', workDir: '/tmp/orders', status: 'ready', mode: 'claude-code', running: true, services: [], checkpoints: [], owner: 'kim', ...overrides };
}
const source = (): SessionOverviewSource => ({ snapshot: snapshot(), updatedAt: '2026-12-02T10:00:00Z', recent: [] });
const base = { terminal: () => undefined, costUsd: () => undefined };

describe('같은 게이트 실패의 되풀이 표시', () => {
  it('withDeskFacts가 붙이고 항목까지 실린다', () => {
    const sessions = withDeskFacts([source()], { ...base, gateRepeat: (id) => (id === 's1' ? { count: 2, checks: 'test/unit' } : undefined) });
    expect(sessions[0]!.gateRepeat).toEqual({ count: 2, checks: 'test/unit' });
    const { items } = buildAgentOverview({ sessions, plans: [], fleets: [] });
    expect(items[0]!.gateRepeat).toEqual({ count: 2, checks: 'test/unit' });
  });

  it('없으면 붙이지 않는다(의존성을 주지 않은 경우 포함)', () => {
    const none = withDeskFacts([source()], { ...base, gateRepeat: () => undefined });
    expect('gateRepeat' in none[0]!).toBe(false);
    const absent = withDeskFacts([source()], base);
    expect('gateRepeat' in absent[0]!).toBe(false);
    expect('gateRepeat' in buildAgentOverview({ sessions: absent, plans: [], fleets: [] }).items[0]!).toBe(false);
  });

  it('알림만이다: 같은 세션의 상태·개입 사유·게이트 상태는 표시가 있든 없든 같다', () => {
    const plain = buildAgentOverview({ sessions: withDeskFacts([source()], base), plans: [], fleets: [] }).items[0]!;
    const marked = buildAgentOverview({ sessions: withDeskFacts([source()], { ...base, gateRepeat: () => ({ count: 3, checks: 'test/unit' }) }), plans: [], fleets: [] }).items[0]!;
    expect({ ...marked, gateRepeat: undefined }).toEqual({ ...plain, gateRepeat: undefined });
  });
});
