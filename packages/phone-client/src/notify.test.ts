import { describe, expect, it } from 'vitest';
import { diffWaits } from './notify';
import type { PhaseItem } from './phase';

const item = (patch: Partial<PhaseItem> & { title?: string } = {}): PhaseItem & { title?: string } => ({ id: 's1', title: '주문', state: 'working', lastActivityAt: 't', terminal: { cli: 'up' }, ...patch });

describe('대기 알림 판정', () => {
  it('처음 받은 목록은 알리지 않고, 이후 권한 대기로 바뀌면 한 번만 알린다', () => {
    const first = diffWaits(undefined, [item({ terminal: { cli: 'up', waiting: 'permission' } })]);
    expect(first.events).toEqual([]);
    const same = diffWaits(first.next, [item({ terminal: { cli: 'up', waiting: 'permission' } })]);
    expect(same.events).toEqual([]);
    const start = diffWaits(undefined, [item()]);
    const asked = diffWaits(start.next, [item({ terminal: { cli: 'up', waiting: 'permission' } })]);
    expect(asked.events).toEqual([{ id: 's1', kind: 'permission', title: '주문', body: '권한 확인을 기다립니다' }]);
  });

  it('질문·끝남·오류와, 쉬는 상태로 돌아왔을 때 게이트 결과(검증이 끝난 뒤에)를 알린다', () => {
    const working = diffWaits(undefined, [item()]).next;
    const verifying = diffWaits(working, [item({ state: 'idle', gate: { state: 'verifying', checkpoints: 1 } })]);
    expect(verifying.events).toEqual([]);
    const passed = diffWaits(verifying.next, [item({ state: 'idle', gate: { state: 'passed', checkpoints: 1 } })]);
    expect(passed.events.map((e) => [e.kind, e.body])).toEqual([['turn-ended', '요청이 끝났습니다 · 게이트 통과']]);
    expect(diffWaits(working, [item({ terminal: { cli: 'up', waiting: 'question' } })]).events[0]?.kind).toBe('question');
    expect(diffWaits(working, [item({ state: 'done' })]).events[0]?.kind).toBe('done');
    expect(diffWaits(working, [item({ state: 'error', reason: '깨짐' })]).events[0]?.body).toBe('오류: 깨짐');
  });
});
