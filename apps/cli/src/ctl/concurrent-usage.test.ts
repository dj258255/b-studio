import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StudioClient } from '../desk/client';
import { concurrentUsage } from '../desk/concurrent-usage';
import type { DeskAccountLimits, DeskItem } from '../desk/types';
import { concurrentEvents } from './commands';
import { ctlMain } from './main';
import { FAKE_TOKEN, FakeStudio } from './fake-studio';

// 같은 계정의 동시 세션이 구독 사용량 문턱을 넘었다는 알림(#1579)이 `studio status`·`events`에 보인다

const accountAt = (pct: number, patch: Partial<DeskAccountLimits> = {}): DeskAccountLimits => ({
  id: 'claude-code',
  backend: 'claude-code',
  status: 'warn',
  windows: [{ kind: 'five_hour', usedPercent: pct, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }],
  source: 'statusline',
  fetchedAt: new Date().toISOString(),
  ...patch,
});
const item = (id: string, patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id, title: 't', projectName: 'p', state: 'working', backend: 'claude-code', lastActivityAt: '2026-12-02T11:59:00Z', ...patch });

let studio: FakeStudio;
beforeEach(async () => {
  studio = new FakeStudio();
  await studio.start();
});
afterEach(async () => {
  await studio.close();
});

async function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await ctlMain(args, {
    env: {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    timing: { enterGapMs: 10, confirmPollMs: 40, confirmMs: 500, settleMs: 120, keyGapMs: 5, readSettleMs: 60, watch: { pollMs: 50, retryMs: 20 } },
    connect: async () => new StudioClient({ origin: `http://127.0.0.1:${studio.port}`, token: FAKE_TOKEN }),
  });
  return { code, out, err };
}

describe('status', () => {
  it('알릴 때 사람용 줄과 JSON 필드가 있고 확인 필요 건수에는 들지 않는다', async () => {
    studio.limitAccounts = [accountAt(90)];
    const session = studio.addSession({ state: 'working' });
    studio.addSession({ state: 'working' });
    const text = (await run(['status', session.item.id])).out.join('\n');
    expect(text).toContain('사용량 알림: 같은 계정에서 2개 세션이 동시에 도는 중이고 5시간 사용량이 90%입니다');
    expect(text).toContain('확인 필요 없음');
    const json = JSON.parse((await run(['status', session.item.id, '--json'])).out[0]!);
    expect(json.concurrentUsage).toEqual({ account: 'claude-code', running: 2, usedPercent: 90, resetsAt: expect.any(String) });
    expect(json.needsAttention).toEqual([]);
  });

  it('하나뿐이거나 문턱 아래이거나 사용량을 읽지 못하면 아무것도 싣지 않는다', async () => {
    const session = studio.addSession({ state: 'working' });
    studio.limitAccounts = [accountAt(90)];
    expect((await run(['status', session.item.id, '--json'])).out[0]).not.toContain('concurrentUsage');
    studio.addSession({ state: 'working' });
    studio.limitAccounts = [accountAt(50)];
    expect((await run(['status', session.item.id, '--json'])).out[0]).not.toContain('concurrentUsage');
    studio.limitAccounts = undefined;
    const result = await run(['status', session.item.id, '--json']);
    expect(result.code).toBe(0);
    expect(result.out[0]).not.toContain('concurrentUsage');
  });
});

describe('events의 알림', () => {
  const items = [item('a'), item('b')];
  const at = (pct: number) => concurrentUsage(items, [accountAt(pct)], Date.now());

  it('문턱을 넘을 때 한 번만 알린다', () => {
    const first = concurrentEvents(new Set(), at(85), 'T0', undefined, items);
    expect(first.events).toEqual([expect.objectContaining({ type: 'concurrent_usage', account: 'claude-code', concurrent: expect.objectContaining({ running: 2, usedPercent: 85 }) })]);
    const second = concurrentEvents(first.next, at(92), 'T1', undefined, items);
    expect(second.events).toEqual([]);
  });

  it('아래로 내려갔다 다시 넘으면 다시 알린다', () => {
    let step = concurrentEvents(new Set(), at(85), 'T0', undefined, items);
    step = concurrentEvents(step.next, at(40), 'T1', undefined, items);
    expect(step.events).toEqual([]);
    step = concurrentEvents(step.next, at(88), 'T2', undefined, items);
    expect(step.events.map((line) => line.type)).toEqual(['concurrent_usage']);
  });

  it('동시 실행이 하나로 줄었다 다시 늘어도 다시 알린다', () => {
    let step = concurrentEvents(new Set(), at(85), 'T0', undefined, items);
    step = concurrentEvents(step.next, concurrentUsage([item('a')], [accountAt(85)], Date.now()), 'T1', undefined, items);
    step = concurrentEvents(step.next, at(85), 'T2', undefined, items);
    expect(step.events.map((line) => line.type)).toEqual(['concurrent_usage']);
  });

  it('--session은 그 세션의 계정 것만 알린다', () => {
    const other = [item('a'), item('b'), item('c', { accountId: 'x' })];
    expect(concurrentEvents(new Set(), at(85), 'T0', 'c', other).events).toEqual([]);
    expect(concurrentEvents(new Set(), at(85), 'T0', 'a', other).events).toHaveLength(1);
  });
});
