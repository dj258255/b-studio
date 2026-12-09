import { describe, expect, it } from 'vitest';
import type { TaskPlanLaneView, TaskPlanView } from '../../lib/task-plan-types';
import { classify } from './classify';

function lane(over: Partial<TaskPlanLaneView> = {}): TaskPlanLaneView {
  return { id: 'lane-1', paths: ['api'], status: 'done', tasks: [], ...over };
}

function plan(over: Partial<TaskPlanView> = {}): TaskPlanView {
  return { id: 'plan-1', owner: 'kim', projectId: 'bench-orders', request: '요청', modelId: 'm', status: 'done', createdAt: '', lanes: [], ...over };
}

const acceptanceFail = [{ check: 'web /orders', ok: false, status: 200, detail: '문구 누락: 김민수' }];
const acceptanceOk = [{ check: 'web /orders', ok: true, status: 200, detail: 'HTTP 200' }];

describe('실패 원인 분류', () => {
  it('하네스 시간 초과는 timeout, 그 밖의 하네스 오류는 environment', () => {
    expect(classify(plan(), undefined, '시간 초과: 계획이 10분 안에 승인 대기에 이르지 않았습니다').category).toBe('timeout');
    expect(classify(plan(), undefined, '예상하지 못한 하네스 오류').category).toBe('environment');
  });

  it('환경 문제 문구가 있으면 environment (계획 실패보다 먼저 본다)', () => {
    const result = classify(plan({ status: 'failed', error: '세션을 준비하지 못했습니다 (failed: no space left on device)' }), undefined);
    expect(result.category).toBe('environment');
    expect(result.detail).toContain('no space left');
  });

  it('승인 전에 계획 단계에서 실패하면 plan_rejected', () => {
    expect(classify(plan({ status: 'failed', error: '작업 계획을 만들지 못했습니다: JSON을 찾지 못했습니다' }), undefined).category).toBe('plan_rejected');
  });

  it('레인 오류에 writable scope가 있으면 scope_violation', () => {
    const target = plan({ status: 'failed', approvedAt: '2026-09-24T00:00:00Z', lanes: [lane({ status: 'failed', error: 'lane-1가 쓰기 범위 밖 파일을 바꿨습니다: writable scope' })] });
    expect(classify(target, undefined).category).toBe('scope_violation');
  });

  it('레인이 실패하면 lane_gate, 통합이 실패하면 integration_gate', () => {
    const laneFailed = plan({ status: 'failed', approvedAt: 'x', lanes: [lane({ status: 'failed', error: '검증 게이트를 통과하지 못했습니다' })] });
    expect(classify(laneFailed, undefined).category).toBe('lane_gate');

    const integrationFailed = plan({
      status: 'failed',
      approvedAt: 'x',
      lanes: [lane({ status: 'done' })],
      integration: { status: 'failed', files: [], deleted: [], error: '합친 결과가 게이트를 통과하지 못했습니다' },
    });
    expect(classify(integrationFailed, undefined).category).toBe('integration_gate');
  });

  it('계획이 끝났는데 수용 확인이 실패하면 acceptance, 모두 통과하면 none', () => {
    expect(classify(plan({ status: 'done' }), acceptanceFail).category).toBe('acceptance');
    expect(classify(plan({ status: 'done' }), acceptanceOk).category).toBe('none');
  });

  it('사용 한도 신호는 environment보다 먼저 rate_limited로 본다', () => {
    const laneFailed = plan({
      status: 'failed',
      approvedAt: 'x',
      lanes: [lane({ status: 'failed', error: 'Claude AI usage limit reached|1758620000' })],
    });
    const result = classify(laneFailed, undefined);
    expect(result.category).toBe('rate_limited');
    expect(result.detail).toContain('usage limit');

    // 하네스 오류가 한도면 rate_limited다
    expect(classify(plan(), undefined, '429 Too Many Requests').category).toBe('rate_limited');
    // 429는 environment 목록에서 빠져 한도로만 분류된다
    expect(classify(plan({ status: 'failed', error: 'HTTP 429' }), undefined).category).toBe('rate_limited');
    // 대소문자를 가리지 않는다
    expect(classify(plan(), undefined, 'The model is OVERLOADED right now').category).toBe('rate_limited');
  });

  it('Command Code의 사용 한도·크레딧 부족도 rate_limited로 보고 detail로 구분한다', () => {
    const usage = plan({ status: 'failed', error: "Command Code 사용 한도에 걸렸습니다: You've reached your weekly usage limit. Resets in 15h 47m (Sat 2:39 PM)." });
    const usageResult = classify(usage, undefined);
    expect(usageResult.category).toBe('rate_limited');
    expect(usageResult.detail).toContain('usage limit');

    const credit = plan({ status: 'failed', error: 'Command Code 크레딧이 부족합니다: Insufficient credits for Command Code.' });
    const creditResult = classify(credit, undefined);
    expect(creditResult.category).toBe('rate_limited');
    expect(creditResult.detail).toContain('크레딧이 부족');
  });

  it('Codex의 사용 한도 문구도 rate_limited로 본다', () => {
    // 0단계에서 확인한 Codex CLI의 실제 문구
    const laneFailed = plan({
      status: 'failed',
      approvedAt: 'x',
      lanes: [
        lane({
          status: 'failed',
          error:
            "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits",
        }),
      ],
    });
    const result = classify(laneFailed, undefined);
    expect(result.category).toBe('rate_limited');
    expect(result.detail).toContain('hit your usage limit');
  });

  it('OpenCode 무료 Zen 거절은 provider_gate로, 한도와 구분한다', () => {
    // 러너가 한국어 요약으로 알린다
    const summary = plan({ status: 'failed', error: 'OpenCode 무료(Zen) 모델은 내장 도구를 끈 jangseung 구성에서 거절됩니다. `opencode auth login`으로 제공자에 로그인하고 그 제공자의 모델을 고르세요' });
    const result = classify(summary, undefined);
    expect(result.category).toBe('provider_gate');
    expect(result.detail).toContain('무료(Zen)');

    // 원문 문구가 하네스 오류로 와도 provider_gate다
    expect(classify(plan(), undefined, "Error from provider (Console): OpenCode's free tier can only be used from within OpenCode").category).toBe('provider_gate');
  });

  it('OpenCode의 사용 한도 문구도 rate_limited로 본다', () => {
    // 러너는 종료 코드가 0/1/130뿐이라 "OpenCode 사용 한도에 걸렸습니다: …" 문구로 알린다
    const result = classify(plan({ status: 'failed', error: 'OpenCode 사용 한도에 걸렸습니다: 종료 코드 1' }), undefined);
    expect(result.category).toBe('rate_limited');
    expect(result.detail).toContain('사용 한도');
  });

  it('경계 없는 숫자·단어는 한도로 보지 않는다', () => {
    // 하네스 오류지만 한도 신호가 아니다 → environment
    for (const text of ['1429ms 걸렸습니다', '4290 bytes', 'unlimited']) {
      expect(classify(plan(), undefined, text).category, text).toBe('environment');
    }
    // 계획 오류도 한도 신호가 아니면 한도가 아니다 → 승인 전 실패라 plan_rejected
    expect(classify(plan({ status: 'failed', error: '응답이 4290 bytes였습니다' }), undefined).category).toBe('plan_rejected');
    expect(classify(plan({ status: 'failed', error: '1429ms 만에 끝났습니다' }), undefined).category).toBe('plan_rejected');
  });

  it('그 밖의 상태는 unknown', () => {
    expect(classify(plan({ status: 'interrupted' }), undefined).category).toBe('unknown');
    expect(classify(plan({ status: 'rejected', rejectedReason: '쓰기 범위가 이상함' }), undefined).category).toBe('unknown');
  });
});
