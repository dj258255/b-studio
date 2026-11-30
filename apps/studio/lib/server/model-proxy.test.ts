import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  authenticateModelProxyToken,
  createSseUsageReader,
  handleModelProxy,
  issueModelProxyToken,
  modelProxyUsage,
  MODEL_PROXY_MAX_INFLIGHT,
  MODEL_PROXY_TOKEN_TTL_MS,
  redactSecrets,
  resetModelProxyForTests,
  revokeModelProxyToken,
} from './model-proxy';
import { MODEL_PROXY_MAX_REQUEST_BYTES } from './model-proxy-config';

/**
 * 모델 프록시를 가짜 상류 서버(임시 포트의 루프백)와 실제로 왕복시킨다. 실제 모델·3000번 포트·실제 키를 쓰지 않는다.
 * 가짜 상류는 받은 요청(머리·본문)을 기록해, 서버 키가 붙었는지와 클라이언트의 값이 새어 나가지 않았는지 본다.
 */
const KEY = 'sk-ant-api03-OPERATOR-SECRET-KEY-0123456789abcdef';
const MODEL = 'claude-test-model';
const URL_PATH = 'http://studio.test/api/model-proxy/v1/messages';

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: string;
}

let upstream: Server;
let seen: Seen[];
let respond: (req: IncomingMessage, res: import('node:http').ServerResponse, body: string) => void;
let env: Record<string, string>;
const logs: string[] = [];
const log = (message: string) => void logs.push(message);

beforeEach(async () => {
  resetModelProxyForTests();
  logs.length = 0;
  seen = [];
  respond = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', content: [], usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } }));
  };
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      respond(req, res, body);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const { port } = upstream.address() as AddressInfo;
  env = {
    B_STUDIO_MODEL_PROXY: '1',
    B_STUDIO_MODEL_PROXY_UPSTREAM: `http://127.0.0.1:${port}`,
    B_STUDIO_MODEL_PROXY_API_KEY: KEY,
    B_STUDIO_MODEL_PROXY_MODELS: `${MODEL},other-model`,
    B_STUDIO_MODEL_PROXY_CONTAINER_URL: 'http://host.docker.internal:4321',
  };
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    upstream.closeAllConnections();
    upstream.close(() => resolve());
  });
});

