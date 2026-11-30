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
});
