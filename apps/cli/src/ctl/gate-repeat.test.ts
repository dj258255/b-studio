import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StudioClient } from '../desk/client';
import type { DeskItem } from '../desk/types';
import { diffEvents } from './commands';
import { ctlMain } from './main';
import { FAKE_TOKEN, FakeStudio } from './fake-studio';

// 같은 게이트 실패가 되풀이된다는 알림(#1568)이 `studio status`·`events`에 보인다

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
  it('되풀이 중이면 확인 필요에 한 줄이 있고 JSON에도 실린다(제어 문자는 거른다)', async () => {
    const session = studio.addSession({ gateRepeat: { count: 2, checks: 'test/unit\u001b[2J\u0007' } });
    const text = (await run(['status', session.item.id])).out.join('\n');
    expect(text).toContain('확인 필요 1건');
    expect(text).toContain('같은 게이트 실패 2번 연속: test/unit');
    expect(text).not.toContain('\u001b');
    const json = JSON.parse((await run(['status', session.item.id, '--json'])).out[0]!);
    expect(json.gateRepeat).toEqual({ count: 2, checks: expect.stringContaining('test/unit') });
    expect(JSON.stringify(json.gateRepeat)).not.toContain('\\u001b');
    expect(json.needsAttention).toEqual([expect.stringContaining('같은 게이트 실패 2번 연속')]);
  });

  it('없으면 확인 필요에 들지 않는다', async () => {
    const session = studio.addSession();
    expect((await run(['status', session.item.id, '--json'])).out[0]).not.toContain('gateRepeat');
  });
});

describe('events의 차이', () => {
  const item = (patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id: 's1', title: 't', projectName: 'p', state: 'working', lastActivityAt: '2026-12-02T10:00:00Z', gate: { state: 'failed', checkpoints: 0 }, ...patch });
  const marked = { gateRepeat: { count: 2, checks: 'test/unit' } };

  it('연속이 새로 시작해 알린 때 한 줄을 낸다. 횟수만 늘면 줄을 더하지 않는다', () => {
    const first = diffEvents(undefined, [item()], 'T0');
    const second = diffEvents(first.next, [item(marked)], 'T1');
    expect(second.events).toEqual([expect.objectContaining({ type: 'gate_repeat', session: 's1', gateRepeat: { count: 2, checks: 'test/unit' } })]);
    const third = diffEvents(second.next, [item({ gateRepeat: { count: 3, checks: 'test/unit' } })], 'T2');
    expect(third.events).toEqual([]);
  });

  it('연속이 끊긴 뒤 새 연속이 시작하면 다시 한 줄을 낸다', () => {
    let step = diffEvents(undefined, [item(marked)], 'T0');
    step = diffEvents(step.next, [item()], 'T1');
    expect(step.events).toEqual([]);
    step = diffEvents(step.next, [item(marked)], 'T2');
    expect(step.events.map((line) => line.type)).toEqual(['gate_repeat']);
  });
});
