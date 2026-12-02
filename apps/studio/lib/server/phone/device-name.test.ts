import { describe, expect, it } from 'vitest';
import { cleanDeviceName } from './state';

/**
 * 표시용 글 정리가 지워야 하는 보이지 않는 형식 문자(#1571). 서버 cleanDraftText·CLI cleanText·휴대폰 이름 정리의 시험이 같은 목록을 돌린다
 * (한쪽 상수를 다른 쪽이 import할 수 없어 목록을 시험마다 둔다 — 셋을 고칠 때 이 목록도 같이 바뀌어야 한다)
 */
const HIDDEN_FORMAT_CHARS: Array<[string, string]> = [
  ['U+061C', '\u061c'],
  ['U+180E', '\u180e'],
  ['U+200B', '\u200b'],
  ['U+200C', '\u200c'],
  ['U+200D', '\u200d'],
  ['U+200E', '\u200e'],
  ['U+200F', '\u200f'],
  ['U+202A', '\u202a'],
  ['U+202B', '\u202b'],
  ['U+202C', '\u202c'],
  ['U+202D', '\u202d'],
  ['U+202E', '\u202e'],
  ['U+2060', '\u2060'],
  ['U+2061', '\u2061'],
  ['U+2062', '\u2062'],
  ['U+2063', '\u2063'],
  ['U+2064', '\u2064'],
  ['U+2066', '\u2066'],
  ['U+2067', '\u2067'],
  ['U+2068', '\u2068'],
  ['U+2069', '\u2069'],
  ['U+FEFF', '\ufeff'],
  ['U+FFF9', '\ufff9'],
  ['U+FFFA', '\ufffa'],
  ['U+FFFB', '\ufffb'],
];

describe('휴대폰 이름 정리: 보이지 않는 형식 문자(#1571)', () => {
  it.each(HIDDEN_FORMAT_CHARS)('%s를 지운다', (_name, ch) => {
    expect(cleanDeviceName(`가${ch}나`)).toBe('가나');
  });

  it('한글·이모지·영문은 남는다', () => {
    expect(cleanDeviceName('내 폰 😀 abc')).toBe('내 폰 😀 abc');
  });
});
