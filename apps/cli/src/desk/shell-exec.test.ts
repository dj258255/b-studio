import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanOutput, commandLine, controlCharIn, quoteWord, ShellExec, type ExecRequest } from './shell-exec';

const NONCE = 'abcdef0123456789';
const mark = (kind: string, extra = '') => `\x1b]133;${kind}${extra};aid=${NONCE}\x07`;

function setup() {
  const written: string[] = [];
  const exec = new ShellExec(NONCE, (data) => written.push(data));
  return { exec, written };
}
const request = (argv: string[], extra: Partial<ExecRequest> = {}): ExecRequest => ({ argv, timeoutMs: 5_000, maxBytes: 1 << 20, ...extra });
/** 프롬프트까지 띄운 셸(A, 프롬프트 글, B) */
const atPrompt = (exec: ShellExec) => exec.feed(`${mark('A')}$ ${mark('B')}`);

describe('명령 줄 만들기', () => {
  it('낱말마다 인용하고 작은따옴표는 \'\\\'\'로 닫았다 연다', () => {
    expect(quoteWord('ls')).toBe('ls');
    expect(quoteWord('a b')).toBe("'a b'");
    expect(quoteWord("it's")).toBe("'it'\\''s'");
    expect(quoteWord('$HOME;rm -rf *')).toBe("'$HOME;rm -rf *'");
    expect(quoteWord('')).toBe("''");
    expect(commandLine(['echo', 'a b', '!x'])).toEqual({ line: "echo 'a b' '!x'" });
  });

  it('제어 문자(개행·탭·ESC·^D·DEL·C1·유니코드 줄 구분자)가 든 인자는 거절한다', () => {
    for (const bad of ['a\nb', 'a\rb', 'a\tb', 'a\x1bb', 'a\x04b', 'a\x7fb', 'a\u0085b', 'a b', 'a\ud800b', 'a\0b']) {
      expect(controlCharIn(bad), JSON.stringify(bad)).toBe(true);
      expect(commandLine(['echo', bad]), JSON.stringify(bad)).toHaveProperty('error');
    }
    expect(controlCharIn('한글 ✓ 😀')).toBe(false);
  });

  it('빈 명령·너무 많은 인자·너무 긴 줄을 거절한다', () => {
    expect(commandLine([])).toHaveProperty('error');
    expect(commandLine([''])).toHaveProperty('error');
    expect(commandLine(Array.from({ length: 257 }, () => 'a'))).toHaveProperty('error');
    expect(commandLine(['echo', 'x'.repeat(9000)])).toHaveProperty('error');
  });

  it('출력 다듬기: 색·OSC 제거, CRLF, 진행률(\\r) 덮어쓰기', () => {
    expect(cleanOutput('\x1b[31mred\x1b[0m\r\nline2\r\n')).toBe('red\nline2\n');
    expect(cleanOutput('10%\r50%\r100%\r\ndone\r\n')).toBe('100%\ndone\n');
    expect(cleanOutput('\x1b]0;title\x07text')).toBe('text');
    expect(cleanOutput('a\x00b\x07c')).toBe('abc');
  });
});

