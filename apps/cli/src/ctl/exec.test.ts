import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StudioClient } from '../desk/client';
import { ExecServer, type ExecHost } from '../desk/exec-socket';
import type { ExecOutcome, ExecRequest } from '../desk/shell-exec';
import { FAKE_TOKEN, FakeStudio } from './fake-studio';
import { ctlMain } from './main';
import { EXIT } from './phase';

const dirs: string[] = [];
const servers: ExecServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sockDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'cx-'));
  dirs.push(root);
  return path.join(root, 'sock');
}

interface FakeDesk {
  dir: string;
  calls: Array<{ pane: string; request: ExecRequest }>;
}

/** desk 대신 소켓을 여는 가짜. panes는 id → 그 칸에 exec가 오면 낼 결과(없는 id는 셸 칸이 아님) */
async function fakeDesk(panes: Record<string, ExecOutcome>, options: { dir?: string; pid?: number } = {}): Promise<FakeDesk> {
  const dir = options.dir ?? sockDir();
  const calls: FakeDesk['calls'] = [];
  const host: ExecHost = {
    list: () => Object.keys(panes).map((id) => ({ id, dir: '/w', open: true, state: 'ready' as const })),
    exec: async (pane, request) => {
      calls.push({ pane, request });
      return panes[pane] ?? { status: 'not-shell', message: `${pane}은(는) desk의 셸 칸이 아닙니다` };
    },
  };
  const server = new ExecServer(host);
  servers.push(server);
  expect(await server.listen(dir, options.pid ?? process.pid)).toBe(true);
  return { dir, calls };
}

