import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { askLine, type PromptInput } from './prompt';

class FakeInput extends EventEmitter {
  raw: boolean[] = [];
  paused = false;
  setEncoding(): void {}
  setRawMode(on: boolean): void {
    this.raw.push(on);
  }
  resume(): void {
    this.paused = false;
  }
  pause(): void {
    this.paused = true;
  }
}

function ask(secret: boolean, ...chunks: string[]): { result: Promise<string | undefined>; output: string[]; input: FakeInput } {
  const input = new FakeInput();
  const output: string[] = [];
  const result = askLine('토큰: ', { secret, input: input as unknown as PromptInput, write: (text) => output.push(text) });
  for (const chunk of chunks) input.emit('data', chunk);
  return { result, output, input };
}

describe('askLine', () => {
  it('secret이면 입력한 글자를 화면에 찍지 않는다', async () => {
    const { result, output } = ask(true, 'sec', 'ret-1\r');
    expect(await result).toBe('secret-1');
    expect(output.join('')).not.toContain('sec');
    expect(output.join('')).toContain('토큰: ');
  });

  it('secret이 아니면 글자를 되비추고 백스페이스를 받는다', async () => {
    const { result, output } = ask(false, 'abx', '\x7f', 'c\r');
    expect(await result).toBe('abc');
    expect(output.join('')).toContain('ab');
  });

  it('붙여넣기(한 덩어리)와 줄바꿈 끝을 받고 제어 문자는 버린다', async () => {
    expect(await ask(true, 'pa\u0001ste\n').result).toBe('paste');
  });

  it('Ctrl-C·Ctrl-D·입력 닫힘은 취소이고 날 모드를 되돌린다', async () => {
    const c = ask(true, 'ab\x03');
    expect(await c.result).toBeUndefined();
    expect(c.input.raw).toEqual([true, false]);
    expect(await ask(true, '\x04').result).toBeUndefined();
    const closed = ask(true, 'ab');
    closed.input.emit('end');
    expect(await closed.result).toBeUndefined();
  });

  it('방향키 같은 이스케이프 열은 값에 들어가지 않는다', async () => {
    expect(await ask(true, 'ab', '\x1b[A', 'c\r').result).toBe('abc');
  });
});
