import { describe, expect, it } from 'vitest';
import { nativeLoadMessage } from './native-load-message';

describe('nativeLoadMessage', () => {
  it('저장소와 Homebrew 설치본 두 경우의 고치는 법과 원인을 함께 알린다', () => {
    const message = nativeLoadMessage('dlopen 실패');
    expect(message).toContain('pnpm build:native');
    expect(message).toContain('brew reinstall --cask jangseung');
    expect(message).toContain('원인: dlopen 실패');
  });
});
