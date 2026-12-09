import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentUsage } from '@jangseung/agent';
import {
  MODEL_PROXY_MAX_REQUEST_BYTES,
  MODEL_PROXY_MAX_RESPONSE_BYTES,
  MODEL_PROXY_TIMEOUT_MS,
  modelProxyKey,
  modelProxyResolution,
  type ModelProxyConfig,
} from './model-proxy-config';

/**
 * 모델 프록시: 컨테이너 안의 자체 CLI가 모델 요청을 이 서버로 보내면, 서버가 서버 설정의 키를 붙여 설정한 상류로 보낸다.
 * 컨테이너에는 키가 없다(환경·관문 폴더·인자·이미지 어디에도). 컨테이너가 가진 것은 이 세션에서만 통하는 토큰뿐이다.
 *
 * 막는 쪽/여는 쪽: 이 모듈의 판정은 모두 **막는 쪽**이다(토큰 확인, 모델 허용 목록, 크기·시간 상한). 요청이 정할 수 있는 것은 JSON 본문의 모델 이름(허용 목록 안에서)과 메시지 내용뿐이고,
 * 상류 주소·경로·키·헤더는 서버가 정한다. 모르는 입력은 거절한다.
 */

const TOKEN_PREFIX = 'bsmp_';
/** 토큰이 통하는 시간. 터미널을 다시 열 때 남은 토큰을 다시 쓰고, 만료됐으면 새로 낸다 */
export const MODEL_PROXY_TOKEN_TTL_MS = 12 * 60 * 60_000;
/** 세션 하나가 동시에 상류로 보낼 수 있는 요청 수 */
export const MODEL_PROXY_MAX_INFLIGHT = 4;
/** 상류가 돌려준 오류 본문을 읽는 상한(가려서 클라이언트에 돌려준다) */
const ERROR_BODY_LIMIT = 64 * 1024;
const REDACTED = '[가림]';

/** 토큰을 가진 세션. `alive`가 거짓이면(세션이 멈추거나 지워졌다) 토큰이 남아 있어도 거절한다 */
export interface ProxyGrantInput {
  sessionId: string;
  /** 사용량을 붙일 사람. 인증을 끈 개인 PC에서는 없을 수 있다 */
  owner?: string;
  alive: () => boolean;
}

interface Grant extends ProxyGrantInput {
  token: string;
  digest: Buffer;
  expiresAt: number;
  inflight: number;
}

interface ProxyStore {
  grants: Map<string, Grant>;
  bySession: Map<string, UsageTally>;
  byOwner: Map<string, UsageTally>;
}

export interface UsageTally extends AgentUsage {
  requests: number;
}

// 개발 서버의 HMR로 모듈이 다시 로드돼도 토큰과 사용량을 잃지 않도록 전역에 둔다(다른 서버 상태와 같은 이유)
const globalStore = globalThis as typeof globalThis & { __bStudioModelProxy?: ProxyStore };
const store: ProxyStore = (globalStore.__bStudioModelProxy ??= { grants: new Map(), bySession: new Map(), byOwner: new Map() });

const digestOf = (token: string): Buffer => createHash('sha256').update(token).digest();

/**
 * 세션의 토큰을 낸다. 세션마다 하나다 — 남은 토큰이 있고 아직 통하면 그대로 돌려주고(떠 있는 CLI가 쓰던 값이 바뀌지 않는다), 아니면 새로 낸다.
 * 토큰은 메모리에만 있다(디스크에 두는 곳은 컨테이너에 붙이는 세션별 관문 폴더뿐이다). 서버를 다시 띄우면 모두 무효다
 */
export function issueModelProxyToken(input: ProxyGrantInput, now = Date.now()): string {
  const current = store.grants.get(input.sessionId);
  if (current && current.expiresAt > now && current.alive()) {
    current.alive = input.alive;
    if (input.owner !== undefined) current.owner = input.owner;
    return current.token;
  }
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
  store.grants.set(input.sessionId, { ...input, token, digest: digestOf(token), expiresAt: now + MODEL_PROXY_TOKEN_TTL_MS, inflight: 0 });
  return token;
}

