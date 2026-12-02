import { describe, expect, it } from 'vitest';
import { exhaustReasonSuffix, type ExhaustGateFacts } from './session-gate-exhaust-reason';

const gate = (checks: ExhaustGateFacts['checks'], extra: Partial<ExhaustGateFacts> = {}): ExhaustGateFacts => ({ checks, platformFailure: undefined, ...extra });
const fail = (name: string, detail: string, stage = 'test' as const) => ({ stage, name, ok: false, attempts: 3, detail });

describe('시도 상한으로 닫을 때 마지막 실패 이유', () => {
  it('마지막으로 실패한 검사 이름과 이유를 한 줄로 적는다', () => {
    const suffix = exhaustReasonSuffix(gate([fail('app-test', '종료 코드 1\nFAIL app-test')]));
    expect(suffix).toContain('마지막 실패');
    expect(suffix).toContain('test/app-test');
    expect(suffix).toContain('FAIL app-test');
    expect(suffix).not.toContain('\n');
  });

  it('통과한 검사는 적지 않고, 앞 시도 결과가 아니라 지금 gate의 결과만 쓴다', () => {
    const suffix = exhaustReasonSuffix(gate([{ stage: 'test', name: 'ok-one', ok: true }, fail('now-failing', '이번 이유')]));
    expect(suffix).toContain('now-failing');
    expect(suffix).not.toContain('ok-one');
  });

  it('실패한 검사가 없으면 아무것도 붙이지 않는다', () => {
    expect(exhaustReasonSuffix(gate([]))).toBe('');
    expect(exhaustReasonSuffix(gate([{ stage: 'test', name: 'a', ok: true }]))).toBe('');
  });

  it('플랫폼 실패로 끝난 검증의 검사 결과는 붙이지 않는다', () => {
    expect(exhaustReasonSuffix(gate([fail('a', 'x')], { platformFailure: '도커 응답 없음' }))).toBe('');
  });

  it('제어 문자·이스케이프·방향 문자를 거른다', () => {
    const suffix = exhaustReasonSuffix(gate([fail('t\u001b[31mx\u001b[0m', 'a\u001b[2Jb\u0007c‮d\u0000e')]));
    expect(suffix).not.toMatch(/[\u0000-\u001f\u007f‮]/);
    expect(suffix).not.toContain('[31m');
    expect(suffix).not.toContain('[2J');
  });

  it('검사 이름은 셋까지, 이유 줄은 셋까지, 전체는 상한 안이다', () => {
    const many = Array.from({ length: 6 }, (_, i) => fail(`check-${i}`, Array.from({ length: 10 }, (_, j) => `line-${j} ${'가'.repeat(300)}`).join('\n')));
    const suffix = exhaustReasonSuffix(gate(many));
    expect(suffix).toContain('check-2');
    expect(suffix).not.toContain('check-3');
    expect(suffix).toContain('외 3개');
    expect(suffix).not.toContain('line-3');
    expect([...suffix].length).toBeLessThanOrEqual(420);
  });

  it('이유를 만들다 던져도 던지지 않고 빈 글이 된다', () => {
    const throwing = { platformFailure: undefined, get checks(): ExhaustGateFacts['checks'] { throw new Error('boom'); } } as ExhaustGateFacts;
    expect(exhaustReasonSuffix(throwing)).toBe('');
  });
});

describe('이유에서 뺄 줄', () => {
  it('모든 실패에 붙는 변경 전 기준 줄은 이유로 적지 않는다', () => {
    const suffix = exhaustReasonSuffix(gate([fail('app-test', '종료 코드 1\n변경 전 기준: 변경 전 결과 모름\nFAIL app-test')]));
    expect(suffix).toContain('FAIL app-test');
    expect(suffix).not.toContain('변경 전 기준');
  });
});

describe('상한 하나씩', () => {
  it('이유 줄은 짧아도 셋까지만 적는다', () => {
    const suffix = exhaustReasonSuffix(gate([fail('t', 'a1\na2\na3\na4\na5')]));
    expect(suffix).toContain('a3');
    expect(suffix).not.toContain('a4');
  });

  it('이유 전체는 280자에서 자른다', () => {
    const suffix = exhaustReasonSuffix(gate([fail('t', `${'a'.repeat(100)}\n${'b'.repeat(100)}\n${'c'.repeat(100)}`)]));
    expect(suffix).toContain('…');
    expect(suffix.match(/c/g)?.length ?? 0).toBeLessThan(100);
  });
});
