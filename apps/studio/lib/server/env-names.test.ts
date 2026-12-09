import { describe, expect, it } from 'vitest';
import { experimentalEnabled } from '@jangseung/agent';
import { authConfig, allowedHosts } from './auth';
import { sessionTerminalAllowed } from './terminal-allowed';
import { modLoadTimeoutMs } from './session-terminal-mod';
import { pricesFromEnv } from './token-report';

// 이름 바꾸기 6단계: 새 이름(JANGSEUNG_*)을 먼저 보고, 없으면 옛 이름(B_STUDIO_*)을 읽는다.
// 새 이름만, 옛 이름만, 둘 다(값이 다름) 세 경우를 읽는 자리 몇 곳으로 고정한다(도우미 자체의 시험은 packages/spec/src/env.test.ts)
describe('환경 변수 새 이름과 옛 이름', () => {
  it('실험 기능 스위치: 새 이름만, 옛 이름만, 둘 다(새 이름이 이긴다)', () => {
    expect(experimentalEnabled({ JANGSEUNG_EXPERIMENTAL: '1' })).toBe(true);
    expect(experimentalEnabled({ B_STUDIO_EXPERIMENTAL: '1' })).toBe(true);
    expect(experimentalEnabled({ JANGSEUNG_EXPERIMENTAL: '0', B_STUDIO_EXPERIMENTAL: '1' })).toBe(false);
    expect(experimentalEnabled({ JANGSEUNG_EXPERIMENTAL: '1', B_STUDIO_EXPERIMENTAL: '0' })).toBe(true);
    expect(experimentalEnabled({})).toBe(false);
  });

  it('인증 방식: 옛 이름 token 설정도 같은 검사를 거친다', () => {
    const secret = 'S'.repeat(32);
    const tokens = 'alice:abcdefghijklmnopqrstuvwxyz';
    expect(authConfig({ JANGSEUNG_AUTH: 'token', JANGSEUNG_AUTH_SECRET: secret, JANGSEUNG_AUTH_TOKENS: tokens }).mode).toBe('token');
    expect(authConfig({ B_STUDIO_AUTH: 'token', B_STUDIO_AUTH_SECRET: secret, B_STUDIO_AUTH_TOKENS: tokens }).mode).toBe('token');
    // 둘 다 있고 방식이 다르면 하나를 고르지 않고 거절한다(새 이름의 none이 옛 token을 가려 인증이 꺼지지 않게, 트러블슈팅 608)
    expect(() => authConfig({ JANGSEUNG_AUTH: 'none', B_STUDIO_AUTH: 'token' })).toThrow('B_STUDIO_AUTH');
    // 옛 이름이어도 짧은 비밀은 거절한다(검사가 새 이름에만 걸리지 않는다)
    expect(() => authConfig({ B_STUDIO_AUTH: 'token', B_STUDIO_AUTH_SECRET: 'short', B_STUDIO_AUTH_TOKENS: tokens })).toThrow();
  });

  it('허용 호스트: 새 이름이 있으면 옛 이름은 읽지 않는다', () => {
    expect([...allowedHosts({ B_STUDIO_ALLOWED_HOSTS: 'old.example' })]).toContain('old.example');
    const both = [...allowedHosts({ JANGSEUNG_ALLOWED_HOSTS: 'new.example', B_STUDIO_ALLOWED_HOSTS: 'old.example' })];
    expect(both).toContain('new.example');
    expect(both).not.toContain('old.example');
  });

  it('세션 터미널 허용: 컨테이너 방식은 옛 이름의 실험 스위치로도 열린다', () => {
    expect(sessionTerminalAllowed({ B_STUDIO_TERMINAL: 'container' })).toBe(false);
    expect(sessionTerminalAllowed({ B_STUDIO_TERMINAL: 'container', B_STUDIO_EXPERIMENTAL: '1' })).toBe(true);
    expect(sessionTerminalAllowed({ JANGSEUNG_TERMINAL: 'container', B_STUDIO_EXPERIMENTAL: '1' })).toBe(true);
    expect(sessionTerminalAllowed({ JANGSEUNG_TERMINAL: 'container', JANGSEUNG_EXPERIMENTAL: '0', B_STUDIO_EXPERIMENTAL: '1' })).toBe(false);
  });

  it('변수 이름을 상수로 들고 있는 자리도 같다: mod 시간 상한', () => {
    expect(modLoadTimeoutMs({ B_STUDIO_COMMANDCODE_MOD_TIMEOUT_MS: '250' })).toBe(250);
    expect(modLoadTimeoutMs({ JANGSEUNG_COMMANDCODE_MOD_TIMEOUT_MS: '300', B_STUDIO_COMMANDCODE_MOD_TIMEOUT_MS: '250' })).toBe(300);
  });

  it('이름을 인자로 받는 자리도 같다: 단가', () => {
    const old = { B_STUDIO_PRICE_INPUT_PER_M: '1', B_STUDIO_PRICE_OUTPUT_PER_M: '2', B_STUDIO_PRICE_CACHE_READ_PER_M: '3', B_STUDIO_PRICE_CACHE_WRITE_PER_M: '4' };
    expect(pricesFromEnv(old)).toEqual({ inputPerM: 1, outputPerM: 2, cacheReadPerM: 3, cacheWritePerM: 4 });
    expect(pricesFromEnv({ ...old, JANGSEUNG_PRICE_INPUT_PER_M: '9' })?.inputPerM).toBe(9);
  });
});
