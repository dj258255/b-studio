import { describe, expect, it } from 'vitest';
import { isInterruptInput } from './session-terminal-interrupt';

describe('끊는 키 판정(ADR-304)', () => {
  it('Esc 하나와 Ctrl-C가 끊는 키다', () => {
    expect(isInterruptInput('\x1b')).toBe(true);
    expect(isInterruptInput('\x03')).toBe(true);
    expect(isInterruptInput('abc\x03')).toBe(true);
  });

  it('글·Enter·방향키·ESC로 시작하는 다른 키 열·빈 입력은 아니다', () => {
    for (const data of ['', 'a', '\r', '\x1b[A', '\x1bOP', '\x1bb', '\x1b\x1b', '\x04', '안녕']) expect(isInterruptInput(data), JSON.stringify(data)).toBe(false);
  });

  it('붙여넣기 안의 제어 글자는 키가 아니다: 끝맺은 붙여넣기도 끝맺지 않은 것도 건너뛴다', () => {
    expect(isInterruptInput('\x1b[200~\x03\x1b\x1b[201~')).toBe(false);
    expect(isInterruptInput('\x1b[200~글 \x03')).toBe(false);
    // 붙여넣기 앞뒤의 키는 본다
    expect(isInterruptInput('\x1b[200~글\x1b[201~\x03')).toBe(true);
    expect(isInterruptInput('\x03\x1b[200~글')).toBe(true);
    // 표지를 흉내 낸 글은 붙여넣기를 일찍 끝내지 못하는 쪽으로 읽는다(첫 끝 표지에서 끝)
    expect(isInterruptInput('\x1b[200~a\x1b[201~b\x1b[200~\x03\x1b[201~')).toBe(false);
  });
});