/** 세션이 멈추거나 닫히거나 지워질 때 부른다. 그 세션의 토큰은 그 순간부터 거절한다 */
export function revokeModelProxyToken(sessionId: string): void {
  store.grants.delete(sessionId);
}

/**
 * 제시된 토큰의 세션. 저장된 모든 토큰과 같은 길이의 해시를 상수 시간으로 견주고(일찍 끝내지 않는다) 마지막에 만료·세션 생존을 본다.
 * 없는 토큰·다른 세션 것·만료·세션이 멈춤은 모두 같은 `undefined`다 — 어느 쪽인지 알리지 않는다
 */
export function authenticateModelProxyToken(presented: string | null | undefined, now = Date.now()): Grant | undefined {
  const digest = digestOf(typeof presented === 'string' ? presented.slice(0, 256) : '');
  let found: Grant | undefined;
  for (const grant of store.grants.values()) {
    if (timingSafeEqual(grant.digest, digest)) found = grant;
  }
  if (!found) return undefined;
  if (found.expiresAt <= now || !found.alive()) {
    // 통하지 않는 토큰은 치운다(같은 세션의 새 토큰을 가리지 않도록 같은 것일 때만)
    if (store.grants.get(found.sessionId) === found) store.grants.delete(found.sessionId);
    return undefined;
  }
  return found;
}

/** 세션·사람별로 센 사용량(프록시가 상류 응답에서 읽은 값). 시험과 점검용이다 */
export function modelProxyUsage(key: { sessionId: string } | { owner: string }): UsageTally | undefined {
  const tally = 'sessionId' in key ? store.bySession.get(key.sessionId) : store.byOwner.get(key.owner);
  return tally ? { ...tally } : undefined;
}

/** 시험이 상태를 비운다 */
export function resetModelProxyForTests(): void {
  store.grants.clear();
  store.bySession.clear();
  store.byOwner.clear();
}

function addTally(map: Map<string, UsageTally>, key: string, usage: AgentUsage): void {
  const before = map.get(key) ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0 };
  map.set(key, {
    inputTokens: before.inputTokens + usage.inputTokens,
    outputTokens: before.outputTokens + usage.outputTokens,
    cacheReadTokens: before.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: before.cacheWriteTokens + usage.cacheWriteTokens,
    requests: before.requests + 1,
  });
}

// ─── 가리기 ─────────────────────────────────────────────────────────────────────────────────────

/** 키처럼 생긴 글(Anthropic·OpenAI 꼴)과 서버 설정의 키 값을 가린다. 응답·오류·로그에 쓰기 전에 거친다 */
export function redactSecrets(text: string, key: string | undefined): string {
  let out = text;
  if (key) out = out.split(key).join(REDACTED);
  return out.replace(/\bsk-[A-Za-z0-9_-]{12,}/g, REDACTED);
}

function errorResponse(status: number, type: string, message: string, extra: Record<string, string> = {}): Response {
  return Response.json({ type: 'error', error: { type, message } }, { status, headers: { 'cache-control': 'no-store', ...extra } });
}

// ─── 사용량 읽기 ────────────────────────────────────────────────────────────────────────────────

const emptyUsage = (): AgentUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function mergeUsage(into: AgentUsage, usage: unknown, { replaceOutput }: { replaceOutput: boolean }): void {
  if (typeof usage !== 'object' || usage === null) return;
  const u = usage as Record<string, unknown>;
  if ('input_tokens' in u) into.inputTokens = numberOf(u.input_tokens);
  if ('cache_read_input_tokens' in u) into.cacheReadTokens = numberOf(u.cache_read_input_tokens);
  if ('cache_creation_input_tokens' in u) into.cacheWriteTokens = numberOf(u.cache_creation_input_tokens);
  if ('output_tokens' in u && (replaceOutput || into.outputTokens === 0)) into.outputTokens = numberOf(u.output_tokens);
}

/** 비스트리밍 응답(JSON)의 사용량 */
export function usageOfMessage(body: unknown): AgentUsage {
  const usage = emptyUsage();
  if (typeof body === 'object' && body !== null) mergeUsage(usage, (body as { usage?: unknown }).usage, { replaceOutput: true });
  return usage;
}

