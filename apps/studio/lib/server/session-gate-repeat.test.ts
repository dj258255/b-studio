import { describe, expect, it } from 'vitest';
import { GATE_REPEAT_THRESHOLD, gateRepeatNotice, gateRepeatView, stepGateRepeat, type GateRepeatState } from './session-gate-repeat';

const HEAD = '[jangseung 검증 게이트] 변경 사항이 검증을 통과하지 못했습니다. 아래 결과를 보고 고친 뒤 턴을 끝내세요.';
const failure = (detail: string, name = 'unit', attempts = 1): string => `${HEAD}\n\n워크플로 검사 실패:\n- [test] ${name} (시도 ${attempts}회)\n${detail}`;

/** 여러 번 이어서 넣어 마지막 상태와 알림 횟수를 본다 */
function run(feedbacks: readonly string[], threshold = GATE_REPEAT_THRESHOLD): { state: GateRepeatState | undefined; notices: number } {
  let state: GateRepeatState | undefined;
  let notices = 0;
  for (const feedback of feedbacks) {
    const step = stepGateRepeat(state, feedback, threshold);
    state = step.state;
    if (step.notify) notices += 1;
  }
  return { state, notices };
}

describe('게이트 실패의 되풀이 판정', () => {
  it('기본 문턱은 2다', () => {
    expect(GATE_REPEAT_THRESHOLD).toBe(2);
  });

  it('같은 실패가 두 번 이어지면 한 번 알린다. 세 번째에도 다시 알리지 않는다', () => {
    const a = failure('Error: expected 3 to be 4 (took 1.2s)');
    const b = failure('Error: expected 3 to be 4 (took 800ms)', 'unit', 2);
    expect(run([a]).notices).toBe(0);
    const two = run([a, b]);
    expect(two.notices).toBe(1);
    expect(two.state).toMatchObject({ count: 2, notified: true });
    const three = run([a, b, a]);
    expect(three.notices).toBe(1);
    expect(three.state).toMatchObject({ count: 3, notified: true });
  });

  it('다른 실패가 오면 처음부터 센다(알림 없음). 그 뒤 같은 새 실패가 이어지면 다시 알린다', () => {
    const a = failure('Error: one');
    const b = failure('Error: two');
    const mixed = run([a, b]);
    expect(mixed.notices).toBe(0);
    expect(mixed.state).toMatchObject({ count: 1, notified: false });
    expect(run([a, b, b]).notices).toBe(1);
    // 알린 뒤 다른 실패 → 다른 실패가 또 이어지면 새 연속으로 한 번 더 알린다
    expect(run([a, a, b, b]).notices).toBe(2);
  });

  it('지문을 만들 수 없는 글은 세지도 지우지도 않는다', () => {
    const a = failure('Error: one');
    const other = '[jangseung 검증 게이트] 검증하는 동안 바뀐 파일이 있어 통과로 인정하지 않았습니다.\n- a.ts';
    expect(run([other, other, other]).notices).toBe(0);
    expect(run([other, other, other]).state).toBeUndefined();
    // 사이에 낀 지문 없는 글은 연속을 끊지 않는다
    expect(run([a, other, a]).notices).toBe(1);
    // 지문 없는 글은 횟수를 올리지도 않는다: 한 번 센 뒤 지문 없는 글이 와도 아직 한 번이다
    expect(run([a, other]).notices).toBe(0);
    expect(run([a, other]).state).toMatchObject({ count: 1, notified: false });
  });

  it('문턱을 1로 두면 첫 실패부터 알리고 3으로 두면 세 번째에 알린다', () => {
    const a = failure('Error: one');
    expect(run([a], 1).notices).toBe(1);
    expect(run([a, a], 3).notices).toBe(0);
    expect(run([a, a, a], 3).notices).toBe(1);
  });

  it('문턱이 1 미만이거나 정수가 아니면 알리지 않는 쪽으로 읽는다', () => {
    const a = failure('Error: one');
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(run([a, a, a], bad).notices).toBe(0);
  });
});

describe('보이는 글', () => {
  const state = (checks: string[], count = 2): GateRepeatState => ({ key: 'k', count, checks, notified: true });

  it('알린 연속만 보인다(문턱 아래는 보이지 않는다)', () => {
    expect(gateRepeatView({ key: 'k', count: 1, checks: ['test/unit'], notified: false })).toBeUndefined();
    expect(gateRepeatView(undefined)).toBeUndefined();
    expect(gateRepeatView(state(['test/unit']))).toEqual({ count: 2, checks: 'test/unit' });
  });

  it('제어 문자·터미널 이스케이프를 거르고 길이를 줄이며 검사 이름은 셋까지만 적는다', () => {
    const hostile = `test/\u001b[31mevil\u001b]0;title\u0007‮\nname${'x'.repeat(300)}`;
    const view = gateRepeatView(state([hostile, 'a/b', 'c/d', 'e/f', 'g/h']))!;
    expect(view.checks).not.toMatch(/[\u0000-\u001f\u007f-\u009f‮]/);
    expect(view.checks).not.toContain('title');
    expect(view.checks.length).toBeLessThan(260);
    expect(view.checks).toContain('외 2개');
  });

  it('알림 글은 횟수와 검사를 적고 내부 번호를 쓰지 않으며 게이트가 그대로 돌아간다고 알린다', () => {
    const text = gateRepeatNotice({ count: 2, checks: 'test/unit' });
    expect(text).toContain('2번');
    expect(text).toContain('test/unit');
    expect(text).not.toMatch(/ADR|#\d/);
  });
});
