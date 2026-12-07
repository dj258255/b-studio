import { describe, expect, it } from 'vitest';
import { expectedSha } from '../build-release.mjs';

describe('expectedSha', () => {
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const shasums = `${a}  node-v22.0.0-darwin-arm64.tar.gz\n${b}  node-v22.0.0-darwin-x64.tar.gz\n${a}  node-v22.0.0-darwin-x64.tar.gz.sig\n`;

  it('파일 이름이 정확히 같은 줄의 해시를 돌려준다', () => {
    expect(expectedSha(shasums, 'node-v22.0.0-darwin-x64.tar.gz')).toBe(b);
    expect(expectedSha(shasums, 'node-v22.0.0-darwin-arm64.tar.gz')).toBe(a);
  });

  it('이름이 없거나 일부만 맞으면 undefined(해시를 아무거나 쓰지 않는다)', () => {
    expect(expectedSha(shasums, 'node-v22.0.0-darwin-x64')).toBeUndefined();
    expect(expectedSha(shasums, 'node-v22.0.0-linux-x64.tar.gz')).toBeUndefined();
    expect(expectedSha('zz  node.tar.gz\n', 'node.tar.gz')).toBeUndefined();
  });
});