/**
 * 스트리밍 응답(SSE)에서 사용량을 읽는 조각 해석기. `message_start`는 입력·캐시를, `message_delta`는 출력 누계를 싣는다.
 * 줄 하나가 상한을 넘으면 그 뒤로는 읽지 않는다(센 만큼만 센다 — 내려잡은 값이다)
 */
export function createSseUsageReader(): { push(chunk: Uint8Array): void; usage(): AgentUsage } {
  const usage = emptyUsage();
  const decoder = new TextDecoder();
  let pending = '';
  let stopped = false;
  const line = (text: string) => {
    if (!text.startsWith('data:')) return;
    try {
      const data = JSON.parse(text.slice(5).trim()) as { type?: unknown; message?: { usage?: unknown }; usage?: unknown };
      if (data.type === 'message_start') mergeUsage(usage, data.message?.usage, { replaceOutput: true });
      else if (data.type === 'message_delta') mergeUsage(usage, data.usage, { replaceOutput: true });
    } catch {
      // 데이터 줄이 아닌 것·잘린 것은 건너뛴다
    }
  };
  return {
    push(chunk) {
      if (stopped) return;
      pending += decoder.decode(chunk, { stream: true });
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        line(pending.slice(0, newline).replace(/\r$/, ''));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
      if (pending.length > 1024 * 1024) {
        pending = '';
        stopped = true;
      }
    },
    usage: () => ({ ...usage }),
  };
}

// ─── 요청 처리 ──────────────────────────────────────────────────────────────────────────────────

export interface ModelProxyDeps {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  /** 상류 호출의 시간 상한(시험이 줄인다) */
  timeoutMs?: number;
  /** 상류 응답 상한(시험이 줄인다) */
  maxResponseBytes?: number;
  log?: (message: string) => void;
}

const ANTHROPIC_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const BETA_HEADER = /^[A-Za-z0-9._,\- ]{1,512}$/;
/** 상류 응답 머리 중 클라이언트에 돌려주는 것. 그 밖(set-cookie, 인코딩, 길이, 상류의 내부 머리)은 버린다 */
const PASSED_RESPONSE_HEADERS = ['content-type', 'request-id', 'retry-after'] as const;

/** `?beta=true`만 상류에 넘긴다. 질의가 없거나 정확히 그것이면 통과, 그 밖의 질의는 거절한다 */
function upstreamQuery(search: string): string | undefined {
  if (search === '') return '';
  if (search === '?beta=true') return '?beta=true';
  return undefined;
}

function parseBody(bytes: Uint8Array): { model: string; stream: boolean; parsed: object } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return { error: '요청 본문이 올바른 JSON이 아닙니다' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { error: '요청 본문은 JSON 객체여야 합니다' };
  const { model, stream } = parsed as { model?: unknown; stream?: unknown };
  if (typeof model !== 'string' || !model) return { error: '요청에 model이 없습니다' };
  if (stream !== undefined && typeof stream !== 'boolean') return { error: 'stream은 true나 false여야 합니다' };
  return { model, stream: stream === true, parsed };
}

/**
 * `POST /api/model-proxy/v1/messages`. 순서: 설정 → 토큰 → 질의·크기 → 본문(모델 허용 목록) → 동시 요청 → 상류.
 * 토큰은 `x-api-key`(Anthropic SDK가 apiKey를 보내는 머리)로만 받는다. 앞단 인증은 이 경로를 통과시키므로(auth.ts) 인증은 여기가 전부다
 */
