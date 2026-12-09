/**
 * 인증을 켠 원격 서버에 desk가 붙는 흐름을 가짜 인증 서버(FakeStudio의 auth 모드)로 시험한다:
 * 로그인 → 세션 목록 → 터미널 입력 → 다른 사람 세션의 쓰기 403 표시, 쿠키 저장·재사용·401 뒤 다시 로그인·로그아웃,
 * 쿠키는 받은 출처에만 가는 것(리다이렉트), 평문 http 경고
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_TOKEN, FakeStudio } from '../ctl/fake-studio';
import { StudioClient, StudioRequestError } from './client';
import { DeskApp, type DeskIo } from './desk';
import { stripAnsi } from './screen';
import { connectRemote, logoutRemote, type RemoteDeps } from './remote-desk';
import { loadStoredSession, saveStoredSession } from './remote-store';

let studio: FakeStudio;
let configDir: string;
let origin: string;
const said: string[] = [];
const asked: Array<{ question: string; secret: boolean }> = [];
const extraServers: Server[] = [];

const USERS = { beomsu: 'secret-token', other: 'other-token' };

beforeEach(async () => {
  studio = new FakeStudio();
  studio.options.auth = { users: USERS, cookieMaxAge: 3600 };
  await studio.start();
  origin = `http://127.0.0.1:${studio.port}`;
  configDir = mkdtempSync(join(tmpdir(), 'desk-remote-'));
  said.length = 0;
  asked.length = 0;
});
afterEach(async () => {
  await studio.close();
  for (const server of extraServers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(configDir, { recursive: true, force: true });
});

function deps(extra: Partial<RemoteDeps> & { answers?: Array<string | undefined> } = {}): RemoteDeps {
  const answers = [...(extra.answers ?? [])];
  return {
    env: { JANGSEUNG_USER: 'beomsu', JANGSEUNG_TOKEN: 'secret-token' },
    configDir,
    say: (line) => said.push(line),
    ask: async (question, secret) => {
      asked.push({ question, secret });
      return answers.shift();
    },
    ...extra,
  };
}

const loginCount = () => studio.calls.filter((call) => call === 'POST /api/auth/login').length;

describe('로그인 → 목록 → 터미널 입력 → 남의 세션 쓰기 403', () => {
  it('환경 변수로 로그인해 목록을 받고, 내 세션에는 쓰고, 다른 사람의 세션에는 서버가 403으로 거절한다', async () => {
    const mine = studio.addSession({ id: 'mine', title: '내 세션' });
    mine.owner = 'beomsu';
    const theirs = studio.addSession({ id: 'theirs', title: '남의 세션' });
    theirs.owner = 'other';

    const result = await connectRemote(origin, deps());
    if ('error' in result) throw new Error(result.error);
    expect(result.first.items.map((entry) => entry.id).sort()).toEqual(['mine', 'theirs']);
    expect(loginCount()).toBe(1);

    await result.client.input('mine', 'hello');
    expect(mine.inputs).toEqual(['hello']);

    const rejected = await result.client.input('theirs', 'x').catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(StudioRequestError);
    expect((rejected as StudioRequestError).status).toBe(403);
    expect((rejected as StudioRequestError).message).toBe('다른 사람이 만든 세션에는 쓸 수 없습니다');
    expect(theirs.inputs).toEqual([]);

    // 남의 세션도 보기(출력 통로)는 서버가 허락하는 대로 된다
    const controller = new AbortController();
    const seen: unknown[] = [];
    studio.draw('theirs', '남의 화면\n');
    const streaming = result.client.stream(['theirs'], (_id, message) => void seen.push(message), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await streaming;
    expect(seen.length).toBeGreaterThan(0);

    // 닫기도 서버가 답하는 대로 된다
    await result.client.stop('mine');
    expect(studio.sessions.get('mine')!.item.state).toBe('stopped');
  });

  it('화면은 서버의 403 글을 그대로 보여 준다', async () => {
    const theirs = studio.addSession({ id: 'theirs', title: '남의 세션' }, '남의 화면\n');
    theirs.owner = 'other';
    const result = await connectRemote(origin, deps());
    if ('error' in result) throw new Error(result.error);

    const out: string[] = [];
    let feed: (chunk: string) => void = () => {};
    const io: DeskIo = {
      write: (data) => void out.push(data),
      size: () => ({ cols: 120, rows: 40 }),
      onInput: (listener) => (feed = listener),
      onResize: () => {},
      setRaw: () => {},
    };
    const app = new DeskApp(result.client, result.first.items, io, { animate: false });
    const done = app.run();
    const screen = (): string => {
      const rows: string[] = [];
      for (const chunk of out) for (const match of chunk.matchAll(/\x1b\[(\d+);1H([^\x1b]*(?:\x1b(?!\[\d+;1H)[^\x1b]*)*)/g)) rows[Number(match[1]) - 1] = stripAnsi(match[2]!);
      return rows.join('\n');
    };
    const until = async (predicate: () => boolean): Promise<void> => {
      for (let i = 0; i < 100 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 30));
    };
    feed('\x02\r');
    await until(() => screen().includes('남의 화면'));
    feed('x');
    await until(() => screen().includes('입력을 보내지 못했습니다'));
    expect(screen()).toContain('입력을 보내지 못했습니다: 다른 사람이 만든 세션에는 쓸 수 없습니다');
    expect(theirs.inputs).toEqual([]);
    feed('\x02q');
    await done;
  });
});

describe('접근 토큰을 묻는 로그인', () => {
  it('환경 변수가 없으면 이름은 보이게, 토큰은 가리고 물으며, 토큰은 저장·출력하지 않는다', async () => {
    const result = await connectRemote(origin, deps({ env: {}, answers: ['beomsu', 'secret-token'] }));
    expect('client' in result).toBe(true);
    expect(asked.map((entry) => entry.secret)).toEqual([false, true]);
    const everything = [...said, readFileSync(join(configDir, 'remote', 'sessions.json'), 'utf8')].join('\n');
    expect(everything).not.toContain('secret-token');
  });

  it('틀리면 다시 묻고(최대 3번), 취소하면 멈춘다', async () => {
    const retried = await connectRemote(origin, deps({ env: {}, answers: ['beomsu', 'wrong', 'beomsu', 'secret-token'] }));
    expect('client' in retried).toBe(true);
    expect(loginCount()).toBe(2);

    await rmSyncStore();
    const cancelled = await connectRemote(origin, deps({ env: {}, answers: ['beomsu', undefined] }));
    expect(cancelled).toMatchObject({ error: '로그인을 취소했습니다', code: 1 });
  });

  it('환경 변수로만 준 틀린 값은 같은 값을 다시 보내지 않고 실패한다(잠금을 부르지 않는다)', async () => {
    const result = await connectRemote(origin, deps({ env: { JANGSEUNG_USER: 'beomsu', JANGSEUNG_TOKEN: 'wrong' } }));
    expect(result).toMatchObject({ code: 1 });
    expect(loginCount()).toBe(1);
    expect(JSON.stringify(result)).not.toContain('wrong');
    expect(asked).toEqual([]);
  });

  it('토큰은 명령 인자로 받는 길이 없다(connectRemote는 환경 변수와 묻기만 쓴다)', () => {
    expect(connectRemote.length).toBe(2);
    expect(readFileSync(new URL('./remote-desk.ts', import.meta.url), 'utf8')).not.toMatch(/options\.token|--token/);
  });
});

async function rmSyncStore(): Promise<void> {
  rmSync(join(configDir, 'remote'), { recursive: true, force: true });
}

describe('세션 쿠키 저장과 재사용', () => {
  it('다음 실행은 저장된 쿠키로 로그인 없이 붙는다', async () => {
    const first = await connectRemote(origin, deps());
    expect('client' in first).toBe(true);
    expect(loginCount()).toBe(1);
    const second = await connectRemote(origin, deps({ env: {} }));
    expect('client' in second).toBe(true);
    expect(loginCount()).toBe(1);
    expect(asked).toEqual([]);
    // 만료 시각을 Max-Age로 같이 저장했다
    expect(loadStoredSession(configDir, origin).session?.expiresAt).toBeGreaterThan(Date.now());
  });

  it('서버가 401로 거절하면 그 항목을 지우고 다시 로그인한다', async () => {
    await connectRemote(origin, deps());
    const stale = loadStoredSession(configDir, origin).session!.cookie;
    studio.sessionUsers.clear(); // 서버가 세션을 잃었다(재시작·로그아웃·만료)
    const again = await connectRemote(origin, deps());
    expect('client' in again).toBe(true);
    expect(loginCount()).toBe(2);
    expect(said.join('\n')).toContain('다시 로그인');
    const fresh = loadStoredSession(configDir, origin).session!.cookie;
    expect(fresh).not.toBe(stale);
  });

  it('실행 도중 401을 받으면 저장된 로그인을 지우고 다시 실행하라고 알린다', async () => {
    const result = await connectRemote(origin, deps());
    if ('error' in result) throw new Error(result.error);
    studio.sessionUsers.clear();
    const error = (await result.client.agents().catch((caught: unknown) => caught)) as StudioRequestError;
    expect(error).toMatchObject({ status: 401 });
    expect(error.message).toContain('다시 실행');
    expect(loadStoredSession(configDir, origin).session).toBeUndefined();
  });

  it('실행 도중 401이어도 그 사이 다른 곳에서 새로 저장한 로그인은 지우지 않는다', async () => {
    const result = await connectRemote(origin, deps());
    if ('error' in result) throw new Error(result.error);
    saveStoredSession(configDir, origin, { cookie: 'b_studio_session=newer.login' });
    studio.sessionUsers.clear();
    await expect(result.client.agents()).rejects.toMatchObject({ status: 401 });
    expect(loadStoredSession(configDir, origin).session?.cookie).toBe('b_studio_session=newer.login');
  });

  it('만료 시각이 지난 저장 항목은 쓰지 않고 로그인한다', async () => {
    saveStoredSession(configDir, origin, { cookie: 'b_studio_session=stale.value', expiresAt: Date.now() - 1000 });
    const result = await connectRemote(origin, deps());
    expect('client' in result).toBe(true);
    expect(studio.calls.filter((call) => call === 'GET /api/agents')).toHaveLength(1);
    expect(loginCount()).toBe(1);
  });

  it('깨진 파일이면 까닭을 알리고 다시 로그인한다', async () => {
    await connectRemote(origin, deps());
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(configDir, 'remote', 'sessions.json'), '{broken', { mode: 0o600 });
    said.length = 0;
    const result = await connectRemote(origin, deps());
    expect('client' in result).toBe(true);
    expect(said.join('\n')).toContain('깨져');
    expect(loginCount()).toBe(2);
  });

  it('저장된 쿠키는 다른 서버에는 쓰지 않는다(출처가 정확히 같을 때만)', async () => {
    await connectRemote(origin, deps());
    const other = new FakeStudio();
    other.options.auth = { users: USERS };
    await other.start();
    try {
      const result = await connectRemote(`http://127.0.0.1:${other.port}`, deps());
      expect('client' in result).toBe(true);
      // 다른 포트의 서버는 저장된 쿠키를 받지 못해 자기 로그인을 거쳤다
      expect(other.calls[0]).toBe('POST /api/auth/login');
    } finally {
      await other.close();
    }
  });
});

describe('쿠키는 받은 출처에만 간다', () => {
  async function recorder(): Promise<{ origin: string; hits: string[] }> {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url} cookie=${req.headers.cookie ?? ''}`);
      res.end('{}');
    });
    extraServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
  }

  it('로그인 요청이 다른 출처로 302 되면 따라가지 않고 이름·토큰을 보내지 않는다', async () => {
    const other = await recorder();
    studio.options.redirectTo = `${other.origin}/api/auth/login`;
    const result = await connectRemote(origin, deps());
    expect(result).toMatchObject({ code: 1 });
    expect('error' in result && result.error).toContain('다른 주소');
    expect(other.hits).toEqual([]);
    expect(existsSync(join(configDir, 'remote'))).toBe(false);
  });

  it('로그인한 뒤 요청(목록·입력·출력 통로)이 다른 출처로 302 되어도 쿠키가 그쪽으로 가지 않는다', async () => {
    studio.addSession({ id: 's1' }).owner = 'beomsu';
    const result = await connectRemote(origin, deps());
    if ('error' in result) throw new Error(result.error);
    const other = await recorder();
    studio.options.redirectTo = `${other.origin}/steal`;
    await expect(result.client.agents()).rejects.toMatchObject({ status: 302 });
    await expect(result.client.input('s1', 'x')).rejects.toMatchObject({ status: 302 });
    await expect(result.client.stream(['s1'], () => {}, new AbortController().signal)).rejects.toThrow(/다른 주소/);
    await expect(result.client.agentsStream(() => {}, new AbortController().signal)).rejects.toThrow(/다른 주소/);
    await expect(result.client.sessionEvents('s1', () => {}, new AbortController().signal)).rejects.toThrow(/다른 주소/);
    expect(other.hits).toEqual([]);
    // 302는 로그인이 끝난 것이 아니라 저장된 로그인을 지우지 않는다
    expect(loadStoredSession(configDir, origin).session).toBeDefined();
  });

  it('로컬 토큰 연결(--url 없음)은 예전 그대로다: 쿠키는 로컬 토큰이고 401도 서버 글 그대로다', async () => {
    const local = new FakeStudio();
    await local.start();
    try {
      const client = new StudioClient({ origin: `http://127.0.0.1:${local.port}`, token: FAKE_TOKEN });
      expect((await client.agents()).items).toEqual([]);
      const wrong = new StudioClient({ origin: `http://127.0.0.1:${local.port}`, token: 'wrong' });
      const error = (await wrong.agents().catch((caught: unknown) => caught)) as StudioRequestError;
      expect(error.status).toBe(403);
      expect(error.message).toContain('jangseung launch');
      expect(local.calls).not.toContain('POST /api/auth/login');
    } finally {
      await local.close();
    }
  });
});

describe('이상한 쿠키 값', () => {
  it('서버가 이름이 다른 쿠키나 이상한 값을 주면 저장하지도 쓰지도 않는다', async () => {
    for (const lines of [['other=abc; Path=/'], ['b_studio_session=a b; Path=/'], ['b_studio_session=a"b; Path=/']]) {
      studio.options.loginSetCookie = lines;
      const result = await connectRemote(origin, deps());
      expect(result).toMatchObject({ code: 1 });
      expect(existsSync(join(configDir, 'remote'))).toBe(false);
    }
  });

  it('저장 파일에 줄바꿈이 든 쿠키가 있어도 쓰지 않고 로그인한다', async () => {
    const { mkdirSync, writeFileSync, chmodSync } = await import('node:fs');
    mkdirSync(join(configDir, 'remote'), { recursive: true, mode: 0o700 });
    chmodSync(join(configDir, 'remote'), 0o700);
    writeFileSync(join(configDir, 'remote', 'sessions.json'), JSON.stringify({ version: 1, origins: { [origin]: { cookie: 'b_studio_session=x\r\nX-Injected: 1' } } }), { mode: 0o600 });
    const result = await connectRemote(origin, deps());
    expect('client' in result).toBe(true);
    expect(loginCount()).toBe(1);
  });

  it('StudioClient는 이상한 쿠키로는 만들어지지 않는다', () => {
    for (const cookie of ['b_studio_session=a\r\nX: 1', 'b_studio_session=a;b', 'other=abc', '']) {
      expect(() => new StudioClient({ origin, token: '', cookie })).toThrow();
    }
  });
});

describe('평문 http 경고', () => {
  it('이 컴퓨터가 아닌 http 주소는 로그인 요청 전에 알리고(막지는 않는다), 이 컴퓨터 주소는 알리지 않는다', async () => {
    const order: string[] = [];
    const fetchImpl = (async () => {
      order.push('fetch');
      throw new Error('connection refused');
    }) as unknown as typeof fetch;
    const result = await connectRemote('http://studio.example.com:3000', deps({ fetchImpl, say: (line) => void order.push(`say:${line.slice(0, 18)}`) }));
    expect(order[0]).toMatch(/^say:http:\/\/studio\./);
    expect(order[1]).toBe('fetch');
    expect(result).toMatchObject({ code: 1 });

    said.length = 0;
    await connectRemote(origin, deps());
    expect(said.join('\n')).not.toContain('암호화하지 않은');
  });

  it('주소가 http(s)://주소:포트 꼴이 아니면 사용법 오류다', async () => {
    expect(await connectRemote('ftp://x', deps())).toMatchObject({ code: 2 });
    expect(await connectRemote('http://x/path', deps())).toMatchObject({ code: 2 });
  });
});

describe('로그아웃', () => {
  it('서버의 세션을 끝내고 저장된 쿠키를 지운다(서버는 그 쿠키를 더는 받지 않는다)', async () => {
    const result = await connectRemote(origin, deps());
    if ('error' in result) throw new Error(result.error);
    const cookie = loadStoredSession(configDir, origin).session!.cookie;
    expect(await logoutRemote(origin, deps())).toBe(0);
    expect(studio.requestUsers).toEqual(['logout:beomsu']);
    expect(loadStoredSession(configDir, origin).session).toBeUndefined();
    expect(studio.sessionUsers.has(cookie.split('=')[1]!)).toBe(false);
    await expect(result.client.agents()).rejects.toMatchObject({ status: 401 });
  });

  it('저장된 로그인이 없으면 서버를 부르지 않고 알린다', async () => {
    expect(await logoutRemote(origin, deps())).toBe(0);
    expect(studio.calls).toEqual([]);
    expect(said.join('\n')).toContain('저장된 로그인이 없습니다');
  });

  it('서버가 닿지 않아도 로컬 항목은 지우고, 서버 세션이 남았다고 알리며 실패 코드를 준다', async () => {
    await connectRemote(origin, deps());
    await studio.close();
    expect(await logoutRemote(origin, deps())).toBe(1);
    expect(loadStoredSession(configDir, origin).session).toBeUndefined();
    expect(said.join('\n')).toContain('서버의 세션은 끝내지 못했습니다');
    studio = new FakeStudio();
    await studio.start();
  });

  it('로그아웃 요청도 다른 출처로 따라가지 않는다', async () => {
    await connectRemote(origin, deps());
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.headers.cookie ?? '');
      res.end();
    });
    extraServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    studio.options.redirectTo = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    expect(await logoutRemote(origin, deps())).toBe(1);
    expect(hits).toEqual([]);
    expect(loadStoredSession(configDir, origin).session).toBeUndefined();
  });
});
