import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ctlMain } from '../ctl/main';
import { EXIT } from '../ctl/phase';
import { DeskApp, type DeskClient, type DeskIo, type ShellPty, type SpawnShell } from './desk';
import type { DeskItem, DeskTerminalMessage } from './types';

// 진짜 소켓·진짜 DeskApp·진짜 CLI(ctlMain)에 가짜 셸만 끼운다. 가짜 셸은 desk가 넘긴 표식(JANGSEUNG_AID)으로 셸 통합 표지를 낸다
// (진짜 zsh·bash로 표지가 나오는지는 shell-integration.real.test.ts가 본다)

const session = (id: string): DeskItem => ({ kind: 'session', id, title: `요청 ${id}`, projectName: 'shop', state: 'idle', backend: 'claude-code', lastActivityAt: '2026-10-23T00:00:00Z' });

class FakeClient {
  inputs: Array<{ id: string; data: string }> = [];
  constructor(private items: DeskItem[]) {}
  async agents() {
    return { items: this.items };
  }
  async projects() {
    return [{ id: 'p1', name: 'shop' }];
  }
  async rules() {
    return { allowed: ['claude-code'], defaultBackend: 'claude-code' };
  }
  async accounts() {
    return [];
  }
  async open() {}
  async resize() {}
  async input(id: string, data: string) {
    this.inputs.push({ id, data });
  }
  stream(_ids: readonly string[], _on: (id: string, message: DeskTerminalMessage) => void, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve()));
  }
}

class FakeIo implements DeskIo {
  #input: (chunk: string) => void = () => {};
  write() {}
  size() {
    return { cols: 120, rows: 30 };
  }
  onInput(listener: (chunk: string) => void) {
    this.#input = listener;
  }
  onResize() {}
  setRaw() {}
  type(chunk: string) {
    this.#input(chunk);
  }
}

/** 표지를 내는 가짜 셸. 한 줄을 받으면 behavior가 정한 대로 출력과 종료 코드를 낸다 */
class MarkedShell implements ShellPty {
  written: string[] = [];
  killed = false;
  #data: (data: string) => void = () => {};
  #exit: (event: { exitCode: number }) => void = () => {};
  constructor(
    private aid: string | undefined,
    private behavior: (line: string, shell: MarkedShell) => void,
  ) {}
  mark(kind: string, extra = '') {
    return `\x1b]133;${kind}${extra};aid=${this.aid}\x07`;
  }
  write(data: string) {
    this.written.push(data);
    if (data.endsWith('\r')) this.behavior(data.slice(0, -1), this);
  }
  resize() {}
  kill() {
    this.killed = true;
  }
  onData(listener: (data: string) => void) {
    this.#data = listener;
  }
  onExit(listener: (event: { exitCode: number }) => void) {
    this.#exit = listener;
  }
  emit(data: string) {
    this.#data(data);
  }
  prompt() {
    this.emit(`${this.mark('A')}$ ${this.mark('B')}`);
  }
  run(output: string, code: number) {
    this.emit(`\r\n${this.mark('C')}${output}${this.mark('D', `;${code}`)}`);
    this.prompt();
  }
  end(code = 0) {
    this.#exit({ exitCode: code });
  }
}

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(options: { shell?: (aid: string | undefined) => MarkedShell; env?: Record<string, string>; open?: boolean } = {}) {
  const execDir = path.join(temp('dx-'), 'sock');
  const shellTmp = temp('dxs-');
  const client = new FakeClient([session('abc123')]);
  const io = new FakeIo();
  const shells: MarkedShell[] = [];
  const spawns: Array<{ file: string; args: string[]; env: Record<string, string> }> = [];
  const spawnShell: SpawnShell = (file, args, spawn) => {
    spawns.push({ file, args, env: spawn.env });
    const shell = (options.shell ?? ((aid) => new MarkedShell(aid, (line, self) => self.run(`ran:${line}\r\n`, 0))))(spawn.env.JANGSEUNG_AID);
    shells.push(shell);
    return shell;
  };
  const app = new DeskApp(client as unknown as DeskClient, [session('abc123')], io, { spawnShell, shellEnv: options.env ?? { SHELL: '/bin/zsh', HOME: '/home/me', PATH: '/usr/bin' }, shellCwd: '/work/shop', execDir, shellTmp });
  const done = app.run();
  closers.push(async () => {
    for (const shell of shells) shell.end(0);
    io.type('\x02q');
    await Promise.race([done, wait(1000)]);
  });
  await wait(100);
  io.type('\x02c');
  await wait(150);
  // 칸은 기본으로 닫혀 있다. 사람이 Ctrl-b k를 눌러야 스크립트에 열린다
  if (options.open !== false) {
    io.type('\x02k');
    await wait(50);
  }
  const exec = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await ctlMain(['exec', ...args], { env: {}, out: (line) => out.push(line), err: (line) => err.push(line), execDir });
    return { code, out, err };
  };
  return { app, io, client, shells, spawns, exec, execDir, done };
}