export async function handleModelProxy(request: Request, deps: ModelProxyDeps = {}): Promise<Response> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.error(message));
  const resolution = modelProxyResolution(env);
  if (!resolution.ready) return errorResponse(503, 'api_error', '모델 프록시가 켜져 있지 않습니다');
  const config: ModelProxyConfig = resolution.config;
  const key = modelProxyKey(env);
  if (!key) return errorResponse(503, 'api_error', '모델 프록시가 켜져 있지 않습니다');

  // 1) 인증. 어떤 이유로 거절했는지 알리지 않는다
  const grant = authenticateModelProxyToken(request.headers.get('x-api-key'), now());
  if (!grant) return errorResponse(401, 'authentication_error', '세션 토큰이 없거나 올바르지 않습니다');

  // 2) 질의와 크기(읽기 전에 선언된 길이부터)
  const query = upstreamQuery(new URL(request.url).search);
  if (query === undefined) return errorResponse(400, 'invalid_request_error', '지원하지 않는 질의입니다');
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MODEL_PROXY_MAX_REQUEST_BYTES) return errorResponse(413, 'request_too_large', '요청이 너무 큽니다');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MODEL_PROXY_MAX_REQUEST_BYTES) return errorResponse(413, 'request_too_large', '요청이 너무 큽니다');

  // 3) 본문: 모델은 허용 목록 안에서만
  const body = parseBody(bytes);
  if ('error' in body) return errorResponse(400, 'invalid_request_error', body.error);
  if (!config.models.includes(body.model)) return errorResponse(403, 'permission_error', `이 서버가 허용하지 않는 모델입니다: ${body.model.slice(0, 80)}`);

  // 상류에는 확인한 객체를 다시 써서 보낸다. 원본 바이트를 보내면 같은 키가 겹친 본문(`"model"` 두 번)을 상류 파서가 우리와 다르게 읽어 허용 목록을 비켜 간다
  const forward = new TextEncoder().encode(JSON.stringify(body.parsed));
  if (forward.byteLength > MODEL_PROXY_MAX_REQUEST_BYTES) return errorResponse(413, 'request_too_large', '요청이 너무 큽니다');

  // 4) 동시 요청 수
  if (grant.inflight >= MODEL_PROXY_MAX_INFLIGHT) return errorResponse(429, 'rate_limit_error', '이 세션이 동시에 보낼 수 있는 요청 수를 넘었습니다');

  // 5) 상류. 주소·경로는 서버 설정과 상수뿐이다. 머리는 하나씩 서버가 정한다(클라이언트의 머리를 통째로 넘기지 않는다)
  const headers = new Headers({
    'content-type': 'application/json',
    accept: body.stream ? 'text/event-stream' : 'application/json',
    'x-api-key': key,
    'anthropic-version': ANTHROPIC_VERSION.test(request.headers.get('anthropic-version') ?? '') ? request.headers.get('anthropic-version')! : '2023-06-01',
    'user-agent': 'b-studio-model-proxy',
  });
  const beta = request.headers.get('anthropic-beta');
  if (beta && BETA_HEADER.test(beta)) headers.set('anthropic-beta', beta);

  const maxResponse = deps.maxResponseBytes ?? MODEL_PROXY_MAX_RESPONSE_BYTES;
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? MODEL_PROXY_TIMEOUT_MS);
  const cancel = new AbortController();
  const signal = AbortSignal.any([request.signal, timeout, cancel.signal]);
  grant.inflight += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    grant.inflight = Math.max(0, grant.inflight - 1);
  };

  let upstream: Response;
  try {
    // redirect: manual — 상류가 다른 곳으로 돌려보내도 따라가지 않는다(키가 다른 호스트로 가지 않는다)
    upstream = await (deps.fetch ?? fetch)(`${config.upstream}/v1/messages${query}`, { method: 'POST', headers, body: forward, redirect: 'manual', signal });
  } catch (error) {
    release();
    log(`[b-studio] 모델 프록시: 상류에 연결하지 못했습니다 (세션 ${grant.sessionId.slice(0, 8)}): ${redactSecrets(error instanceof Error ? `${error.name}: ${error.message}` : String(error), key).slice(0, 300)}`);
    if (timeout.aborted) return errorResponse(504, 'timeout_error', '모델 서버가 제때 답하지 않았습니다');
    return errorResponse(502, 'api_error', '모델 서버에 연결하지 못했습니다');
  }

  if (!upstream.ok) {
    release();
    // 오류 본문은 상한까지만 읽고, 키를 가린 뒤 우리 꼴로 다시 쓴다(상류의 머리·본문을 그대로 넘기지 않는다)
    const text = redactSecrets(await readLimited(upstream, ERROR_BODY_LIMIT), key);
    log(`[b-studio] 모델 프록시: 상류가 ${upstream.status}로 답했습니다 (세션 ${grant.sessionId.slice(0, 8)}, 모델 ${body.model})`);
    // 상류가 우리 키를 거절하거나 리다이렉트하면 운영자의 문제다. 클라이언트에는 세션 토큰이 틀렸다는 뜻으로 읽히지 않게 502로 바꾼다
    if (upstream.status === 401 || upstream.status === 403 || (upstream.status >= 300 && upstream.status < 400)) return errorResponse(502, 'api_error', '모델 서버가 이 서버의 인증을 받아 주지 않았습니다. 운영자에게 알리세요');
    let type = 'api_error';
    let message = `모델 서버가 ${upstream.status}로 답했습니다`;
    try {
      const parsed = JSON.parse(text) as { error?: { type?: unknown; message?: unknown } };
      if (typeof parsed.error?.type === 'string' && /^[a-z_]{1,64}$/.test(parsed.error.type)) type = parsed.error.type;
      if (typeof parsed.error?.message === 'string') message = parsed.error.message.slice(0, 2000);
    } catch {
      // JSON이 아니면 기본 문구
    }
    const pass: Record<string, string> = {};
    const retry = upstream.headers.get('retry-after');
    if (retry && /^\d{1,6}$/.test(retry)) pass['retry-after'] = retry;
    return errorResponse(upstream.status, type, message, pass);
  }

  if (!upstream.body) {
    release();
    return errorResponse(502, 'api_error', '모델 서버의 응답이 비어 있습니다');
  }

  const count = (usage: AgentUsage) => {
    addTally(store.bySession, grant.sessionId, usage);
    if (grant.owner) addTally(store.byOwner, grant.owner, usage);
  };
  const responseHeaders = new Headers({ 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  for (const name of PASSED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value && value.length <= 256 && !/[\r\n]/.test(value)) responseHeaders.set(name, value);
  }

  const streaming = (upstream.headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream');
  const reader = upstream.body.getReader();
  const sse = createSseUsageReader();
  const raw: Uint8Array[] = [];
  let total = 0;
  let counted = false;
  const finish = (usage: AgentUsage) => {
    if (counted) return;
    counted = true;
    release();
    count(usage);
    log(`[b-studio] 모델 프록시: 세션 ${grant.sessionId.slice(0, 8)} 모델 ${body.model} 입력 ${usage.inputTokens} 출력 ${usage.outputTokens}`);
  };

  if (!streaming) {
    // 비스트리밍: 상한까지 모아 읽고 사용량을 센 뒤 그대로 돌려준다
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxResponse) {
          cancel.abort();
          finish(emptyUsage());
          return errorResponse(502, 'api_error', '모델 서버의 응답이 너무 큽니다');
        }
        raw.push(value);
      }
    } catch {
      finish(emptyUsage());
      return errorResponse(timeout.aborted ? 504 : 502, timeout.aborted ? 'timeout_error' : 'api_error', '모델 서버의 응답을 끝까지 받지 못했습니다');
    }
    const buffer = Buffer.concat(raw);
    let usage = emptyUsage();
    try {
      usage = usageOfMessage(JSON.parse(buffer.toString('utf8')));
    } catch {
      // JSON이 아니면 센 것이 없다
    }
    finish(usage);
    return new Response(buffer, { status: 200, headers: responseHeaders });
  }

  // 스트리밍: 조각을 바로 넘기며 센다. 상한을 넘기면 상류를 끊고 스트림을 오류로 닫는다. 클라이언트가 끊어도 끝에서 센 만큼은 센다
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish(sse.usage());
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxResponse) {
          cancel.abort();
          finish(sse.usage());
          controller.error(new Error('모델 응답이 상한을 넘었습니다'));
          return;
        }
        sse.push(value);
        controller.enqueue(value);
      } catch (error) {
        finish(sse.usage());
        controller.error(error);
      }
    },
    cancel() {
      cancel.abort();
      finish(sse.usage());
    },
  });
  return new Response(stream, { status: 200, headers: responseHeaders });
}

/** 상한까지만 읽은 본문 글. 상한을 넘는 부분은 버린다 */
async function readLimited(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // 읽다 실패하면 읽은 만큼만
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, limit).toString('utf8');
}
