import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AGENT_GATEWAY_HOST } from '@jangseung/sandbox';
import { BodyTooLargeError, toWebRequest, writeWebResponse } from '../../server/http';
import { handleModelProxy } from './model-proxy';
import { MODEL_PROXY_MAX_REQUEST_BYTES, MODEL_PROXY_PATH } from './model-proxy-config';

/**
 * 모델 프록시의 **전용 귀**: 프록시 경로 하나만 아는 별도 HTTP 서버. 컨테이너의 자체 CLI에는 이 주소만 준다 — 스튜디오 본 서버의 주소를 주지 않는다.
 * 본 서버는 인증 없는 개인 PC에서 Host 머리로만 "이 컴퓨터"를 가리므로(`isTrustedHost`), 컨테이너 안의 에이전트가 Host를 꾸미면 본 서버 API 전체(세션 만들기, 터미널 입력 = 호스트 명령)에 닿는다.
 * 전용 귀는 본 서버의 API를 알지 못하므로 Host를 꾸며도 닿을 것이 프록시 경로(세션 토큰으로만 통한다)뿐이다.
 *
 * 훅·MCP 관문(terminal-gateway.ts)과 같은 꼴이다: 127.0.0.1의 임의 포트에만 열고(컨테이너는 호스트를 `host.docker.internal`로 부르고, Docker Desktop·colima가 그 이름을 호스트의 루프백으로 이어 준다 —
 * 관문이 그렇게 닿는 것과 같은 길이다), 받는 Host 이름은 루프백 이름과 `host.docker.internal`뿐이다(다른 이름으로 온 요청은 403).
 * 관문은 Rust 루프백 서버라 JSON 한 번 답만 하고 스트리밍을 못 해서(자체 CLI는 SSE를 쓴다) Node `http`로 띄운다. 본문 상한은 읽기 전에 자른다. 판정(토큰·상류·가림·상한)은 `handleModelProxy`를 그대로 쓴다.
 */

const ALLOWED_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]', AGENT_GATEWAY_HOST]);

export interface ModelProxyListener {
  port: number;
  close(): Promise<void>;
}

/** Host 머리에서 포트를 뗀 이름(소문자). IPv6는 대괄호째로 둔다 */
function hostName(header: string | undefined): string {
  const host = (header ?? '').trim().toLowerCase();
  return host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d+$/, '');
}

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 경로가 프록시 경로 하나가 아니면 Host와 메서드와 무관하게 404다(본 서버의 어떤 라우트도 모른다)
  let pathname: string;
  try {
    pathname = new URL(req.url ?? '/', 'http://listener.invalid').pathname;
  } catch {
    return reply(res, 404, { error: '없는 경로입니다' });
  }
  if (pathname !== MODEL_PROXY_PATH) return reply(res, 404, { error: '없는 경로입니다' });
  if (req.method !== 'POST') return reply(res, 405, { error: 'POST만 받습니다' }, { allow: 'POST' });
  if (!ALLOWED_HOSTS.has(hostName(req.headers.host))) return reply(res, 403, { error: '받지 않는 Host입니다' });

  const abort = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) abort.abort();
  });
  let response: Response;
  try {
    // 본문 상한은 읽기 전에 건다(선언된 길이가 크면 읽지 않는다)
    const request = await toWebRequest(req, { maxBodyBytes: MODEL_PROXY_MAX_REQUEST_BYTES, signal: abort.signal });
    response = await handleModelProxy(request);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      req.resume();
      return reply(res, 413, { type: 'error', error: { type: 'request_too_large', message: '요청이 너무 큽니다' } }, { connection: 'close' });
    }
    console.error('[b-studio] 모델 프록시 전용 귀에서 오류가 났습니다:', error instanceof Error ? error.name : 'unknown');
    return reply(res, 500, { type: 'error', error: { type: 'api_error', message: '서버 안에서 오류가 났습니다' } });
  }
  await writeWebResponse(req, res, response);
}

/** 컨테이너의 자체 CLI가 기준으로 삼을 주소(SDK가 `/v1/messages`를 붙인다). 본 서버가 아니라 전용 귀의 포트다 */
export function modelProxyContainerUrl(port: number): string {
  return `http://${AGENT_GATEWAY_HOST}:${port}${MODEL_PROXY_PATH.slice(0, -'/v1/messages'.length)}`;
}

/** 전용 귀를 띄운다(127.0.0.1의 임의 포트) */
export async function startModelProxyListener(): Promise<ModelProxyListener> {
  const server: Server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 500, { error: '서버 안에서 오류가 났습니다' });
      else res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  // 프로세스가 끝나는 것을 막지 않는다
  server.unref();
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// 개발 서버의 HMR로 모듈이 다시 로드돼도 하나만 두도록 전역에 둔다
const holder = globalThis as typeof globalThis & { __bStudioModelProxyListener?: Promise<ModelProxyListener> };

/** 이 프로세스의 전용 귀 포트. 처음 부를 때 띄우고 그 뒤로는 같은 것이다. 띄우지 못하면 던지고 다음에 다시 해 본다 */
export async function ensureModelProxyListener(): Promise<number> {
  const starting = (holder.__bStudioModelProxyListener ??= startModelProxyListener());
  try {
    return (await starting).port;
  } catch (error) {
    if (holder.__bStudioModelProxyListener === starting) holder.__bStudioModelProxyListener = undefined;
    throw error;
  }
}