const alive = () => true;
const grantFor = (sessionId: string, owner = 'alice') => issueModelProxyToken({ sessionId, owner, alive });
const call = (token: string | null, body: unknown = { model: MODEL, max_tokens: 10, messages: [] }, init: { search?: string; headers?: Record<string, string>; now?: () => number; extra?: object } = {}) =>
  handleModelProxy(
    new Request(`${URL_PATH}${init.search ?? ''}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token === null ? {} : { 'x-api-key': token }), ...init.headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { env, log, ...(init.now ? { now: init.now } : {}), ...(init.extra ?? {}) },
  );

describe('모델 프록시: 왕복', () => {
  it('비스트리밍: 서버 키를 붙여 상류로 보내고, 클라이언트의 토큰은 상류로 가지 않으며, 사용량을 센다', async () => {
    const token = grantFor('s1');
    const response = await call(token, { model: MODEL, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, { search: '?beta=true', headers: { authorization: 'Bearer client-secret', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'server-side-fallback-2026-07-01' } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'msg_1' });
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request!.method).toBe('POST');
    expect(request!.url).toBe('/v1/messages?beta=true');
    expect(request!.headers['x-api-key']).toBe(KEY);
    expect(request!.headers.authorization).toBeUndefined();
    expect(JSON.stringify(request!.headers)).not.toContain(token);
    expect(request!.headers['anthropic-beta']).toBe('server-side-fallback-2026-07-01');
    expect(JSON.parse(request!.body)).toMatchObject({ model: MODEL });
    expect(modelProxyUsage({ sessionId: 's1' })).toEqual({ inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 2, requests: 1 });
    expect(modelProxyUsage({ owner: 'alice' })).toMatchObject({ inputTokens: 11, requests: 1 });
    // 응답에 서버 키가 없다
    expect(JSON.stringify([...response.headers])).not.toContain(KEY);
  });

  it('스트리밍: 조각을 그대로 넘기고 message_start·message_delta에서 사용량을 센다', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":5,"output_tokens":1}}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"안녕"}}\n\n');
      res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n');
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    };
    const response = await call(grantFor('s2'), { model: MODEL, max_tokens: 10, stream: true, messages: [] });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const text = await response.text();
    expect(text).toContain('안녕');
    expect(text).toContain('message_stop');
    expect(seen[0]!.headers.accept).toBe('text/event-stream');
    expect(modelProxyUsage({ sessionId: 's2' })).toEqual({ inputTokens: 20, outputTokens: 42, cacheReadTokens: 5, cacheWriteTokens: 0, requests: 1 });
  });

  it('SSE 해석기는 조각 경계에서 잘린 줄도 읽는다', () => {
    const reader = createSseUsageReader();
    const text = 'data: {"type":"message_start","message":{"usage":{"input_tokens":9}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n';
    const bytes = new TextEncoder().encode(text);
    for (let i = 0; i < bytes.length; i += 7) reader.push(bytes.subarray(i, i + 7));
    expect(reader.usage()).toMatchObject({ inputTokens: 9, outputTokens: 4 });
  });
});

describe('모델 프록시: 인증(세션 토큰)', () => {
  it('토큰이 없거나 모르는 값이면 401이고 상류로 가지 않는다', async () => {
    grantFor('s1');
    for (const token of [null, '', 'bsmp_' + 'a'.repeat(64), 'wrong', KEY]) {
      const response = await call(token);
      expect(response.status, String(token)).toBe(401);
    }
    expect(seen).toHaveLength(0);
  });

  it('다른 세션의 토큰으로는 그 세션 것으로 인정하지 않고, 두 세션의 사용량은 따로 센다', async () => {
    const a = grantFor('sa', 'alice');
    const b = grantFor('sb', 'bob');
    expect(a).not.toBe(b);
    expect(authenticateModelProxyToken(a)?.sessionId).toBe('sa');
    expect(authenticateModelProxyToken(b)?.sessionId).toBe('sb');
    await call(a);
    expect(modelProxyUsage({ sessionId: 'sa' })?.requests).toBe(1);
    expect(modelProxyUsage({ sessionId: 'sb' })).toBeUndefined();
    // 세션 a를 닫으면 a의 토큰은 거절되고 b의 토큰은 그대로다
    revokeModelProxyToken('sa');
    expect((await call(a)).status).toBe(401);
    expect((await call(b)).status).toBe(200);
  });

  it('만료된 토큰과 멈춘 세션의 토큰은 거절한다', async () => {
    const token = grantFor('s1');
    const later = () => Date.now() + MODEL_PROXY_TOKEN_TTL_MS + 1;
    expect((await call(token, undefined, { now: later })).status).toBe(401);
    let live = true;
    const stopped = issueModelProxyToken({ sessionId: 's2', alive: () => live });
    expect((await call(stopped)).status).toBe(200);
    live = false;
    expect((await call(stopped)).status).toBe(401);
  });

  it('토큰은 세션마다 하나다: 다시 열면 같은 토큰을 돌려주고, 멈췄다 다시 열면 새로 낸다', () => {
    const first = grantFor('s1');
    expect(grantFor('s1')).toBe(first);
    revokeModelProxyToken('s1');
    expect(grantFor('s1')).not.toBe(first);
  });

  it('토큰 비교는 길이가 다른 값도 던지지 않고 거절한다', () => {
    grantFor('s1');
    for (const value of ['', 'a', 'x'.repeat(5000), undefined, null]) expect(authenticateModelProxyToken(value as string)).toBeUndefined();
  });
});

describe('모델 프록시: 상류 고정(SSRF)', () => {
  it('요청이 상류·경로·호스트를 고르지 못한다: 본문·머리·질의에 무엇을 적어도 설정한 상류의 /v1/messages로만 간다', async () => {
    const token = grantFor('s1');
    const evil = createServer((_req, res) => res.end('evil'));
    await new Promise<void>((resolve) => evil.listen(0, '127.0.0.1', resolve));
    const evilPort = (evil.address() as AddressInfo).port;
    let evilHit = false;
    evil.on('request', () => (evilHit = true));
    try {
      const response = await call(
        token,
        { model: MODEL, max_tokens: 1, messages: [], base_url: `http://127.0.0.1:${evilPort}`, url: `http://127.0.0.1:${evilPort}/x`, path: '/v1/other' },
        { headers: { host: `127.0.0.1:${evilPort}`, 'x-forwarded-host': `127.0.0.1:${evilPort}`, 'x-upstream': `http://127.0.0.1:${evilPort}`, 'x-api-key': token } },
      );
      expect(response.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe('/v1/messages');
      expect(evilHit).toBe(false);
      // 그 밖의 질의는 거절한다
      for (const search of ['?url=http://evil.example', '?beta=true&x=1', '?beta=false', '?']) {
        const refused = await call(token, undefined, { search });
        expect(refused.status, search).toBe(search === '?' ? 200 : 400);
      }
    } finally {
      evil.closeAllConnections();
      evil.close();
    }
  });

  it('모델은 서버가 허용한 이름만: 허용 밖·없음·문자열이 아님은 상류로 가지 않는다', async () => {
    const token = grantFor('s1');
    expect((await call(token, { model: 'claude-expensive', max_tokens: 1, messages: [] })).status).toBe(403);
    expect((await call(token, { max_tokens: 1, messages: [] })).status).toBe(400);
    expect((await call(token, { model: ['x'], max_tokens: 1 })).status).toBe(400);
    expect((await call(token, '[1]')).status).toBe(400);
    expect((await call(token, '{not json')).status).toBe(400);
    expect((await call(token, { model: MODEL, stream: 'yes' })).status).toBe(400);
    expect(seen).toHaveLength(0);
    expect((await call(token, { model: 'other-model', max_tokens: 1, messages: [] })).status).toBe(200);
  });

  it('같은 키가 겹친 본문(model 두 번)은 확인한 값 하나만 다시 써서 보낸다 — 허용 목록을 파서 차이로 비켜 가지 못한다', async () => {
    const token = grantFor('s1');
    for (const raw of [`{"model":"${MODEL}","max_tokens":1,"messages":[],"model":"claude-expensive"}`, `{"model":"claude-expensive","model":"${MODEL}","max_tokens":1,"messages":[]}`]) {
      seen.length = 0;
      const response = await call(token, raw);
      // 마지막 값(JS가 보는 값)이 허용 밖이면 거절, 허용이면 상류에는 model이 하나뿐인 다시 쓴 본문이 간다
      if (raw.endsWith('"claude-expensive"}')) {
        expect(response.status).toBe(403);
        expect(seen).toHaveLength(0);
      } else {
        expect(response.status).toBe(200);
        expect(seen[0]!.body.match(/"model"/g)).toHaveLength(1);
        expect(JSON.parse(seen[0]!.body).model).toBe(MODEL);
      }
    }
  });

  it('상류가 다른 곳으로 돌려보내도(리다이렉트, 303은 GET으로 바꿔 따라가는 꼴 포함) 따라가지 않는다', async () => {
    const token = grantFor('s1');
    const target = createServer((_req, res) => res.end('hit'));
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    let hit = false;
    target.on('request', () => (hit = true));
    try {
      for (const status of [301, 302, 303, 307, 308]) {
        respond = (_req, res) => {
          res.writeHead(status, { location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/steal` });
          res.end();
        };
        const response = await call(token);
        expect(response.status, String(status)).toBe(502);
        expect(hit, String(status)).toBe(false);
      }
    } finally {
      target.closeAllConnections();
      target.close();
    }
  });

  it('설정이 불완전하면(스위치·키·모델 목록·상류) 503이고 토큰이 맞아도 상류로 가지 않는다', async () => {
    const token = grantFor('s1');
    for (const broken of [{ B_STUDIO_MODEL_PROXY: '' }, { B_STUDIO_MODEL_PROXY_API_KEY: '' }, { B_STUDIO_MODEL_PROXY_MODELS: '' }, { B_STUDIO_MODEL_PROXY_UPSTREAM: 'http://api.example.com' }, { B_STUDIO_MODEL_PROXY_UPSTREAM: '' }]) {
      const response = await handleModelProxy(
        new Request(URL_PATH, { method: 'POST', headers: { 'x-api-key': token }, body: JSON.stringify({ model: MODEL }) }),
        { env: { ...env, ...broken }, log },
      );
      expect(response.status, JSON.stringify(broken)).toBe(503);
    }
    expect(seen).toHaveLength(0);
  });
});

describe('모델 프록시: 크기·시간·동시 요청', () => {
  it('요청 본문 상한: 선언된 길이가 넘으면 읽기 전에, 선언이 없어도 읽은 뒤에 413이다', async () => {
    const token = grantFor('s1');
    const big = 'x'.repeat(MODEL_PROXY_MAX_REQUEST_BYTES + 1);
    const declared = await handleModelProxy(
      new Request(URL_PATH, { method: 'POST', headers: { 'x-api-key': token, 'content-length': String(big.length) }, body: JSON.stringify({ model: MODEL, pad: big }) }),
      { env, log },
    );
    expect(declared.status).toBe(413);
    const chunked = await call(token, { model: MODEL, max_tokens: 1, messages: [{ role: 'user', content: big }] });
    expect(chunked.status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it('요청 본문 상한: 선언된 길이가 넘으면 본문을 읽지 않고 거절한다(읽기 전에 본다)', async () => {
    const token = grantFor('s1');
    let read = false;
    const request = {
      url: URL_PATH,
      headers: new Headers({ 'x-api-key': token, 'content-length': String(MODEL_PROXY_MAX_REQUEST_BYTES + 1) }),
      signal: new AbortController().signal,
      arrayBuffer: async () => {
        read = true;
        return new ArrayBuffer(0);
      },
    } as unknown as Request;
    const response = await handleModelProxy(request, { env, log });
    expect(response.status).toBe(413);
    expect(read).toBe(false);
  });

  it('응답 상한: 스트리밍 응답이 상한을 넘으면 상류를 끊고 스트림을 오류로 닫는다', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = `data: ${JSON.stringify({ type: 'content_block_delta', text: 'y'.repeat(900) })}\n\n`;
      const timer = setInterval(() => res.write(chunk), 1);
      res.on('close', () => clearInterval(timer));
    };
    const response = await call(grantFor('s1'), { model: MODEL, max_tokens: 1, stream: true, messages: [] }, { extra: { maxResponseBytes: 8 * 1024 } });
    await expect(response.text()).rejects.toThrow();
  });

  it('응답 상한: 비스트리밍 응답이 상한을 넘으면 502다', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ pad: 'z'.repeat(20_000) }));
    };
    const response = await call(grantFor('s1'), undefined, { extra: { maxResponseBytes: 4096 } });
    expect(response.status).toBe(502);
  });

  it('시간 제한: 상류가 답하지 않으면 504다', async () => {
    respond = () => undefined;
    const response = await call(grantFor('s1'), undefined, { extra: { timeoutMs: 50 } });
    expect(response.status).toBe(504);
  });

  it('세션마다 동시에 보낼 수 있는 요청 수가 있다', async () => {
    const token = grantFor('s1');
    const open: Array<() => void> = [];
    respond = (_req, res) => {
      open.push(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    };
    const pending = Array.from({ length: MODEL_PROXY_MAX_INFLIGHT }, () => call(token));
    await vi_waitFor(() => open.length === MODEL_PROXY_MAX_INFLIGHT);
    expect((await call(token)).status).toBe(429);
    for (const release of open) release();
    for (const response of await Promise.all(pending)) expect(response.status).toBe(200);
    // 끝난 뒤에는 다시 받는다
    respond = (_req, res) => res.end('{}');
    expect((await call(token)).status).toBe(200);
  });
});

async function vi_waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}

describe('모델 프록시: 키가 응답·오류·로그에 새지 않는다', () => {
  it('상류 오류 본문에 키가 섞여 있어도 가려서 돌려주고, 로그에도 없다', async () => {
    const token = grantFor('s1');
    respond = (_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7', 'x-leak': KEY });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: `limit for key ${KEY} and sk-ant-api03-ANOTHER-leaked-key-value-1234` } }));
    };
    const response = await call(token);
    expect(response.status).toBe(429);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('ANOTHER-leaked');
    expect(text).toContain('rate_limit_error');
    expect(response.headers.get('retry-after')).toBe('7');
    expect(JSON.stringify([...response.headers])).not.toContain(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
  });

  it('JSON이 아닌 오류 본문(HTML 등)에 키가 있어도 그대로 내지 않는다', async () => {
    respond = (_req, res) => {
      res.writeHead(500, { 'content-type': 'text/html' });
      res.end(`<html>bad gateway key=${KEY}</html>`);
    };
    const response = await call(grantFor('s1'));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(KEY);
  });

  it('상류가 우리 키를 거절하면(401·403) 클라이언트에는 502로 바꾸고 본문을 넘기지 않는다', async () => {
    respond = (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `invalid x-api-key ${KEY}` } }));
    };
    const response = await call(grantFor('s1'));
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('invalid x-api-key');
  });

  it('연결 오류의 메시지에 키가 있어도 로그에서 가린다', async () => {
    const response = await call(grantFor('s1'), undefined, {
      extra: {
        fetch: (async () => {
          throw new Error(`connect failed for ${KEY}`);
        }) as unknown as typeof fetch,
      },
    });
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
    expect(logs.join('\n')).toContain('[가림]');
  });

  it('redactSecrets: 서버 키와 키처럼 생긴 글을 가린다', () => {
    expect(redactSecrets(`a ${KEY} b sk-proj-abcdefghijklmnop c`, KEY)).toBe('a [가림] b [가림] c');
    expect(redactSecrets('plain text', undefined)).toBe('plain text');
  });
});