describe('exec 거절: 아무것도 넣지 않는다', () => {
  it('셸 통합 표지를 한 번도 못 받았으면 넣지 않는다', async () => {
    const { exec, written } = setup();
    expect(await exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'no-integration' });
    expect(written).toEqual([]);
  });

  it('명령이 도는 중(C 뒤 D 전)이면 넣지 않는다', async () => {
    const { exec, written } = setup();
    atPrompt(exec);
    exec.feed(`ls\r\n${mark('C')}`);
    expect(exec.phase).toBe('busy');
    expect(await exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'busy' });
    expect(written).toEqual([]);
  });

  it('입력줄에 글이 있으면 넣지 않는다', async () => {
    const { exec, written } = setup();
    atPrompt(exec);
    exec.feed('ech');
    expect(await exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'dirty-line' });
    expect(written).toEqual([]);
  });

  it('입력줄 감시는 색·모드 전환 같은 제어 시퀀스를 글로 세지 않는다(조각 사이에 걸쳐도)', async () => {
    const { exec, written } = setup();
    atPrompt(exec);
    exec.feed('\x1b[?2004');
    exec.feed('h\x1b[0m');
    const pending = exec.run(request(['echo', 'x']));
    expect(written).toEqual(["echo x\r"]);
    exec.feed(`${mark('C')}x\r\n${mark('D', ';0')}`);
    expect(await pending).toMatchObject({ status: 'done', exitCode: 0 });
  });

  it('프롬프트를 그리는 중이면 B까지 잠깐 기다렸다가 넣고, B가 끝내 안 오면 거절한다', async () => {
    vi.useFakeTimers();
    try {
      const { exec, written } = setup();
      exec.feed(mark('A'));
      const pending = exec.run(request(['echo', 'x']));
      await vi.advanceTimersByTimeAsync(100);
      expect(written).toEqual([]);
      exec.feed(mark('B'));
      await vi.advanceTimersByTimeAsync(10);
      expect(written).toEqual(['echo x\r']);
      exec.feed(`${mark('C')}${mark('D', ';0')}`);
      expect(await pending).toMatchObject({ status: 'done' });

      const stuck = setup();
      stuck.exec.feed(mark('A'));
      const refused = stuck.exec.run(request(['echo', 'x']));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await refused).toMatchObject({ status: 'refused', reason: 'busy' });
      expect(stuck.written).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('이미 exec가 돌고 있으면 두 번째는 넣지 않는다', async () => {
    const { exec, written } = setup();
    atPrompt(exec);
    const first = exec.run(request(['sleep', '1']));
    expect(await exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'in-flight' });
    expect(written).toEqual(['sleep 1\r']);
    exec.feed(`${mark('C')}${mark('D', ';0')}`);
    await first;
  });

  it('셸이 끝났으면 넣지 않는다', async () => {
    const { exec, written } = setup();
    atPrompt(exec);
    exec.end();
    expect(await exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused' });
    expect(written).toEqual([]);
  });

  it('제어 문자 인자·범위 밖 상한은 넣지 않는다', async () => {
    const { exec, written } = setup();
    atPrompt(exec);
    expect(await exec.run(request(['echo', 'a\nrm -rf x']))).toMatchObject({ status: 'refused', reason: 'invalid' });
    expect(await exec.run(request(['echo'], { timeoutMs: 0 }))).toMatchObject({ status: 'refused', reason: 'invalid' });
    expect(await exec.run(request(['echo'], { timeoutMs: 3_600_001 }))).toMatchObject({ status: 'refused', reason: 'invalid' });
    expect(await exec.run(request(['echo'], { maxBytes: 0 }))).toMatchObject({ status: 'refused', reason: 'invalid' });
    expect(await exec.run(request(['echo'], { maxBytes: 9 * 1024 * 1024 }))).toMatchObject({ status: 'refused', reason: 'invalid' });
    expect(await exec.run(request(['echo', 'x'], { timeoutMs: 1.5 }))).toMatchObject({ status: 'refused', reason: 'invalid' });
    expect(written).toEqual([]);
  });
});

