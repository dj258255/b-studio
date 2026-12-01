/**
 * 터미널에서 한 줄을 묻는다. secret이면 입력한 글자를 화면에 찍지 않는다(접근 토큰).
 * Enter로 끝내고, Ctrl-C·Ctrl-D·입력이 닫히면 취소(undefined)다. 방향키 같은 이스케이프 열은 버린다
 */
export interface PromptInput {
  setEncoding(encoding: BufferEncoding): unknown;
  setRawMode?(on: boolean): unknown;
  on(event: 'data', listener: (chunk: string) => void): unknown;
  on(event: 'end' | 'close', listener: () => void): unknown;
  off(event: 'data', listener: (chunk: string) => void): unknown;
  off(event: 'end' | 'close', listener: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export function askLine(question: string, options: { secret?: boolean; input?: PromptInput; write?: (text: string) => void } = {}): Promise<string | undefined> {
  const input = options.input ?? (process.stdin as unknown as PromptInput);
  const write = options.write ?? ((text: string) => void process.stderr.write(text));
  return new Promise((resolve) => {
    let value = '';
    write(question);
    const finish = (result: string | undefined): void => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onEnd);
      try {
        input.setRawMode?.(false);
      } catch {
        // 이미 닫힌 입력
      }
      input.pause();
      write('\n');
      resolve(result);
    };
    const onEnd = (): void => finish(undefined);
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(value);
        if (char === '\x03' || char === '\x04') return finish(undefined);
        if (char === '\x7f' || char === '\b') {
          if (value.length > 0) {
            value = [...value].slice(0, -1).join('');
            if (!options.secret) write('\b \b');
          }
          continue;
        }
        // 이스케이프 열(방향키 등)은 한 덩어리로 오므로 뒤 글자까지 버린다
        if (char === '\x1b') return;
        if (char < ' ') continue;
        value += char;
        if (!options.secret) write(char);
      }
    };
    input.setEncoding('utf8');
    try {
      input.setRawMode?.(true);
    } catch {
      // 터미널이 아니면 줄 단위로 받는다
    }
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onEnd);
    input.resume();
  });
}
