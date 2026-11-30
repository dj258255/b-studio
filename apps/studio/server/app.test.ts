import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PROXY_SECRET_HEADER, USER_HEADER } from '@/lib/server/auth';
import { createStudioHandler, type StudioHandlerOptions } from './app';
import type { RouteEntry } from './router';

let server: Server | undefined;

/** 인증이 없는 모드는 로컬 토큰 쿠키를 요구한다. 시험은 프로세스에 정해 둔 토큰을 모든 요청에 싣는다 */
const LOCAL_TOKEN = 'cd'.repeat(32);
const store = globalThis as typeof globalThis & { __bStudioLocalToken?: string };
let savedToken: string | undefined;
beforeAll(() => {
  savedToken = store.__bStudioLocalToken;
  store.__bStudioLocalToken = LOCAL_TOKEN;
});
afterAll(() => {
  store.__bStudioLocalToken = savedToken;
});
const rawFetch = globalThis.fetch;
const fetch = (input: string | URL, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> =>
  rawFetch(input, { ...init, headers: { cookie: `b_studio_local=${LOCAL_TOKEN}`, ...init.headers } });

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function serve(routes: RouteEntry[], options: Partial<StudioHandlerOptions> = {}): Promise<string> {
  server = createServer(createStudioHandler({ routes, env: { B_STUDIO_AUTH: 'none' }, ...options }));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const route = (pattern: string, module: Record<string, unknown>): RouteEntry => ({ pattern, load: () => Promise.resolve(module) });

describe('스튜디오 핸들러: 라우트 부르기', () => {
  it('맞는 라우트의 메서드를 부르고 params를 Promise로 넘긴다', async () => {
    const GET = vi.fn(async (_request: Request, context: { params: Promise<Record<string, string>> }) => Response.json({ id: (await context.params).id }));
    const origin = await serve([route('/api/sessions/[id]', { GET })]);
    const response = await fetch(`${origin}/api/sessions/s-1`);
    expect(await response.json()).toEqual({ id: 's-1' });
  });

  it('없는 경로는 404 JSON', async () => {
    const origin = await serve([]);
    const response = await fetch(`${origin}/api/nope`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: '없는 경로입니다' });
  });

  it('없는 메서드는 405와 Allow', async () => {
    const origin = await serve([route('/api/x', { GET: () => new Response('ok'), POST: () => new Response('ok') })]);
    const response = await fetch(`${origin}/api/x`, { method: 'DELETE', headers: { origin } });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST');
  });

  it('HEAD는 GET으로 답하고 본문을 비운다, OPTIONS는 Allow로 답한다', async () => {
    const origin = await serve([route('/api/x', { GET: () => new Response('본문', { headers: { 'x-a': '1' } }) })]);
    const head = await fetch(`${origin}/api/x`, { method: 'HEAD' });
    expect([head.status, head.headers.get('x-a'), await head.text()]).toEqual([200, '1', '']);
    const options = await fetch(`${origin}/api/x`, { method: 'OPTIONS' });
    expect([options.status, options.headers.get('allow')]).toEqual([204, 'GET, HEAD, OPTIONS']);
  });

  it('라우트가 던지면 500 JSON으로 답하고 서버는 계속 돈다', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const origin = await serve([route('/api/boom', { GET: () => { throw new Error('터짐'); } }), route('/api/ok', { GET: () => new Response('ok') })]);
    const response = await fetch(`${origin}/api/boom`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: '서버 안에서 오류가 났습니다' });
    expect(await (await fetch(`${origin}/api/ok`)).text()).toBe('ok');
    error.mockRestore();
  });

  it('본문이 한도를 넘으면 413', async () => {
    const origin = await serve([route('/api/x', { POST: async (request: Request) => new Response(await request.text()) })], { maxBodyBytes: 8 });
    const response = await fetch(`${origin}/api/x`, { method: 'POST', headers: { origin }, body: '0123456789' });
    expect(response.status).toBe(413);
  });

  it('모델 프록시 경로는 본문을 읽기 전에 더 작은 한도(8MiB)로 자르고, 다른 경로는 기본 한도를 쓴다', async () => {
    const echo = async (request: Request) => new Response(String((await request.arrayBuffer()).byteLength));
    const origin = await serve([route('/api/model-proxy/v1/messages', { POST: echo }), route('/api/x', { POST: echo })]);
    const nine = 'a'.repeat(9 * 1024 * 1024);
    const proxy = await fetch(`${origin}/api/model-proxy/v1/messages`, { method: 'POST', body: nine });
    expect(proxy.status).toBe(413);
    const other = await fetch(`${origin}/api/x`, { method: 'POST', body: nine });
    expect([other.status, await other.text()]).toEqual([200, String(nine.length)]);
    const small = await fetch(`${origin}/api/model-proxy/v1/messages`, { method: 'POST', body: 'a'.repeat(1024) });
    expect([small.status, await small.text()]).toEqual([200, '1024']);
  });

  it('모델 프록시 경로는 스위치를 켠 서버에서만 로그인 없이 라우트에 닿고, 다른 경로는 그대로 401이다', async () => {
    const secret = 'S'.repeat(32);
    const base = { B_STUDIO_AUTH: 'token', B_STUDIO_AUTH_SECRET: secret, B_STUDIO_AUTH_TOKENS: `alice:${'a'.repeat(24)}` };
    const routes = [route('/api/model-proxy/v1/messages', { POST: () => new Response('reached') }), route('/api/x', { POST: () => new Response('reached') })];
    const on = await serve(routes, { env: { ...base, B_STUDIO_MODEL_PROXY: '1' } });
    expect((await fetch(`${on}/api/model-proxy/v1/messages`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect((await fetch(`${on}/api/x`, { method: 'POST', body: '{}' })).status).toBe(401);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    const off = await serve(routes, { env: base });
    expect((await fetch(`${off}/api/model-proxy/v1/messages`, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('첫 화면(/)은 b-studio 표지가 든 안내를 준다', async () => {
    const origin = await serve([]);
    const response = await fetch(`${origin}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('b-studio');
  });
});

describe('스튜디오 핸들러: 인증', () => {
  it('브라우저가 보낸 사용자·비밀 헤더는 지우고 확인한 사용자만 넣는다', async () => {
    let seen: { user: string | null; secret: string | null } | undefined;
    const GET = (request: Request) => {
      seen = { user: request.headers.get(USER_HEADER), secret: request.headers.get(PROXY_SECRET_HEADER) };
      return new Response('ok');
    };
    const origin = await serve([route('/api/me', { GET })]);
    await fetch(`${origin}/api/me`, { headers: { [USER_HEADER]: 'admin', [PROXY_SECRET_HEADER]: 'x' } });
    expect(seen?.secret).toBeNull();
    expect(seen?.user).not.toBe('admin');
  });

  it('다른 출처의 쓰기 요청은 라우트에 닿기 전에 403', async () => {
    const POST = vi.fn(() => new Response('ok'));
    const origin = await serve([route('/api/x', { POST })]);
    const response = await fetch(`${origin}/api/x`, { method: 'POST', headers: { origin: 'https://evil.example' } });
    expect(response.status).toBe(403);
    expect(POST).not.toHaveBeenCalled();
  });

  it('인증 없이 띄운 서버는 이 컴퓨터 주소가 아닌 Host를 막는다', async () => {
    const GET = vi.fn(() => new Response('ok'));
    const origin = await serve([route('/api/x', { GET })]);
    // fetch는 Host를 바꾸지 못해 node:http로 보낸다
    const status = await new Promise<number>((resolve, reject) => {
      const client = httpRequest(`${origin}/api/x`, { headers: { host: 'evil.example' } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      client.on('error', reject);
      client.end();
    });
    expect(status).toBe(403);
    expect(GET).not.toHaveBeenCalled();
  });

  it('인증 없이 띄운 서버는 Host가 맞아도 로컬 토큰이 없는 요청을 라우트에 닿기 전에 막는다. 공개 경로만 토큰 없이 닿는다', async () => {
    const calls = vi.fn(() => new Response('reached'));
    const origin = await serve([route('/api/sessions', { GET: calls, POST: calls }), route('/api/folders', { GET: calls }), route('/api/health', { GET: calls })]);
    const bare = (path: string, init: RequestInit = {}) => rawFetch(`${origin}${path}`, init);
    for (const [path, init] of [
      ['/api/sessions', { method: 'POST', body: '{}' }],
      ['/api/sessions', {}],
      ['/api/folders', {}],
      ['/API/sessions', {}],
      ['/api//sessions', {}],
      ['/api/sessions/', {}],
      ['/%61pi/folders', {}],
      ['/api/folders', { headers: { cookie: 'b_studio_local=wrong' } }],
    ] as const) {
      const response = await bare(path, init);
      expect(response.status, path).toBe(403);
      expect(await response.text()).toContain('로컬 토큰');
    }
    expect(calls).not.toHaveBeenCalled();
    // 토큰을 붙이면 지금처럼 라우트에 닿는다. 라우터가 같은 라우트로 읽는 경로 꼴도 토큰이 있어야 한다
    expect(await (await fetch(`${origin}/api/folders`)).text()).toBe('reached');
    expect(await (await fetch(`${origin}/api//folders`)).text()).toBe('reached');
    expect(calls).toHaveBeenCalledTimes(2);
    // 상태 확인은 토큰 없이 닿는다
    expect(await (await bare('/api/health')).text()).toBe('reached');
  });

  it('token 모드에서 로그인하지 않은 API 요청은 401', async () => {
    const GET = vi.fn(() => new Response('ok'));
    const origin = await serve([route('/api/x', { GET })], {
      env: { B_STUDIO_AUTH: 'token', B_STUDIO_AUTH_TOKENS: 'kim:0123456789abcdef0123456789abcdef', B_STUDIO_AUTH_SECRET: '0123456789abcdef0123456789abcdef' },
    });
    const response = await fetch(`${origin}/api/x`);
    expect(response.status).toBe(401);
    expect(GET).not.toHaveBeenCalled();
  });
});
