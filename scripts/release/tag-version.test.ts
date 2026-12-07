import { describe, expect, it } from 'vitest';
import { tagToVersion } from './tag-version.mjs';

describe('tagToVersion', () => {
  it('v를 뗀 유의적 버전을 돌려준다', () => {
    expect(tagToVersion('v0.1.0')).toBe('0.1.0');
    expect(tagToVersion('v12.34.56')).toBe('12.34.56');
    expect(tagToVersion('v1.0.0-rc.1')).toBe('1.0.0-rc.1');
  });

  it('v가 없거나 모양이 다르면 거절한다', () => {
    for (const tag of ['0.1.0', 'V0.1.0', 'v1', 'v1.2', 'v1.2.3.4', 'v01.2.3', 'v1.2.3-', 'v1.2.3+build', 'latest', '', 'v']) {
      expect(() => tagToVersion(tag), tag).toThrow();
    }
  });

  it('셸·경로 문자가 섞인 값은 거절한다(스크립트 주입·경로 이탈 방지)', () => {
    for (const tag of ['v1.2.3; rm -rf /', 'v1.2.3$(id)', 'v1.2.3`id`', 'v1.2.3\nv1.2.4', 'v1.2.3 ', 'v1.2.3/../x', 'v1.2.3-a/b', 'v1.2.3\\x']) {
      expect(() => tagToVersion(tag), JSON.stringify(tag)).toThrow();
    }
  });

  it('문자열이 아니면 거절한다', () => {
    expect(() => tagToVersion(undefined as unknown as string)).toThrow();
  });
});
