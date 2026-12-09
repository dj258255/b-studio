import { describe, expect, it } from 'vitest';
import { ENV_PREFIXES, isOwnEnvName, legacyEnvName, readEnv } from './env';

describe('readEnv', () => {
  it('새 이름만 있으면 새 이름을 읽는다', () => {
    expect(readEnv({ JANGSEUNG_MODE: 'codex' }, 'JANGSEUNG_MODE')).toBe('codex');
  });
  it('옛 이름만 있으면 옛 이름을 읽는다', () => {
    expect(readEnv({ B_STUDIO_MODE: 'api' }, 'JANGSEUNG_MODE')).toBe('api');
  });
  it('둘 다 있으면 새 이름이 이긴다', () => {
    expect(readEnv({ JANGSEUNG_MODE: 'codex', B_STUDIO_MODE: 'api' }, 'JANGSEUNG_MODE')).toBe('codex');
  });
  it('새 이름이 빈 문자열이어도 새 이름이 이긴다(없음은 undefined뿐이다)', () => {
    expect(readEnv({ JANGSEUNG_MODE: '', B_STUDIO_MODE: 'api' }, 'JANGSEUNG_MODE')).toBe('');
  });
  it('둘 다 없으면 undefined', () => {
    expect(readEnv({}, 'JANGSEUNG_MODE')).toBeUndefined();
  });
  it('새 접두사가 아닌 이름은 그대로만 읽는다', () => {
    expect(readEnv({ HOME: '/h' }, 'HOME')).toBe('/h');
    expect(legacyEnvName('HOME')).toBeUndefined();
  });
});

describe('isOwnEnvName', () => {
  it('두 접두사를 모두 내부 변수로 본다', () => {
    expect(isOwnEnvName('JANGSEUNG_AUTH_SECRET')).toBe(true);
    expect(isOwnEnvName('B_STUDIO_AUTH_SECRET')).toBe(true);
    expect(isOwnEnvName('HOME')).toBe(false);
    expect(ENV_PREFIXES).toEqual(['JANGSEUNG_', 'B_STUDIO_']);
  });
});
