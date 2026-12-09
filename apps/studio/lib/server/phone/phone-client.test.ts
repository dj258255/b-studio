import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryPhoneStore, PhoneClient, PhoneClientError, PhoneSessions, ScreenText, type AgentItem, type TerminalEvent } from '@jangseung/phone-client';

/**
 * 휴대폰 앱의 통신 클라이언트(packages/phone-client)를 진짜 서버 통로(PhoneGateway + 127.0.0.1 임시 포트의 귀)에 붙여 왕복한다.
 * 라우트 표는 진짜 터미널 라우트와 접근 검사를 쓰고, 세션 표·터미널 동작·목록(/api/agents)만 가짜다. 실제 LAN 주소에는 바인드하지 않는다
 */
const mocks = vi.hoisted(() => ({
  sessions: new Map<string, { owner?: string; projectId: string }>(),
  writes: [] as string[],
  onWrite: (() => {}) as (data: string) => void,
  subscribers: new Set<(message: unknown) => void>(),
  replay: [] as unknown[],
}));

vi.mock('@/lib/server/sessions', () => ({
  getSnapshot: (id: string) => mocks.sessions.get(id),
  recoverSessions: async () => {},
  sessionTerminalTarget: (id: string) => ({ sandboxId: `studio-${id}`, root: `/work/${id}`, projectId: 'orders' }),
  noteHumanTerminalInput: () => {},
}));
vi.mock('@/lib/server/session-terminal', () => ({
  MAX_TERMINAL_INPUT: 256 * 1024,
  openSessionTerminal: async () => ({ initialPromptUsed: false }),
  writeSessionTerminal: (_id: string, data: string) => {
    mocks.writes.push(data);
    mocks.onWrite(data);
  },
  resizeSessionTerminal: async () => {},
  closeSessionTerminal: () => {},
  subscribeSessionTerminal: (_id: string, listener: (message: unknown) => void) => {
    for (const message of mocks.replay) listener(message);
    mocks.subscribers.add(listener);
    return () => mocks.subscribers.delete(listener);
  },
}));

import { createRouteDispatcher } from '../../../server/app';
import { POST as terminalPost, GET as terminalGet } from '../../../app/api/sessions/[id]/terminal/route';
import { phoneGateway, setPhoneDispatcher, startPhoneListener, stopPhoneListener } from './listener';
import { createPairingCode, resetPhoneState, serverKeys, writeSettings } from './state';

let dir: string;
const route = (pattern: string, module: Record<string, unknown>) => ({ pattern, load: () => Promise.resolve(module) });

// 가짜 /api/agents: 목록과, 목록 흐름에 흘릴 통로
let items: AgentItem[] = [];
const agentStreams = new Set<ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();
const pushAgents = (message: unknown) => {
  for (const controller of agentStreams) controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`));
};
const item = (patch: Partial<AgentItem> = {}): AgentItem => ({
  kind: 'session',
  id: 'kimses01',
  title: '주문 화면',
  projectName: 'orders',
  state: 'working',
  lastActivityAt: '2026-11-30T00:00:00.000Z',
  terminal: { cli: 'up' },
  gate: { state: 'none', checkpoints: 0 },
  ...patch,
});

const routes = [
  route('/api/agents', { GET: () => Response.json({ items }) }),
  route('/api/agents/stream', {
    GET: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            agentStreams.add(controller);
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'full', items })}\n\n`));
          },
          cancel() {},
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  }),
  route('/api/sessions/[id]/status', { GET: () => Response.json({ state: 'working' }) }),
  route('/api/sessions/[id]/changes', { GET: () => Response.json({ files: [{ file: 'a.ts', change: 'modified', patch: '@@ -1 +1 @@\n-a\n+b', added: 1, removed: 1 }], truncated: false }) }),
  route('/api/sessions/[id]/terminal', { GET: terminalGet, POST: terminalPost }),
];

