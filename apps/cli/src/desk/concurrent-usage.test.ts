import { describe, expect, it } from 'vitest';
import { CONCURRENT_USAGE_MAX_AGE_MS, concurrentUsage, concurrentUsageOf, concurrentUsageText } from './concurrent-usage';
import { cardLines } from './cards';
import { stripAnsi } from './screen';
import { defaultSprite } from './sprite';
import { DEFAULT_THEME } from './theme';
import type { DeskAccountLimits, DeskItem } from './types';
import { sessionLimits } from './usage';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const item = (id: string, patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id, title: `요청 ${id}`, projectName: 'shop', state: 'working', backend: 'claude-code', lastActivityAt: '2026-12-02T11:59:00Z', ...patch });
const account = (patch: Partial<DeskAccountLimits> & { pct?: number } = {}): DeskAccountLimits => {
  const { pct = 85, ...rest } = patch;
  return {
    id: 'claude-code',
    backend: 'claude-code',
    status: 'warn',
    windows: [{ kind: 'five_hour', usedPercent: pct, resetsAt: '2026-12-02T14:00:00Z' }],
    source: 'statusline',
    fetchedAt: '2026-12-02T11:59:00Z',
    ...rest,
  };
};
const two = [item('a'), item('b')];

describe('concurrentUsage', () => {
  it('문턱 이상이고 동시에 둘 이상 돌면 알린다', () => {
    const found = concurrentUsage(two, [account({ pct: 80 })], NOW).get('claude-code');
    expect(found).toEqual({ accountId: 'claude-code', running: ['a', 'b'], usedPercent: 80, resetsAt: '2026-12-02T14:00:00Z' });
  });

  it('문턱 아래면 알리지 않는다', () => {
    expect(concurrentUsage(two, [account({ pct: 79.9 })], NOW).size).toBe(0);
  });

  it('동시에 하나뿐이면(쉬는 세션·계획·종료된 세션은 세지 않는다) 알리지 않는다', () => {
    const items = [item('a'), item('b', { state: 'idle' }), item('plan:c', { state: 'working' }), item('d', { state: 'stopped' })];
    expect(concurrentUsage(items, [account()], NOW).size).toBe(0);
  });

  it('다른 계정의 세션은 합치지 않는다', () => {
    const items = [item('a'), item('b', { accountId: 'claude-2' })];
    expect(concurrentUsage(items, [account(), account({ id: 'claude-2' })], NOW).size).toBe(0);
  });

  it('사용량을 모르는 계정은 알리지 않는다(지원 안 함·읽지 못함·5시간 창 없음·계정이 목록에 없음)', () => {
    expect(concurrentUsage(two, [account({ status: 'unsupported' })], NOW).size).toBe(0);
    expect(concurrentUsage(two, [account({ status: 'unknown' })], NOW).size).toBe(0);
    expect(concurrentUsage(two, [account({ error: '읽지 못함' })], NOW).size).toBe(0);
    expect(concurrentUsage(two, [account({ windows: [{ kind: 'weekly', usedPercent: 99 }] })], NOW).size).toBe(0);
    expect(concurrentUsage(two, [], NOW).size).toBe(0);
    expect(concurrentUsage([item('a', { backend: undefined }), item('b', { backend: undefined })], [account()], NOW).size).toBe(0);
  });

  it('오래된 값·읽은 시각을 모르는 값·끝난 창은 알리지 않는다', () => {
    expect(concurrentUsage(two, [account({ stale: true })], NOW).size).toBe(0);
    expect(concurrentUsage(two, [account({ fetchedAt: new Date(NOW - CONCURRENT_USAGE_MAX_AGE_MS - 1000).toISOString() })], NOW).size).toBe(0);
    expect(concurrentUsage(two, [account({ fetchedAt: undefined })], NOW).size).toBe(0);
    expect(concurrentUsage(two, [account({ windows: [{ kind: 'five_hour', usedPercent: 90, resetsAt: '2026-12-02T11:00:00Z' }] })], NOW).size).toBe(0);
    expect(concurrentUsage(two, [account({ fetchedAt: new Date(NOW - CONCURRENT_USAGE_MAX_AGE_MS + 1000).toISOString() })], NOW).size).toBe(1);
  });

  it('글에 내부 문서 번호가 없다', () => {
    expect(concurrentUsageText({ running: 2, usedPercent: 85.4 })).toBe('같은 계정에서 2개 세션이 동시에 도는 중이고 5시간 사용량이 85%입니다. 막지는 않으니 한도에 닿기 전에 세션 수를 줄일지 정하세요');
    expect(concurrentUsageText({ running: 2, usedPercent: 85 })).not.toMatch(/ADR/);
  });
});

describe('desk 카드', () => {
  const card = (limits: ReturnType<typeof sessionLimits>[string] | undefined) =>
    cardLines({ item: two[0]!, selected: false, flagged: false, withLimits: true, sprite: defaultSprite('claude-code'), ...(limits ? { limits } : {}) }, 84, DEFAULT_THEME, NOW).map(stripAnsi).join('\n');

  it('알릴 계정의 세션 카드에 한 줄이 보이고, 알릴 것이 없는 계정은 기존 한도 경고만 보인다', () => {
    const limits = sessionLimits(two, [account()], NOW);
    expect(limits.a?.concurrent).toBe(2);
    expect(card(limits.a)).toContain('⚠ 같은 계정 2개 동시 실행 · 5시간 85%');
    const alone = sessionLimits([item('a')], [account()], NOW);
    expect(alone.a?.concurrent).toBeUndefined();
    expect(card(alone.a)).not.toContain('동시 실행');
    expect(card(alone.a)).toContain('⚠ 이 계정 5시간 85%');
  });
});