async function run(args: string[], execDir: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await ctlMain(args, {
    env: {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    execDir,
    connect: async () => {
      throw new Error('exec는 스튜디오에 붙지 않는다');
    },
  });
  return { code, out, err };
}

const done = (output: string, exitCode = 0, extra: Partial<Extract<ExecOutcome, { status: 'done' }>> = {}): ExecOutcome => ({ status: 'done', exitCode, output, truncated: false, outputBytes: output.length, ...extra });

describe('jangseung exec (CLI 쪽)', () => {
  it('옛 자리(.cache/b-studio/desk-exec)의 desk도 찾는다: 새 자리에 빈 폴더가 먼저 생겨도(리눅스 샌드박스가 가리려고 만든 것) 옛 자리를 훑는다 (#1746)', async () => {
    // 소켓 경로 길이 한도(macOS 104바이트) 때문에 짧은 임시 폴더를 쓴다
    const home = mkdtempSync('/tmp/cxh-');
    dirs.push(home);
    mkdirSync(path.join(home, '.cache', 'jangseung', 'desk-exec'), { recursive: true, mode: 0o700 });
    const desk = await fakeDesk({ 'shell:1': done('ok\n') }, { dir: path.join(home, '.cache', 'b-studio', 'desk-exec') });
    const out: string[] = [];
    const err: string[] = [];
    const code = await ctlMain(['exec', '--', 'true'], {
      env: { HOME: home },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      connect: async () => {
        throw new Error('exec는 스튜디오에 붙지 않는다');
      },
    });
    expect({ code, out, err }).toEqual({ code: 0, out: ['ok'], err: [] });
    expect(desk.calls).toHaveLength(1);
  });

  it('명령과 인자를 낱말 배열 그대로 desk에 보내고 출력만 stdout에 쓴다', async () => {
    const desk = await fakeDesk({ 'shell:1': done('line1\nline2\n') });
    const result = await run(['exec', '--', 'echo', '$HOME', 'a b', '--json', '-x'], desk.dir);
    expect(result).toEqual({ code: 0, out: ['line1\nline2'], err: [] });
    // `--` 뒤의 --json·-x는 옵션이 아니라 명령의 인자다
    expect(desk.calls).toEqual([{ pane: 'shell:1', request: { argv: ['echo', '$HOME', 'a b', '--json', '-x'], timeoutMs: 300_000, maxBytes: 1048576 } }]);
  });

  it('--json은 한 줄 JSON이고 0이 아닌 종료 코드는 11, 값은 exitCode에 있다', async () => {
    const desk = await fakeDesk({ 'shell:1': done('oops\n', 4) });
    const result = await run(['exec', '--json', '--', 'make'], desk.dir);
    expect(result.code).toBe(EXIT.commandFailed);
    expect(result.out).toHaveLength(1);
    expect(JSON.parse(result.out[0]!)).toEqual({ ok: true, status: 'done', pane: 'shell:1', desk: process.pid, exitCode: 4, output: 'oops\n', truncated: false, outputBytes: 5 });
    const text = await run(['exec', '--', 'make'], desk.dir);
    expect(text.code).toBe(EXIT.commandFailed);
    expect(text.out).toEqual(['oops']);
    expect(text.err.join('\n')).toContain('종료 코드 4');
  });

  it('출력이 잘렸으면 stderr·JSON에 알린다(종료 코드는 명령의 것)', async () => {
    const desk = await fakeDesk({ 'shell:1': done('abc', 0, { truncated: true, outputBytes: 999 }) });
    const text = await run(['exec', '--max-bytes', '3', '--', 'yes'], desk.dir);
    expect(text.code).toBe(0);
    expect(text.err.join('\n')).toContain('앞부분만');
    expect(JSON.parse((await run(['exec', '--json', '--', 'yes'], desk.dir)).out[0]!)).toMatchObject({ truncated: true, outputBytes: 999 });
  });

  it('desk의 거절은 종료 코드로 옮기고 이유를 stderr에 적는다', async () => {
    const reasons: Array<[ExecOutcome, number]> = [
      [{ status: 'refused', reason: 'busy', message: '앞 명령이 돈다' }, EXIT.shellBusy],
      [{ status: 'refused', reason: 'dirty-line', message: '입력줄에 글' }, EXIT.shellBusy],
      [{ status: 'refused', reason: 'in-flight', message: '다른 exec' }, EXIT.shellBusy],
      [{ status: 'refused', reason: 'no-integration', message: '통합 없음' }, EXIT.noIntegration],
      [{ status: 'refused', reason: 'closed', message: '열려 있지 않음' }, EXIT.paneClosed],
      [{ status: 'refused', reason: 'invalid', message: '제어 문자' }, EXIT.usage],
      [{ status: 'timeout', output: 'part', truncated: false, outputBytes: 4 }, EXIT.timeout],
      [{ status: 'lost', message: '끝을 못 봄', output: '', truncated: false, outputBytes: 0 }, EXIT.execLost],
    ];
    for (const [outcome, code] of reasons) {
      const desk = await fakeDesk({ 'shell:1': outcome });
      const result = await run(['exec', '--', 'x'], desk.dir);
      expect(result.code, JSON.stringify(outcome)).toBe(code);
      expect(result.err.length, JSON.stringify(outcome)).toBeGreaterThan(0);
      servers.pop()!.close();
    }
  });

  it('에이전트 칸 id를 주면 desk가 거절하고(14) --json 오류도 같은 꼴이다', async () => {
    const desk = await fakeDesk({ 'shell:1': done('x') });
    const result = await run(['exec', '--json', '--pane', 'abc123', '--', 'echo', 'x'], desk.dir);
    expect(result.code).toBe(EXIT.notShell);
    expect(JSON.parse(result.out[0]!)).toMatchObject({ ok: false, code: 14 });
    // 보내기는 했지만(판정은 desk가 한다) 셸 칸 표에 없어 실행되지 않았다
    expect(desk.calls.map((call) => call.pane)).toEqual(['abc123']);
  });

  it('타임아웃 결과는 3이고 명령이 계속 돈다고 알린다', async () => {
    const desk = await fakeDesk({ 'shell:1': { status: 'timeout', output: 'part', truncated: false, outputBytes: 4 } });
    const result = await run(['exec', '--timeout', '5', '--', 'sleep', '99'], desk.dir);
    expect(result.code).toBe(EXIT.timeout);
    expect(result.out).toEqual(['part']);
    expect(result.err.join('\n')).toContain('계속 돕니다');
  });

  it('desk가 없으면 7, 셸 칸이 없으면 8', async () => {
    expect((await run(['exec', '--', 'x'], sockDir())).code).toBe(EXIT.unreachable);
    const desk = await fakeDesk({});
    expect((await run(['exec', '--', 'x'], desk.dir)).code).toBe(EXIT.notFound);
  });

  it('셸 칸이 여럿이면 --pane 없이는 고르지 않는다(8)', async () => {
    const desk = await fakeDesk({ 'shell:1': done('a'), 'shell:2': done('b') });
    const none = await run(['exec', '--', 'x'], desk.dir);
    expect(none.code).toBe(EXIT.notFound);
    expect(desk.calls).toEqual([]);
    expect(await run(['exec', '--pane', 'shell:2', '--', 'x'], desk.dir)).toMatchObject({ code: 0, out: ['b'] });
  });

  it('desk가 둘이고 같은 칸 id가 둘 다 있으면 --desk가 있어야 한다', async () => {
    const dir = sockDir();
    await fakeDesk({ 'shell:1': done('first') }, { dir, pid: 1111 });
    const second = await fakeDesk({ 'shell:1': done('second') }, { dir, pid: 2222 });
    expect((await run(['exec', '--pane', 'shell:1', '--', 'x'], dir)).code).toBe(EXIT.notFound);
    expect(await run(['exec', '--desk', '2222', '--pane', 'shell:1', '--', 'x'], dir)).toMatchObject({ code: 0, out: ['second'] });
    expect(second.calls).toHaveLength(1);
  });
});

describe('jangseung exec 사용법(desk에 붙기 전에 거절)', () => {
  const cases: Array<[string, string[]]> = [
    ['`--` 없음', ['exec', 'echo', 'x']],
    ['`--` 뒤가 비었다', ['exec', '--']],
    ['`--` 앞에 낱말', ['exec', 'shell:1', '--', 'echo']],
    ['개행이 든 인자', ['exec', '--', 'echo', 'a\nrm -rf x']],
    ['탭이 든 인자', ['exec', '--', 'echo', 'a\tb']],
    ['ESC가 든 인자', ['exec', '--', 'echo', '\x1b[2J']],
    ['--timeout 0', ['exec', '--timeout', '0', '--', 'x']],
    ['--timeout 3601', ['exec', '--timeout', '3601', '--', 'x']],
    ['--timeout 글자', ['exec', '--timeout', 'abc', '--', 'x']],
    ['--max-bytes 0', ['exec', '--max-bytes', '0', '--', 'x']],
    ['--max-bytes 너무 큼', ['exec', '--max-bytes', '8388609', '--', 'x']],
    ['--desk 0', ['exec', '--desk', '0', '--', 'x']],
    ['exec 밖의 --pane', ['wait', 's1', '--pane', 'shell:1']],
  ];
  for (const [name, args] of cases) {
    it(`${name} → 2`, async () => {
      const desk = await fakeDesk({ 'shell:1': done('x') });
      const result = await run(args, desk.dir);
      expect(result.code).toBe(EXIT.usage);
      expect(desk.calls).toEqual([]);
    });
  }
});

describe('재현: 지금까지의 길로는 셸 칸에 닿지 않는다', () => {
  let studio: FakeStudio;
  beforeEach(async () => {
    studio = new FakeStudio();
    await studio.start();
  });
  afterEach(async () => {
    await studio.close();
  });

  it('keys·read·send는 스튜디오 세션 id만 받는다 — 셸 칸 id(shell:1)는 없는 세션이다(8)', async () => {
    for (const args of [['keys', 'shell:1', 'Enter'], ['read', 'shell:1'], ['send', 'shell:1', 'ls']]) {
      const err: string[] = [];
      const code = await ctlMain(args, { env: {}, out: () => {}, err: (line) => err.push(line), connect: async () => new StudioClient({ origin: `http://127.0.0.1:${studio.port}`, token: FAKE_TOKEN }) });
      expect(code, args.join(' ')).toBe(EXIT.notFound);
      expect(studio.calls.filter((call) => call.includes('terminal'))).toEqual([]);
    }
  });
});
