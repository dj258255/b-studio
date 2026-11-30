import { describe, expect, it } from 'vitest';
import { ScreenText } from './screen';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('ScreenText: 화면 제어 문자가 섞인 출력을 글 줄로 되살린다', () => {
  it('색·모드·제목 설정은 버리고 글만 남긴다', () => {
    const screen = new ScreenText(80, 24);
    screen.write(bytes('\x1b[?2004h\x1b]0;제목\x07\x1b[1;32mhello\x1b[0m world\r\n다음\r\n'));
    expect(screen.lines()).toEqual(['hello world', '다음']);
  });

  it('커서를 올려 지우고 다시 그리는 갱신(Ink 같은 화면)은 마지막 모습만 남는다', () => {
    const screen = new ScreenText(80, 24);
    screen.write(bytes('작업 중...\r\n입력줄\r\n'));
    screen.write(bytes('\x1b[2A\x1b[2K작업 끝\r\n'));
    expect(screen.lines()).toEqual(['작업 끝', '입력줄']);
  });

  it('덮어쓰기·지우기·백스페이스·탭', () => {
    const screen = new ScreenText(80, 24);
    screen.write(bytes('abcdef\rXY\x1b[K\r\n12\x08\x08ab\tc'));
    expect(screen.lines()).toEqual(['XY', 'ab      c']);
  });

  it('한글은 두 칸이라 커서 이동으로 덮어써도 어긋나지 않는다', () => {
    const screen = new ScreenText(80, 24);
    screen.write(bytes('가나다\x1b[2D라'));
    expect(screen.lines()).toEqual(['가나라']);
  });

  it('바이트 조각이 한글 중간이나 이스케이프 중간에서 끊겨도 이어서 해석한다', () => {
    const screen = new ScreenText(80, 24);
    const whole = bytes('\x1b[31m한글\x1b[0m끝');
    for (let at = 0; at < whole.length; at += 1) screen.write(whole.slice(at, at + 1));
    expect(screen.lines()).toEqual(['한글끝']);
  });

  it('칸 수를 넘으면 줄을 바꾸고, 지난 줄은 쌓이다 상한에서 앞을 버린다', () => {
    const wrap = new ScreenText(5, 3);
    wrap.write(bytes('abcdefgh'));
    expect(wrap.lines()).toEqual(['abcde', 'fgh']);
    const long = new ScreenText(20, 3);
    for (let i = 0; i < 2_500; i++) long.write(bytes(`줄 ${i}\r\n`));
    expect(long.lines().length).toBeLessThanOrEqual(2_000);
    expect(long.lines().at(-1)).toBe('줄 2499');
  });

  it('큰 숫자 인자(줄 넣기·글자 넣기·지우기·이동)와 큰 크기에도 줄 수와 한 줄 길이가 상한 안이고 오래 걸리지 않는다', () => {
    const screen = new ScreenText(80, 24);
    const started = Date.now();
    for (let i = 0; i < 200; i++) screen.write(bytes('줄\x1b[99999L\x1b[99999@x\x1b[99999M\x1b[99999P\x1b[99999X\x1b[99999B\x1b[99999A\x1b[99999;99999H\x1b[99999C\x1b[99999D\x1b[9J\x1b[K\r\n'));
    screen.write(bytes('\x1b[99999999999999999999999L\x1b[99999999999999999999999@'));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(screen.lines().length).toBeLessThanOrEqual(2_000);
    for (const line of screen.lines()) expect(line.length).toBeLessThanOrEqual(1_000 * 2);
    const big = new ScreenText(1e9, 1e9);
    big.write(bytes('가'.repeat(5_000) + '\x1b[99999L'));
    expect(big.lines().length).toBeLessThanOrEqual(2_000);
    for (const line of big.lines()) expect(line.length).toBeLessThanOrEqual(1_000);
    big.resize(Number.NaN, -5);
    big.resize(1e12, 1e12);
    big.write(bytes('끝\x1b[99999L'));
    expect(big.lines().length).toBeLessThanOrEqual(2_000);
  });

  it('저장 없이 ESC 8을 받거나, 크기를 줄인 뒤 복원해도 던지지 않고 화면 안에 머문다', () => {
    const screen = new ScreenText(80, 24);
    expect(() => screen.write(bytes('abc\x1b8def'))).not.toThrow();
    const saved = new ScreenText(80, 24);
    for (let i = 0; i < 20; i++) saved.write(bytes(`줄 ${i}\r\n`));
    saved.write(bytes('\x1b7'));
    saved.resize(10, 3);
    expect(() => saved.write(bytes('\x1b8Z\x1b[u!'))).not.toThrow();
    // 저장한 줄이 줄 지우기(M)로 사라진 뒤에 복원해도 던지지 않는다
    const erased = new ScreenText(80, 24);
    for (let i = 0; i < 20; i++) erased.write(bytes(`줄 ${i}\r\n`));
    erased.write(bytes('\x1b7\x1b[1;1H\x1b[24M'));
    expect(() => erased.write(bytes('\x1b8x\x1b[ux'))).not.toThrow();
    for (let i = 0; i < 3_000; i++) saved.write(bytes('\x1b7줄\r\n\x1b8\x1b[L'));
    expect(() => saved.write(bytes('\x1b8끝'))).not.toThrow();
    expect(saved.lines().length).toBeLessThanOrEqual(2_000);
  });
});
