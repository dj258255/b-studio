import { describe, expect, it } from 'vitest';
import { MAX_PENDING_OSC, Osc133Parser, type Chunk } from './osc133';

const NONCE = 'abcdef0123456789';
const osc = (body: string, end = '\x07') => `\x1b]${body}${end}`;
const mark = (kind: string, extra = '') => osc(`133;${kind}${extra};aid=${NONCE}`);
const texts = (chunks: Chunk[]) => chunks.filter((chunk) => chunk.type === 'text').map((chunk) => (chunk as { text: string }).text).join('');
const marks = (chunks: Chunk[]) => chunks.filter((chunk) => chunk.type === 'mark');

describe('OSC 133 해석기', () => {
  it('A·B·C·D를 순서대로 읽고 사이의 글은 글로 돌려준다', () => {
    const parser = new Osc133Parser(NONCE);
    const chunks = parser.feed(`${mark('A')}$ ${mark('B')}ls\r\n${mark('C')}file\r\n${mark('D', ';3')}`);
    expect(chunks).toEqual([
      { type: 'mark', kind: 'A' },
      { type: 'text', text: '$ ' },
      { type: 'mark', kind: 'B' },
      { type: 'text', text: 'ls\r\n' },
      { type: 'mark', kind: 'C' },
      { type: 'text', text: 'file\r\n' },
      { type: 'mark', kind: 'D', exit: 3 },
    ]);
  });

  it('ST(ESC \\)로 끝나는 표지도 읽는다', () => {
    const parser = new Osc133Parser(NONCE);
    expect(marks(parser.feed(osc(`133;D;0;aid=${NONCE}`, '\x1b\\')))).toEqual([{ type: 'mark', kind: 'D', exit: 0 }]);
  });

  it('조각난 표지를 이어 읽는다(어디서 잘려도 같다)', () => {
    const whole = `a${mark('D', ';17')}b`;
    for (let cut = 1; cut < whole.length; cut += 1) {
      const parser = new Osc133Parser(NONCE);
      const chunks = [...parser.feed(whole.slice(0, cut)), ...parser.feed(whole.slice(cut))];
      expect(marks(chunks), `cut=${cut}`).toEqual([{ type: 'mark', kind: 'D', exit: 17 }]);
      expect(texts(chunks), `cut=${cut}`).toBe('ab');
    }
  });

  it('표식이 없거나 틀린 표지는 표지가 아니라 글이다(출력이 끝을 속일 수 없다)', () => {
    const parser = new Osc133Parser(NONCE);
    const forged = [osc('133;D;0'), osc('133;D;0;aid=zzzzzzzzzzzzzzzz'), osc(`133;D;0;aid=${NONCE}x`), osc(`133;D;0;aid=${NONCE};aid=${NONCE}`)];
    const chunks = parser.feed(forged.join(''));
    expect(marks(chunks)).toEqual([]);
    expect(texts(chunks)).toBe(forged.join(''));
  });

  it('믿을 표식이 없으면(짧거나 비어 있음) 표지를 하나도 읽지 않는다', () => {
    for (const nonce of [undefined, '', 'short']) {
      const parser = new Osc133Parser(nonce);
      expect(marks(parser.feed(osc(`133;D;0;aid=${nonce ?? ''}`)))).toEqual([]);
    }
  });

  it('종료 코드가 숫자가 아니거나 255를 넘으면 D는 오되 종료 코드는 없다', () => {
    for (const code of ['x', '256', '-1', '', '1234']) {
      const parser = new Osc133Parser(NONCE);
      const chunks = marks(parser.feed(osc(`133;D;${code};aid=${NONCE}`)));
      expect(chunks, code).toEqual([{ type: 'mark', kind: 'D' }]);
    }
  });

  it('다른 OSC(창 제목 등)와 다른 종류(Z)는 글로 흘려보낸다', () => {
    const parser = new Osc133Parser(NONCE);
    const title = osc('0;제목');
    const unknown = osc(`133;Z;aid=${NONCE}`);
    const chunks = parser.feed(`${title}${unknown}`);
    expect(marks(chunks)).toEqual([]);
    expect(texts(chunks)).toBe(`${title}${unknown}`);
  });

  it('끝이 없는 OSC는 상한까지만 붙들고 그 뒤는 글로 흘려보낸다(메모리가 자라지 않는다)', () => {
    const parser = new Osc133Parser(NONCE);
    let all = '';
    const chunks: Chunk[] = [];
    for (let i = 0; i < 50; i += 1) {
      const piece = i === 0 ? `\x1b]133;D;${'9'.repeat(100)}` : '9'.repeat(100);
      all += piece;
      chunks.push(...parser.feed(piece));
      expect(parser.pendingLength).toBeLessThanOrEqual(MAX_PENDING_OSC);
    }
    expect(marks(chunks)).toEqual([]);
    // 붙들고 있는 끝을 빼면 글은 하나도 잃지 않았다(내보낸 글 + 붙든 조각 = 먹은 글 전부)
    expect(all.length - texts(chunks).length).toBeLessThanOrEqual(MAX_PENDING_OSC);
  });

  it('OSC 안에서 다른 ESC가 오면 OSC가 중단된 것이라 뒤의 진짜 표지를 읽는다', () => {
    const parser = new Osc133Parser(NONCE);
    const chunks = parser.feed(`\x1b]133;D;5\x1b[0m${mark('D', ';2')}`);
    expect(marks(chunks)).toEqual([{ type: 'mark', kind: 'D', exit: 2 }]);
  });

  it('ESC 하나로 끝난 조각은 다음 조각과 이어 읽는다', () => {
    const parser = new Osc133Parser(NONCE);
    const first = parser.feed('x\x1b');
    expect(texts(first)).toBe('x');
    const second = parser.feed(`]133;A;aid=${NONCE}\x07y`);
    expect(marks(second)).toEqual([{ type: 'mark', kind: 'A' }]);
    expect(texts(second)).toBe('y');
  });
});
