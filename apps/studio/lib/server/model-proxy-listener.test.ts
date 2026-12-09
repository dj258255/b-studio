import { request as httpRequest, createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStudioHandler } from '../../server/app';
import { routes } from '../../server/routes.gen';
import { issueModelProxyToken, resetModelProxyForTests } from './model-proxy';
import { MODEL_PROXY_MAX_REQUEST_BYTES } from './model-proxy-config';
import { startModelProxyListener, type ModelProxyListener } from './model-proxy-listener';

/**
 * 모델 프록시의 전용 귀: 프록시 경로 하나만 아는 별도 서버. 컨테이너에는 이 주소만 준다(본 서버 주소를 주지 않는다 — 본 서버는 인증 없는 개인 PC에서 Host 머리로만 "이 컴퓨터"를 가려서,
 * 컨테이너 안의 에이전트가 Host를 꾸미면 API 전체에 닿는다). 가짜 상류(임시 포트)만 쓴다.
 */
const KEY = 'sk-ant-api03-LISTENER-TEST-KEY-0123456789';
const MODEL = 'claude-test-model';
const PATH = '/api/model-proxy/v1/messages';

let upstream: Server;
let hits: string[];
let listener: ModelProxyListener;

beforeEach(async () => {
  resetModelProxyForTests();
  hits = [];
  upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(`${req.method} ${req.url} key=${String(req.headers['x-api-key'])}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', usage: { input_tokens: 1, output_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  vi.stubEnv('JANGSEUNG_MODEL_PROXY', '1');
  vi.stubEnv('JANGSEUNG_MODEL_PROXY_UPSTREAM', `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);
  vi.stubEnv('JANGSEUNG_MODEL_PROXY_API_KEY', KEY);
  vi.stubEnv('JANGSEUNG_MODEL_PROXY_MODELS', MODEL);
  listener = await startModelProxyListener();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await listener.close();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

/** Host를 마음대로 정해 보내는 날것의 요청(fetch는 Host를 못 바꾼다) */
function send(method: string, path: string, { host, token, body, headers }: { host?: string; token?: string; body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = httpRequest(
      { host: '127.0.0.1', port: listener.port, method, path, headers: { ...(host ? { host } : {}), ...(token ? { 'x-api-key': token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        answered = true;
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
        res.on('error', () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    // 서버가 상한을 넘은 본문을 읽지 않고 답하며 연결을 닫으면 클라이언트의 쓰기는 EPIPE로 끊긴다. 답을 받은 뒤의 쓰기 오류는 무시한다
    req.on('error', (error) => {
      if (!answered) reject(error);
    });
    req.end(body);
  });
}
const message = JSON.stringify({ model: MODEL, max_tokens: 1, messages: [] });

describe('모델 프록시 전용 귀', () => {
  it('프록시 경로는 컨테이너가 부르는 Host(host.docker.internal)로 왕복한다: 서버 키가 상류에 붙는다', async () => {
    const token = issueModelProxyToken({ sessionId: 's1', alive: () => true });
    const response = await send('POST', PATH, { host: `host.docker.internal:${listener.port}`, token, body: message });
    expect(response.status).toBe(200);
    expect(hits).toEqual([`POST /v1/messages key=${KEY}`]);
  });

  it('프록시 경로가 아닌 것은 Host를 무엇으로 꾸며도 404다(본 서버의 API가 아니다)', async () => {
    const token = issueModelProxyToken({ sessionId: 's1', alive: () => true });
    for (const path of ['/api/sessions', '/api/sessions/x/terminal', '/api/health', '/', '/api/model-proxy/v1/messages/', '/api/model-proxy/v1/messages/x', '/api/model-proxy/v1/models', '/api/model-proxy', '/v1/messages', '//api/sessions']) {
      for (const host of ['127.0.0.1', 'localhost', `host.docker.internal:${listener.port}`, 'evil.example']) {
        for (const method of ['GET', 'POST']) {
          const response = await send(method, path, { host, token, ...(method === 'POST' ? { body: message } : {}) });
          expect(response.status, `${method} ${path} ${host}`).toBe(404);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('프록시 경로도 POST만, 알려진 Host만 받는다', async () => {
    const token = issueModelProxyToken({ sessionId: 's1', alive: () => true });
    expect((await send('GET', PATH, { host: '127.0.0.1', token })).status).toBe(405);
    expect((await send('POST', PATH, { host: 'evil.example', token, body: message })).status).toBe(403);
    expect((await send('POST', PATH, { host: `127.0.0.1:${listener.port}`, token, body: message })).status).toBe(200);
  });

  it('인증과 본문 상한: 토큰 없으면 401, 본문이 상한을 넘으면 읽지 않고 413이며 상류로 가지 않는다', async () => {
    const token = issueModelProxyToken({ sessionId: 's1', alive: () => true });
    expect((await send('POST', PATH, { host: '127.0.0.1', body: message })).status).toBe(401);
    expect((await send('POST', PATH, { host: '127.0.0.1', token: 'bsmp_wrong', body: message })).status).toBe(401);
    // 본문을 보내지 않고 큰 Content-Length만 선언한다: 서버가 읽기 전에 거절해야 답이 온다
    const big = await new Promise<string>((resolve, reject) => {
      const socket = connect(listener.port, '127.0.0.1');
      let text = '';
      socket.on('data', (chunk) => (text += chunk));
      socket.on('close', () => resolve(text));
      socket.on('error', reject);
      socket.write(`POST ${PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nx-api-key: ${token}\r\nContent-Type: application/json\r\nContent-Length: ${MODEL_PROXY_MAX_REQUEST_BYTES + 10}\r\n\r\n`);
    });
    expect(big.split('\r\n')[0]).toBe('HTTP/1.1 413 Payload Too Large');
    expect(hits).toEqual([]);
  });

  it('같은 프로세스에서 다시 부르면 같은 귀를 돌려준다(포트가 바뀌지 않는다)', async () => {
    const { ensureModelProxyListener } = await import('./model-proxy-listener');
    const first = await ensureModelProxyListener();
    expect(await ensureModelProxyListener()).toBe(first);
  });
});

describe('본 서버는 모델 프록시 경로를 모른다', () => {
  async function main(env: Record<string, string>): Promise<string> {
    const server = createServer(createStudioHandler({ routes, env }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    mains.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const mains: Server[] = [];
  afterEach(async () => {
    for (const server of mains.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('라우트 표에 없다', () => {
    expect(routes.map((route) => route.pattern).filter((pattern) => pattern.includes('model-proxy'))).toEqual([]);
  });

  it('스위치를 켜도 로그인이 없으면 인증을 켠 서버는 401이고, 인증이 없는 서버는 로컬 토큰 없이는 403, 있어도 라우트가 없어 404다(앞단 예외가 없다)', async () => {
    const token = issueModelProxyToken({ sessionId: 's1', alive: () => true });
    const withAuth = await main({ JANGSEUNG_AUTH: 'token', JANGSEUNG_AUTH_SECRET: 'S'.repeat(32), JANGSEUNG_AUTH_TOKENS: `alice:${'a'.repeat(24)}`, JANGSEUNG_MODEL_PROXY: '1' });
    const denied = await fetch(`${withAuth}${PATH}`, { method: 'POST', headers: { 'x-api-key': token }, body: message });
    expect(denied.status).toBe(401);
    const none = await main({ JANGSEUNG_AUTH: 'none', JANGSEUNG_MODEL_PROXY: '1' });
    // 인증이 없는 서버는 로컬 토큰이 없으면 앞단이 403으로 거절하고(세션 토큰은 통하지 않는다), 로컬 토큰이 있어도 라우트가 없어 404다
    const store = globalThis as typeof globalThis & { __bStudioLocalToken?: string };
    const saved = store.__bStudioLocalToken;
    store.__bStudioLocalToken = 'ef'.repeat(32);
    try {
      const refused = await fetch(`${none}${PATH}`, { method: 'POST', headers: { 'x-api-key': token }, body: message });
      expect(refused.status).toBe(403);
      const missing = await fetch(`${none}${PATH}`, { method: 'POST', headers: { 'x-api-key': token, cookie: `b_studio_local=${'ef'.repeat(32)}` }, body: message });
      expect(missing.status).toBe(404);
    } finally {
      store.__bStudioLocalToken = saved;
    }
    expect(hits).toEqual([]);
  });
});
