import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callDesk, ensureExecDir, ExecServer, findDeskSockets, parseRequest, type ExecHost } from './exec-socket';

const dirs: string[] = [];
const servers: ExecServer[] = [];
const temp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'xs-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const host = (calls: unknown[] = []): ExecHost => ({
  list: () => [{ id: 'shell:1', dir: '/w', open: true, state: 'ready' }],
  exec: async (pane, request) => {
    calls.push({ pane, request });
    return { status: 'done', exitCode: 0, output: 'ok\n', truncated: false, outputBytes: 3 };
  },
});

async function serve(h: ExecHost = host()) {
  const dir = path.join(temp(), 'sock');
  const server = new ExecServer(h);
  servers.push(server);
  expect(await server.listen(dir, 4242)).toBe(true);
  return { dir, server, file: server.file! };
}

describe('요청 검사', () => {
  const ok = { v: 1, op: 'exec', pane: 'shell:1', argv: ['echo'], timeoutMs: 1000, maxBytes: 10 };
  it('올바른 요청은 통과한다', () => {
    expect(parseRequest(JSON.stringify(ok))).toEqual({ op: 'exec', pane: 'shell:1', request: { argv: ['echo'], timeoutMs: 1000, maxBytes: 10 } });
    expect(parseRequest(JSON.stringify({ v: 1, op: 'list' }))).toEqual({ op: 'list' });
  });
  it('모양이 틀리면 거절한다', () => {
    const bad: unknown[] = [
      'not json',
      '[]',
      'null',
      { ...ok, v: 2 },
      { ...ok, op: 'rm' },
      { ...ok, pane: '' },
      { ...ok, pane: 'x'.repeat(65) },
      { ...ok, pane: 5 },
      { ...ok, argv: 'echo' },
      { ...ok, argv: ['echo', 5] },
      { ...ok, timeoutMs: '1000' },
      { ...ok, maxBytes: undefined },
    ];
    for (const value of bad) expect(parseRequest(typeof value === 'string' ? value : JSON.stringify(value)), JSON.stringify(value)).toHaveProperty('error');
  });
});

describe('소켓', () => {
  it('폴더는 0700, 소켓은 0600으로 열고 list·exec를 한 연결에 하나씩 받는다', async () => {
    const calls: unknown[] = [];
    const { dir, file } = await serve(host(calls));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(findDeskSockets(dir)).toEqual([{ pid: 4242, file }]);
    expect(await callDesk(file, { op: 'list' }, 2000)).toEqual({ ok: true, shells: [{ id: 'shell:1', dir: '/w', open: true, state: 'ready' }] });
    const reply = await callDesk(file, { op: 'exec', pane: 'shell:1', argv: ['echo'], timeoutMs: 1000, maxBytes: 10 }, 2000);
    expect(reply).toMatchObject({ ok: true, result: { status: 'done', exitCode: 0 } });
    expect(calls).toHaveLength(1);
  });

  it('틀린 요청에는 오류로 답하고 host를 부르지 않는다', async () => {
    const calls: unknown[] = [];
    const { file } = await serve(host(calls));
    const reply = await callDesk(file, { op: 'exec', pane: 5 }, 2000);
    expect(reply).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it('요청이 상한(64KiB)을 넘으면 개행을 기다리지 않고 거절한다', async () => {
    const calls: unknown[] = [];
    const { file } = await serve(host(calls));
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(file);
      let got = '';
      socket.on('data', (chunk) => (got += chunk.toString()));
      socket.on('close', () => resolve(got));
      socket.on('error', reject);
      socket.on('connect', () => socket.write('x'.repeat(70 * 1024)));
    });
    expect(JSON.parse(answer)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it('host가 던져도 desk는 죽지 않고 오류로 답한다', async () => {
    const { file } = await serve({ list: () => [], exec: async () => Promise.reject(new Error('깨짐')) });
    expect(await callDesk(file, { op: 'exec', pane: 'a', argv: ['x'], timeoutMs: 1000, maxBytes: 1 }, 2000)).toEqual({ ok: false, error: '깨짐' });
  });

  it('close하면 소켓 파일이 사라진다', async () => {
    const { dir, server } = await serve();
    server.close();
    expect(findDeskSockets(dir)).toEqual([]);
  });

  it('같은 pid로 살아 있는 소켓이 있으면 덮어쓰지 않는다', async () => {
    const { dir } = await serve();
    const other = new ExecServer(host());
    servers.push(other);
    expect(await other.listen(dir, 4242)).toBe(false);
  });
});

describe('안전하지 않은 폴더·소켓은 붙지 않는다', () => {
  it('다른 사람이 쓸 수 있는 폴더·링크·권한이 넓은 소켓·소켓이 아닌 파일은 후보에서 뺀다', async () => {
    const { dir } = await serve();
    expect(findDeskSockets(dir)).toHaveLength(1);
    chmodSync(dir, 0o777);
    expect(findDeskSockets(dir)).toEqual([]);
    chmodSync(dir, 0o700);
    writeFileSync(path.join(dir, 'exec-7.sock'), 'not a socket');
    expect(findDeskSockets(dir)).toHaveLength(1);
    const link = path.join(temp(), 'link');
    symlinkSync(dir, link);
    expect(findDeskSockets(link)).toEqual([]);
    chmodSync(path.join(dir, 'exec-4242.sock'), 0o666);
    expect(findDeskSockets(dir)).toEqual([]);
  });

  it('ensureExecDir은 느슨한 폴더를 0700으로 조이고 링크·파일이면 거절한다', () => {
    const root = temp();
    const loose = path.join(root, 'loose');
    mkdirSync(loose, { mode: 0o777 });
    chmodSync(loose, 0o777);
    expect(ensureExecDir(loose)).toBe(loose);
    expect(statSync(loose).mode & 0o777).toBe(0o700);
    const target = path.join(root, 'target');
    mkdirSync(target);
    const link = path.join(root, 'link');
    symlinkSync(target, link);
    expect(ensureExecDir(link)).toBeUndefined();
    const file = path.join(root, 'file');
    writeFileSync(file, 'x');
    expect(ensureExecDir(file)).toBeUndefined();
  });
});