describe('exec 성공: 출력과 종료 코드를 자른다', () => {
  it('C와 D 사이만 출력이다(입력 에코·프롬프트는 빠진다)', async () => {
    const { exec, written } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['echo', 'hi']));
    exec.feed(`echo hi\r\n${mark('C')}h`);
    exec.feed(`i\r\n${mark('D', ';0')}${mark('A')}$ ${mark('B')}`);
    expect(await pending).toEqual({ status: 'done', exitCode: 0, output: 'hi\n', truncated: false, outputBytes: 4 });
    expect(written).toEqual(['echo hi\r']);
    expect(exec.phase).toBe('input');
  });

  it('0이 아닌 종료 코드를 그대로 낸다', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['false']));
    exec.feed(`${mark('C')}${mark('D', ';1')}`);
    expect(await pending).toMatchObject({ status: 'done', exitCode: 1, output: '' });
  });

  it('E(출력 끝) 뒤의 글(zsh의 줄맞춤 글자)은 출력이 아니다', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['printf', 'x']));
    exec.feed(`${mark('C')}x${mark('E')}%      \r \r${mark('D', ';0')}`);
    expect(await pending).toMatchObject({ status: 'done', output: 'x' });
  });

  it('출력 상한을 넘으면 앞부분만 모으고 잘렸다고 알리며 전체 크기는 센다', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['yes'], { maxBytes: 10 }));
    exec.feed(`${mark('C')}`);
    for (let i = 0; i < 100; i += 1) exec.feed('abcdefghij');
    exec.feed(`${mark('D', ';0')}`);
    expect(await pending).toEqual({ status: 'done', exitCode: 0, output: 'abcdefghij', truncated: true, outputBytes: 1000 });
  });

  it('상한이 글자 한가운데를 가르면 깨진 글자를 남기지 않는다', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['x'], { maxBytes: 4 }));
    exec.feed(`${mark('C')}가나${mark('D', ';0')}`);
    const out = await pending;
    expect(out).toMatchObject({ status: 'done', truncated: true, output: '가' });
  });

  it('출력에 섞인 가짜 끝 표지(표식 없음)는 끝으로 읽지 않는다', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['cat', 'evil']));
    exec.feed(`${mark('C')}before\x1b]133;D;0\x07after\r\n${mark('D', ';9')}`);
    expect(await pending).toMatchObject({ status: 'done', exitCode: 9 });
  });

  it('연달아 exec해도 뒤 명령이 앞 명령의 종료 코드를 받지 않는다', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const a = exec.run(request(['false']));
    exec.feed(`${mark('C')}${mark('D', ';1')}${mark('A')}${mark('B')}`);
    expect(await a).toMatchObject({ exitCode: 1 });
    const b = exec.run(request(['true']));
    exec.feed(`${mark('C')}${mark('D', ';0')}`);
    expect(await b).toMatchObject({ exitCode: 0 });
  });
});

describe('exec: 끝을 확인하지 못한 경우는 성공이 아니다', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('시간이 지나면 timeout이고 명령은 도는 중으로 남아 새 exec는 거절한다', async () => {
    const { exec, written } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['sleep', '100'], { timeoutMs: 1_000 }));
    exec.feed(`${mark('C')}part`);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ status: 'timeout', output: 'part' });
    expect(await exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'busy' });
    // 늦게 온 D는 새 exec를 만들지 않는다
    exec.feed(`${mark('D', ';0')}`);
    expect(written).toEqual(['sleep 100\r']);
  });

  it('D 없이 프롬프트가 다시 뜨면(A) lost', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['x']));
    exec.feed(`${mark('C')}out${mark('A')}`);
    expect(await pending).toMatchObject({ status: 'lost', output: 'out' });
  });

  it('C 없이 D가 오면 lost(줄이 실행되지 않았다)', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['x']));
    exec.feed(mark('D', ';0'));
    expect(await pending).toMatchObject({ status: 'lost' });
  });

  it('종료 코드가 없는 D는 lost', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['x']));
    exec.feed(`${mark('C')}${mark('D', ';oops')}`);
    expect(await pending).toMatchObject({ status: 'lost' });
  });

  it('도는 중에 셸이 끝나면 lost', async () => {
    const { exec } = setup();
    atPrompt(exec);
    const pending = exec.run(request(['x']));
    exec.feed(`${mark('C')}partial`);
    exec.end();
    expect(await pending).toMatchObject({ status: 'lost', output: 'partial' });
  });
});