describe('jangseung exec → desk의 셸 칸', () => {
  beforeEach(() => {});

  it('프롬프트에 있는 셸 칸에 명령을 넣고 출력과 종료 코드를 받는다', async () => {
    const ctx = await start();
    ctx.shells[0]!.prompt();
    const result = await ctx.exec(['--', 'echo', 'hello world']);
    expect(result).toEqual({ code: EXIT.ok, out: ["ran:echo 'hello world'"], err: [] });
    expect(ctx.shells[0]!.written).toEqual(["echo 'hello world'\r"]);
  });

  it('--json은 한 줄 JSON(상태·칸·종료 코드·출력)이고, 0이 아닌 종료 코드는 11이다', async () => {
    const ctx = await start({ shell: (aid) => new MarkedShell(aid, (_line, self) => self.run('boom\r\n', 3)) });
    ctx.shells[0]!.prompt();
    const result = await ctx.exec(['--json', '--', 'make']);
    expect(result.code).toBe(EXIT.commandFailed);
    expect(JSON.parse(result.out[0]!)).toMatchObject({ ok: true, status: 'done', pane: 'shell:1', exitCode: 3, output: 'boom\n', truncated: false });
  });

  it('에이전트 세션 칸 id를 주면 거절하고(14) 그 세션 터미널에도 셸에도 아무것도 보내지 않는다', async () => {
    const ctx = await start();
    ctx.shells[0]!.prompt();
    const result = await ctx.exec(['--pane', 'abc123', '--', 'echo', 'x']);
    expect(result.code).toBe(EXIT.notShell);
    expect(result.err.join('\n')).toContain('셸 칸이 아닙니다');
    expect(ctx.client.inputs).toEqual([]);
    expect(ctx.shells[0]!.written).toEqual([]);
  });

  it('칸 id가 "shell:" 모양이어도 desk의 셸 칸 표에 없으면 거절한다(문자열 모양으로 판정하지 않는다)', async () => {
    const ctx = await start();
    ctx.shells[0]!.prompt();
    for (const pane of ['shell:2', 'shell:', 'shell:1x', 'SHELL:1', '__proto__', 'constructor']) {
      const result = await ctx.exec(['--pane', pane, '--', 'echo', 'x']);
      expect(result.code, pane).toBe(EXIT.notShell);
    }
    expect(ctx.shells[0]!.written).toEqual([]);
  });

  it('앞 명령이 도는 중이면 거절하고(12) 셸에 아무것도 쓰지 않는다', async () => {
    const ctx = await start();
    ctx.shells[0]!.prompt();
    ctx.shells[0]!.emit(`\r\n${ctx.shells[0]!.mark('C')}`); // 사람이 친 명령이 도는 중
    const result = await ctx.exec(['--', 'echo', 'x']);
    expect(result.code).toBe(EXIT.shellBusy);
    expect(ctx.shells[0]!.written).toEqual([]);
  });

  it('입력줄에 글이 있으면 거절한다(12)', async () => {
    const ctx = await start();
    ctx.shells[0]!.prompt();
    ctx.shells[0]!.emit('rm -r');
    const result = await ctx.exec(['--', 'echo', 'x']);
    expect(result.code).toBe(EXIT.shellBusy);
    expect(ctx.shells[0]!.written).toEqual([]);
  });

  it('표지를 보내지 않는 셸이면 거절한다(13)', async () => {
    const ctx = await start({ env: { SHELL: '/bin/sh', PATH: '/usr/bin' } });
    const result = await ctx.exec(['--', 'echo', 'x']);
    expect(result.code).toBe(EXIT.noIntegration);
    expect(ctx.shells[0]!.written).toEqual([]);
  });

  it('통합을 지원하는 셸이지만 표지가 안 오면(rc가 후크를 덮어씀) 거절한다(13)', async () => {
    const ctx = await start();
    const result = await ctx.exec(['--', 'echo', 'x']);
    expect(result.code).toBe(EXIT.noIntegration);
    expect(ctx.shells[0]!.written).toEqual([]);
  });

  it('끝난 셸 칸은 거절한다(14)', async () => {
    const ctx = await start();
    ctx.shells[0]!.prompt();
    ctx.shells[0]!.end(0);
    const result = await ctx.exec(['--pane', 'shell:1', '--', 'echo', 'x']);
    expect(result.code).toBe(EXIT.notShell);
  });

  it('셸 칸이 없으면 8, desk가 없으면 7이다', async () => {
    const ctx = await start();
    ctx.io.type('\x02x');
    ctx.io.type('y');
    await wait(100);
    const none = await ctx.exec(['--', 'echo', 'x']);
    expect([EXIT.notFound, EXIT.notShell]).toContain(none.code);
    const out: string[] = [];
    const code = await ctlMain(['exec', '--', 'echo', 'x'], { env: {}, out: (line) => out.push(line), err: (line) => out.push(line), execDir: path.join(temp('nodesk-'), 'sock') });
    expect(code).toBe(EXIT.unreachable);
  });

  it('소켓 폴더는 0700, 소켓은 0600이고 desk가 끝나면 사라진다', async () => {
    const ctx = await start();
    const files = [`exec-${process.pid}.sock`];
    const file = path.join(ctx.execDir, files[0]!);
    expect(existsSync(file)).toBe(true);
    expect(statSync(ctx.execDir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    ctx.shells[0]!.end(0);
    ctx.io.type('\x02q');
    await ctx.done;
    expect(existsSync(file)).toBe(false);
  });

  it('셸을 띄울 때 b-studio 변수는 빼고, 표식과 임시 ZDOTDIR만 더하며 사용자의 ZDOTDIR는 따로 넘긴다', async () => {
    const ctx = await start({ env: { SHELL: '/bin/zsh', HOME: '/home/me', PATH: '/usr/bin', ZDOTDIR: '/home/me/.config/zsh', JANGSEUNG_GATE_TOKEN: 'secret', B_STUDIO_GATE_TOKEN: 'legacy-secret' } });
    const { file, args, env } = ctx.spawns[0]!;
    expect([file, args]).toEqual(['/bin/zsh', ['-l']]);
    expect(env.JANGSEUNG_AID).toMatch(/^[0-9a-f]{32}$/);
    expect(env.JANGSEUNG_USER_ZDOTDIR).toBe('/home/me/.config/zsh');
    expect(env.ZDOTDIR).not.toBe('/home/me/.config/zsh');
    // 셸 칸에 더한 표식(JANGSEUNG_AID·JANGSEUNG_USER_ZDOTDIR)만 남고, 넘겨받은 새 이름·옛 이름의 내부 변수는 없다
    expect(Object.keys(env).filter((name) => name.startsWith('JANGSEUNG_') && name !== 'JANGSEUNG_AID' && name !== 'JANGSEUNG_USER_ZDOTDIR')).toEqual([]);
    expect(Object.keys(env).filter((name) => name.startsWith('B_STUDIO_'))).toEqual([]);
    expect(env.PATH).toBe('/usr/bin');
  });

  it('칸은 기본으로 닫혀 있어 exec를 거절하고(16) 셸에 아무것도 쓰지 않는다', async () => {
    const ctx = await start({ open: false });
    ctx.shells[0]!.prompt();
    const result = await ctx.exec(['--', 'echo', 'x']);
    expect(result.code).toBe(EXIT.paneClosed);
    expect(result.err.join('\n')).toContain('Ctrl-b k');
    expect(ctx.shells[0]!.written).toEqual([]);
  });

  it('사람이 Ctrl-b k로 열면 되고, 다시 누르면 닫혀 거절한다', async () => {
    const ctx = await start({ open: false });
    ctx.shells[0]!.prompt();
    ctx.io.type('\x02k');
    await wait(50);
    expect((await ctx.exec(['--', 'echo', 'a'])).code).toBe(EXIT.ok);
    ctx.io.type('\x02k');
    await wait(50);
    expect((await ctx.exec(['--', 'echo', 'b'])).code).toBe(EXIT.paneClosed);
    expect(ctx.shells[0]!.written).toEqual(['echo a\r']);
  });

  it('list는 칸마다 열림 여부를 돌려준다', async () => {
    const ctx = await start({ open: false });
    const sockFile = path.join(ctx.execDir, `exec-${process.pid}.sock`);
    const { callDesk } = await import('./exec-socket');
    expect(await callDesk(sockFile, { op: 'list' }, 2000)).toMatchObject({ shells: [{ id: 'shell:1', open: false }] });
    ctx.io.type('\x02k');
    await wait(50);
    expect(await callDesk(sockFile, { op: 'list' }, 2000)).toMatchObject({ shells: [{ id: 'shell:1', open: true }] });
  });

  it('소켓 요청·셸 출력(이스케이프 시퀀스 포함)으로는 열리지 않는다', async () => {
    const ctx = await start({ open: false });
    const shell = ctx.shells[0]!;
    shell.prompt();
    const sockFile = path.join(ctx.execDir, `exec-${process.pid}.sock`);
    const { callDesk } = await import('./exec-socket');
    for (const body of [{ op: 'open', pane: 'shell:1' }, { op: 'exec', pane: 'shell:1', open: true, argv: ['x'], timeoutMs: 1000, maxBytes: 10 }, { op: 'list', open: true }]) {
      await callDesk(sockFile, body, 2000);
    }
    // 셸이 낸 출력: 그 키 시퀀스와 우리 표지 모양의 글, 열림을 뜻하는 말
    shell.emit('\x02k\x1b]133;K;open\x07open script\r\n');
    await wait(50);
    expect((await ctx.exec(['--', 'echo', 'x'])).code).toBe(EXIT.paneClosed);
    expect(shell.written).toEqual([]);
  });

  it('셸이 끝나면 열림도 없어지고 desk를 다시 켜면 닫힘이다(디스크에 남기지 않는다)', async () => {
    const ctx = await start();
    ctx.shells[0]!.prompt();
    ctx.shells[0]!.end(0);
    const ended = await ctx.exec(['--pane', 'shell:1', '--', 'echo', 'x']);
    expect(ended.code).toBe(EXIT.notShell);
    const again = await start({ open: false });
    again.shells[0]!.prompt();
    expect((await again.exec(['--', 'echo', 'x'])).code).toBe(EXIT.paneClosed);
  });

  it('에이전트 칸에서 Ctrl-b k는 셸 칸이 아니라는 안내만 낸다', async () => {
    const ctx = await start({ open: false });
    ctx.io.type('\x02x');
    ctx.io.type('y');
    await wait(50);
    ctx.io.type('\x02k');
    await wait(50);
    expect(ctx.shells[0]!.written).toEqual([]);
  });
});