const fast = { enterGapMs: 1, confirmMs: 300, confirmPollMs: 20, keyGapMs: 1, retryMs: 20, maxFailures: 3, readWaitMs: 400 };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'b-studio-phone-client-test-'));
  vi.stubEnv('JANGSEUNG_PHONE_DIR', path.join(dir, 'phone'));
  vi.stubEnv('JANGSEUNG_LOCAL_TOKEN_FILE', path.join(dir, 'local-token'));
  vi.stubEnv('JANGSEUNG_AUTH_STATE_DIR', path.join(dir, 'auth'));
  vi.stubEnv('JANGSEUNG_PHONE_HOSTS', '127.0.0.1');
  vi.stubEnv('JANGSEUNG_AUTH', 'none');
  resetPhoneState();
  mocks.sessions.clear();
  mocks.sessions.set('kimses01', { projectId: 'orders' });
  mocks.writes.length = 0;
  mocks.onWrite = () => {};
  mocks.subscribers.clear();
  mocks.replay = [];
  items = [item()];
  agentStreams.clear();
  setPhoneDispatcher(createRouteDispatcher(routes));
  (globalThis as { __bStudioLocalToken?: string }).__bStudioLocalToken = undefined;
});

afterEach(async () => {
  await stopPhoneListener();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(): Promise<{ client: PhoneClient; sessions: PhoneSessions; store: MemoryPhoneStore; qr: () => string; unpaired: () => number }> {
  writeSettings({ enabled: true });
  const listening = await startPhoneListener({ env: process.env, port: 0 });
  const store = new MemoryPhoneStore();
  let unpaired = 0;
  const client = new PhoneClient({ store, probeMs: 1_000, requestMs: 5_000, onUnpaired: () => (unpaired += 1) });
  const qr = () => JSON.stringify({ t: 'b-studio-pair', v: 1, k: Buffer.from(serverKeys().publicKey).toString('base64'), c: createPairingCode('local', Date.now()).code, a: [`127.0.0.1:${listening.port}`], n: '내 맥' });
  return { client, sessions: new PhoneSessions(client, fast), store, qr, unpaired: () => unpaired };
}

async function paired() {
  const side = await setup();
  await side.client.pair(side.qr(), '시험 폰');
  return side;
}

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('시간 안에 조건이 되지 않았습니다');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const b64 = (text: string) => Buffer.from(text).toString('base64');
const emit = (message: unknown) => {
  for (const listener of mocks.subscribers) listener(message);
};

describe('짝 맺기와 열기', () => {
  it('QR로 짝을 맺고 세션을 열어 목록·상태·지금 변경을 읽는다. 키와 토큰은 저장소에만 있다', async () => {
    const { client, sessions, store } = await setup().then(async (s) => (await s.client.pair(s.qr(), '시험 폰'), s));
    expect(await client.isPaired()).toBe(true);
    expect(await client.computerName()).toBe('내 맥');
    const saved = await store.load();
    expect(saved?.deviceId).toMatch(/^[0-9a-f]{32}$/);
    expect(saved?.token).toMatch(/^[0-9a-f]{64}$/);
    expect((await sessions.list()).map((entry) => entry.id)).toEqual(['kimses01']);
    expect(await sessions.status('kimses01')).toEqual({ state: 'working' });
    expect((await sessions.changes('kimses01')).files[0]?.file).toBe('a.ts');
  });

  it('QR 형식이 다르면 네트워크에 닿기 전에 거절한다', async () => {
    const { client } = await setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const bad of ['not json', '{"t":"x"}', JSON.stringify({ t: 'b-studio-pair', v: 1, k: 'AAAA', c: 'ABCDEFGHJK', a: ['127.0.0.1:1'] }), JSON.stringify({ t: 'b-studio-pair', v: 1, k: Buffer.alloc(32).toString('base64'), c: 'abc', a: ['127.0.0.1:1'] }), JSON.stringify({ t: 'b-studio-pair', v: 1, k: Buffer.alloc(32).toString('base64'), c: 'ABCDEFGHJK', a: [] })]) {
      await expect(client.pair(bad, 'x')).rejects.toMatchObject({ code: 'qr_invalid' });
    }
    await expect(client.pair(JSON.stringify({ t: 'b-studio-pair', v: 2 }), 'x')).rejects.toMatchObject({ code: 'qr_version' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await client.isPaired()).toBe(false);
    fetchSpy.mockRestore();
  });

  it('같은 QR을 두 번 쓰면 거절되고, 짝은 저장되지 않는다', async () => {
    const side = await setup();
    const qr = side.qr();
    await side.client.pair(qr, '폰');
    const other = new PhoneClient({ store: new MemoryPhoneStore() });
    await expect(other.pair(qr, '폰2')).rejects.toMatchObject({ code: 'pair_rejected' });
    expect(await other.isPaired()).toBe(false);
  });

  it('QR의 서버 키가 다르면(가짜 컴퓨터) 짝 맺기가 거절된다', async () => {
    const side = await setup();
    const forged = JSON.parse(side.qr()) as Record<string, unknown>;
    forged.k = Buffer.alloc(32, 7).toString('base64');
    await expect(side.client.pair(JSON.stringify(forged), '폰')).rejects.toBeInstanceOf(PhoneClientError);
    expect(await side.client.isPaired()).toBe(false);
  });

  it('짝 맺기 없이 쓰면 not_paired다', async () => {
    const side = await setup();
    await expect(side.sessions.list()).rejects.toMatchObject({ code: 'not_paired' });
  });
});

describe('번호 카운터', () => {
  it('긴 기다림과 입력과 읽기가 한꺼번에 나가도 번호가 어긋나 409를 받지 않는다(받은 즉시 보낸다)', async () => {
    const { client, sessions } = await paired();
    await client.rpc({ op: 'ping' });
    for (let round = 0; round < 5; round++) {
      const opened = await client.streamOpen('/api/sessions/kimses01/terminal');
      const stream = 'stream' in opened ? opened.stream : '';
      const results = await Promise.all([
        client.streamRead(stream, 0, 150),
        ...Array.from({ length: 8 }, () => client.rpc({ op: 'ping' })),
        sessions.input('kimses01', 'x'),
        sessions.list(),
      ]);
      expect(results.length).toBe(11);
      await client.streamClose(stream);
    }
    expect(client.stats.replays).toBe(0);
  });
});

describe('터미널 구독과 입력', () => {
  it('구독하면 최근 출력이 먼저 오고 그 뒤 출력이 이어진다. 화면은 글로 되살아난다', async () => {
    mocks.replay = [{ kind: 'status', state: 'open', size: { cols: 40, rows: 10 } }, { kind: 'data', data: b64('\x1b[32m안녕\x1b[0m\r\n') }, { kind: 'cli', alive: true }];
    const { sessions } = await paired();
    const screen = new ScreenText(40, 10);
    const events: TerminalEvent[] = [];
    const controller = new AbortController();
    void sessions.subscribeTerminal(
      'kimses01',
      {
        onEvent: (event) => {
          events.push(event);
          if (event.kind === 'data') screen.write(event.data);
        },
      },
      controller.signal,
    );
    await until(() => events.some((event) => event.kind === 'cli'));
    emit({ kind: 'data', data: b64('두번째 줄\r\n') });
    await until(() => screen.lines().length === 2);
    expect(screen.lines()).toEqual(['안녕', '두번째 줄']);
    controller.abort();
  });

  it('권한 창에서는 글을 거절하고 쓰지 않는다. 키(1)로는 답할 수 있다', async () => {
    items = [item({ terminal: { cli: 'up', waiting: 'permission' } })];
    const { sessions } = await paired();
    await expect(sessions.sendText('kimses01', '네 진행하세요')).rejects.toMatchObject({ code: 'blocked' });
    expect(mocks.writes).toEqual([]);
    await sessions.sendKeys('kimses01', ['1']);
    expect(mocks.writes).toEqual(['1']);
    await sessions.sendKeys('kimses01', ['Enter', 'Esc']);
    expect(mocks.writes.slice(1)).toEqual(['\r', '\x1b']);
    await expect(sessions.sendKeys('kimses01', ['nope-key'])).rejects.toMatchObject({ code: 'blocked' });
  });

  it('CLI가 없거나 끝난 세션에는 글도 키도 보내지 않는다', async () => {
    const { sessions } = await paired();
    items = [item({ terminal: { cli: 'down' } })];
    await expect(sessions.sendText('kimses01', '안녕')).rejects.toMatchObject({ code: 'blocked' });
    items = [item({ state: 'done' })];
    await expect(sessions.sendKeys('kimses01', ['Enter'])).rejects.toMatchObject({ code: 'blocked' });
    expect(mocks.writes).toEqual([]);
  });

  it('글은 붙여넣기 표지로 감싸 보내고 Enter를 따로 보낸다. 반응이 있으면 확인된다', async () => {
    const { sessions } = await paired();
    mocks.onWrite = (data) => {
      if (data === '\r') items = [item({ lastActivityAt: '2026-11-30T00:00:05.000Z' })];
    };
    const result = await sessions.sendText('kimses01', '로그인 고쳐 줘\u001b[201~');
    expect(result).toEqual({ confirmed: true, retried: false });
    expect(mocks.writes).toEqual(['\x1b[200~로그인 고쳐 줘\x1b[201~', '\r']);
  });

  it('Enter에 반응이 없으면 한 번 더 보내고, 끝내 없으면 확인되지 않았다고 알린다', async () => {
    const { sessions } = await paired();
    const result = await sessions.sendText('kimses01', '안녕');
    expect(result).toEqual({ confirmed: false, retried: true });
    expect(mocks.writes.filter((data) => data === '\r')).toHaveLength(2);
  });

  it('이미 작업 중이던 세션이 첫 Enter 뒤 권한 창으로 넘어가면 반응으로 치고 Enter를 다시 보내지 않는다', async () => {
    items = [item({ state: 'working', workingSince: '2026-11-30T00:00:00.000Z' })];
    const { sessions } = await paired();
    mocks.onWrite = (data) => {
      if (data === '\r') setTimeout(() => (items = [item({ state: 'working', workingSince: '2026-11-30T00:00:00.000Z', terminal: { cli: 'up', waiting: 'permission' } })]), 60);
    };
    expect(await sessions.sendText('kimses01', '진행해')).toEqual({ confirmed: true, retried: false });
    expect(mocks.writes.filter((data) => data === '\r')).toHaveLength(1);
  });

  it('첫 Enter에 반응이 없고 그 뒤 CLI가 사라졌으면 Enter를 다시 보내지 않고 이유와 함께 끝낸다', async () => {
    const { sessions } = await paired();
    mocks.onWrite = (data) => {
      if (data === '\r') setTimeout(() => (items = [item({ terminal: { cli: 'down' } })]), 60);
    };
    const result = await sessions.sendText('kimses01', '다시');
    expect(result).toMatchObject({ confirmed: false, retried: false });
    expect(result.reason).toContain('CLI');
    expect(mocks.writes.filter((data) => data === '\r')).toHaveLength(1);
  });

  it('목록 흐름을 받아 바뀐 조각을 합친다', async () => {
    const { sessions } = await paired();
    const seen: AgentItem[][] = [];
    const controller = new AbortController();
    void sessions.watch((next) => seen.push(next), controller.signal);
    await until(() => seen.length >= 1);
    pushAgents({ type: 'delta', items: [item({ terminal: { cli: 'up', waiting: 'permission' } })], removed: [], order: ['kimses01'] });
    await until(() => seen.length >= 2);
    expect(sessions.phase(seen.at(-1)![0]!)).toBe('permission');
    controller.abort();
  });
});

describe('재연결과 끊김', () => {
  it('서버가 세션을 잃으면(401) 세션을 다시 열고 같은 요청을 이어서 한다', async () => {
    const { sessions, client } = await paired();
    await sessions.list();
    phoneGateway()!.shutdown();
    expect((await sessions.list()).length).toBe(1);
    expect(client.stats.reopens).toBe(1);
  });

  it('터미널 구독은 세션이 사라져도 처음부터 다시 받는다(onReset)', async () => {
    mocks.replay = [{ kind: 'data', data: b64('한 줄\r\n') }];
    const { sessions } = await paired();
    let resets = 0;
    let datas = 0;
    const controller = new AbortController();
    void sessions.subscribeTerminal('kimses01', { onEvent: (event) => event.kind === 'data' && (datas += 1), onReset: () => (resets += 1) }, controller.signal);
    await until(() => datas === 1);
    phoneGateway()!.shutdown();
    await until(() => resets === 1 && datas === 2);
    controller.abort();
  });

  it('기기가 끊기면(open이 403) 저장한 키·토큰을 지우고 unpaired로 알린다', async () => {
    const { sessions, client, store, unpaired } = await paired();
    await sessions.list();
    const id = (await store.load())!.deviceId;
    phoneGateway()!.revokeDevice(id);
    await expect(sessions.list()).rejects.toMatchObject({ code: 'unpaired' });
    expect(unpaired()).toBe(1);
    expect(await store.load()).toBeUndefined();
    expect(await client.isPaired()).toBe(false);
    await expect(sessions.list()).rejects.toMatchObject({ code: 'not_paired' });
  });

  it('데스크톱에서 연결을 끄면 disabled로 알린다', async () => {
    const { sessions } = await paired();
    writeSettings({ enabled: false });
    phoneGateway()?.shutdown();
    await expect(sessions.list()).rejects.toBeInstanceOf(PhoneClientError);
  });
});
