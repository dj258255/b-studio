import { describe, expect, it } from 'vitest';
import { escalationPrompt } from './escalation';

describe('escalationPrompt', () => {
  it('마지막 실패 안내가 있으면 함께 보낸다', () => {
    expect(escalationPrompt('검증 게이트를 2번 통과하지 못했습니다', undefined)).toBe('검증 게이트를 2번 통과하지 못했습니다');
    expect(escalationPrompt('게이트 상한 소진', '[b-studio 검증 게이트] 실패')).toBe(
      '게이트 상한 소진\n\n직전 검증 결과를 다시 보냅니다.\n\n[b-studio 검증 게이트] 실패',
    );
  });
});
