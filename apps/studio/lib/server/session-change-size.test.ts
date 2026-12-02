import { describe, expect, it } from 'vitest';
import { CHANGE_SIZE_FILES, CHANGE_SIZE_LINES, changeSizeNotice, changeSizeView, measureChangeSize } from './session-change-size';

/** `git diff --numstat -z -M` 출력을 흉내 낸다. 이름 바꾸기는 `추가\t삭제\t\0옛\0새\0` 모양이다 */
const row = (added: number | '-', removed: number | '-', file: string): string => `${added}\t${removed}\t${file}\0`;
const rename = (added: number, removed: number, from: string, to: string): string => `${added}\t${removed}\t\0${from}\0${to}\0`;

describe('변경 크기를 센다', () => {
  it('파일 수와 줄 수(추가+삭제)를 센다', () => {
    expect(measureChangeSize(row(10, 2, 'a.ts') + row(0, 5, 'b.ts'))).toMatchObject({ files: 2, lines: 17 });
  });

  it('잠금 파일·압축·지도 파일은 파일 수에도 줄 수에도 세지 않는다', () => {
    const output = row(5000, 4000, 'pnpm-lock.yaml') + row(900, 0, 'api/Cargo.lock') + row(3, 0, 'package-lock.json') + row(1, 1, 'dist/app.min.js') + row(7, 7, 'app.js.map') + row(4, 1, 'src/a.ts');
    expect(measureChangeSize(output)).toMatchObject({ files: 1, lines: 5 });
  });

  it('이진 파일은 파일로만 세고 줄은 더하지 않는다', () => {
    expect(measureChangeSize(row('-', '-', 'logo.png') + row(3, 0, 'a.ts'))).toMatchObject({ files: 2, lines: 3 });
  });

  it('이름 바꾸기는 새 이름 하나의 파일로 센다(경로에 공백·탭이 있어도)', () => {
    expect(measureChangeSize(rename(1, 1, 'old name.ts', 'new\tname.ts'))).toMatchObject({ files: 1, lines: 2, top: 'new\tname.ts' });
  });

  it('가장 많이 바뀐 파일을 기억한다', () => {
    expect(measureChangeSize(row(1, 0, 'a.ts') + row(30, 4, 'big.ts') + row(2, 0, 'c.ts'))?.top).toBe('big.ts');
  });

  it('바뀐 것이 없으면 0이다(셀 수 있었던 0)', () => {
    expect(measureChangeSize('')).toEqual({ files: 0, lines: 0 });
  });

  it('읽을 수 없는 모양이면 0이 아니라 모름(undefined)이다', () => {
    expect(measureChangeSize('이상한 글\0')).toBeUndefined();
    expect(measureChangeSize(row(3, 0, 'a.ts') + 'x\ty\tz.ts\0')).toBeUndefined();
    expect(measureChangeSize('3\t0\t\0only-one-path\0')).toBeUndefined();
  });
});

describe('알릴 크기인가', () => {
  const size = (files: number, lines: number) => ({ files, lines });

  it('문턱 아래는 알리지 않는다', () => {
    expect(changeSizeView(size(CHANGE_SIZE_FILES - 1, CHANGE_SIZE_LINES - 1))).toBeUndefined();
  });

  it('파일 수가 문턱에 닿으면 알린다', () => {
    expect(changeSizeView(size(CHANGE_SIZE_FILES, 3))).toMatchObject({ files: CHANGE_SIZE_FILES, lines: 3 });
  });

  it('줄 수가 문턱에 닿으면 알린다', () => {
    expect(changeSizeView(size(2, CHANGE_SIZE_LINES))).toMatchObject({ files: 2, lines: CHANGE_SIZE_LINES });
  });

  it('모르면(undefined) 알리지 않는다', () => {
    expect(changeSizeView(undefined)).toBeUndefined();
  });

  it('문턱은 20개·400줄이다(바꾸면 ADR을 같이 고친다)', () => {
    expect([CHANGE_SIZE_FILES, CHANGE_SIZE_LINES]).toEqual([20, 400]);
  });
});

describe('알림 글', () => {
  it('크기와 권고를 적고 내부 번호를 쓰지 않는다', () => {
    const text = changeSizeNotice({ files: 25, lines: 120, top: 'src/a.ts' });
    expect(text).toContain('파일 25개');
    expect(text).toContain('120줄');
    expect(text).toContain('src/a.ts');
    expect(text).not.toMatch(/ADR/);
  });

  it('에이전트가 만든 파일 이름의 제어 문자·이스케이프를 거르고 길이를 줄인다', () => {
    const text = changeSizeNotice({ files: 25, lines: 1, top: `x\u001b[2J\u0007${'가'.repeat(200)}.ts` });
    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('\u0007');
    expect(text.length).toBeLessThan(400);
  });
});
