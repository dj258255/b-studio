/**
 * 서버 방식 세션 터미널의 모델 프록시 설정. 컨테이너 안의 자체 CLI(API 모드)는 모델 키를 갖지 않고, 이 프록시가 서버 설정의 키를 붙여 상류로 보낸다.
 * 상류 주소·키·모델 허용 목록은 **운영자가 서버 환경 변수로만** 정한다 — 요청이 상류·호스트·경로·모델을 고르지 못한다.
 *
 * 가벼운 모듈이다(환경 변수 읽기뿐): 앞단 인증(auth.ts)과 터미널 허용 판정(terminal-allowed.ts)이 이 모듈만 불러도 sandbox·child_process를 끌어오지 않는다.
 * 읽은 키는 이 모듈의 반환값에 싣지 않는다(키는 `modelProxyKey`로 보낼 때만 꺼낸다)
 */

/** 컨테이너의 자체 CLI가 부르는 경로. 프록시하는 경로는 이 하나뿐이다(자체 CLI는 Messages API의 스트리밍만 쓴다) */
export const MODEL_PROXY_PATH = '/api/model-proxy/v1/messages';
/** 앞단 인증과 터미널 허용 판정이 보는 스위치. 정확히 `1`일 때만 켠다 */
export const MODEL_PROXY_SWITCH_ENV = 'B_STUDIO_MODEL_PROXY';
export const MODEL_PROXY_UPSTREAM_ENV = 'B_STUDIO_MODEL_PROXY_UPSTREAM';
export const MODEL_PROXY_KEY_ENV = 'B_STUDIO_MODEL_PROXY_API_KEY';
export const MODEL_PROXY_MODELS_ENV = 'B_STUDIO_MODEL_PROXY_MODELS';
export const MODEL_PROXY_CONTAINER_URL_ENV = 'B_STUDIO_MODEL_PROXY_CONTAINER_URL';

/** 요청 본문 상한. 앞단(app.ts)이 본문을 읽기 전에 이 값으로 자른다 */
export const MODEL_PROXY_MAX_REQUEST_BYTES = 8 * 1024 * 1024;
/** 상류 응답 상한(스트리밍 포함). 넘으면 상류 연결을 끊는다 */
export const MODEL_PROXY_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
/** 한 요청이 상류와 주고받는 총 시간 */
export const MODEL_PROXY_TIMEOUT_MS = 10 * 60_000;

type Env = Record<string, string | undefined>;

export interface ModelProxyConfig {
  /** 끝 슬래시 없는 상류 기준 주소. `/v1/messages`를 서버가 붙인다 */
  upstream: string;
  /** 요청의 `model`로 허용하는 이름 */
  models: readonly string[];
  /** 컨테이너가 이 서버를 부르는 기준 주소(끝 슬래시 없음). 자체 CLI의 모델 파일에 적힌다 */
  containerBase: string;
}

export type ModelProxyResolution = { ready: true; config: ModelProxyConfig } | { ready: false; reason: string };

/** 운영자가 스위치를 켰는가. 앞단 인증(Node·Rust 앞단이 같은 규칙)이 이 값만 본다 — 정확히 `1` */
export function modelProxySwitchOn(env: Env = process.env): boolean {
  return env[MODEL_PROXY_SWITCH_ENV]?.trim() === '1';
}

function loopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/** 주소 설정을 읽는다. http(s)만, 계정·질의·조각 없음. 원격은 https여야 한다(키가 평문으로 나가지 않게). 틀리면 사유 */
function readBase(name: string, value: string | undefined, { allowPath }: { allowPath: boolean }): { ok: true; base: string; hostname: string } | { ok: false; reason: string } {
  const text = value?.trim();
  if (!text) return { ok: false, reason: `${name}이(가) 비어 있습니다` };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: `${name}이(가) 올바른 주소가 아닙니다` };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, reason: `${name}에는 http(s) 주소만 쓸 수 있습니다` };
  if (url.username || url.password) return { ok: false, reason: `${name}에는 계정 정보를 넣을 수 없습니다` };
  if (url.search || url.hash) return { ok: false, reason: `${name}에는 질의(?)와 조각(#)을 넣을 수 없습니다` };
  const pathname = url.pathname.replace(/\/+$/, '');
  if (!allowPath && pathname) return { ok: false, reason: `${name}에는 경로를 넣을 수 없습니다` };
  return { ok: true, base: `${url.origin}${pathname}`, hostname: url.hostname };
}

/**
 * 모델 프록시를 쓸 수 있는가. 스위치·상류 주소·키·모델 허용 목록이 모두 있고 맞을 때만 ready다(허용 목록이라 모르면 닫는다).
 * 컨테이너 기준 주소는 `B_STUDIO_MODEL_PROXY_CONTAINER_URL`이 없으면 이 서버의 `PORT`로 `http://host.docker.internal:<PORT>`를 만든다. 둘 다 없으면 닫는다
 */
export function modelProxyResolution(env: Env = process.env): ModelProxyResolution {
  if (!modelProxySwitchOn(env)) return { ready: false, reason: `${MODEL_PROXY_SWITCH_ENV}=1이 아닙니다` };
  const upstream = readBase(MODEL_PROXY_UPSTREAM_ENV, env[MODEL_PROXY_UPSTREAM_ENV], { allowPath: true });
  if (!upstream.ok) return { ready: false, reason: upstream.reason };
  // 원격 상류는 https만(키가 평문으로 나가지 않는다). 루프백은 http를 허용한다(시험·로컬 게이트웨이)
  if (upstream.base.startsWith('http:') && !loopbackHost(upstream.hostname)) return { ready: false, reason: `${MODEL_PROXY_UPSTREAM_ENV}의 원격 주소에는 https를 사용해야 합니다` };
  if (!env[MODEL_PROXY_KEY_ENV]?.trim()) return { ready: false, reason: `${MODEL_PROXY_KEY_ENV}가 비어 있습니다` };
  const models = [...new Set((env[MODEL_PROXY_MODELS_ENV] ?? '').split(',').map((item) => item.trim()).filter(Boolean))];
  if (models.length === 0) return { ready: false, reason: `${MODEL_PROXY_MODELS_ENV}에 허용할 모델 이름을 하나 이상 적어야 합니다` };
  let containerBase: string;
  if (env[MODEL_PROXY_CONTAINER_URL_ENV]?.trim()) {
    const read = readBase(MODEL_PROXY_CONTAINER_URL_ENV, env[MODEL_PROXY_CONTAINER_URL_ENV], { allowPath: false });
    if (!read.ok) return { ready: false, reason: read.reason };
    containerBase = read.base;
  } else {
    const port = env.PORT?.trim();
    if (!port || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return { ready: false, reason: `컨테이너가 이 서버를 부를 주소를 정할 수 없습니다. ${MODEL_PROXY_CONTAINER_URL_ENV}를 적거나 PORT를 정하세요` };
    containerBase = `http://host.docker.internal:${Number(port)}`;
  }
  return { ready: true, config: { upstream: upstream.base, models, containerBase } };
}

export function modelProxyReady(env: Env = process.env): boolean {
  return modelProxyResolution(env).ready;
}

/** 서버 설정의 키. 상류로 보낼 때만 꺼내 쓰고 다른 곳에 두지 않는다 */
export function modelProxyKey(env: Env = process.env): string | undefined {
  return env[MODEL_PROXY_KEY_ENV]?.trim() || undefined;
}

/** 컨테이너의 자체 CLI가 기준으로 삼을 주소(`SDK가 /v1/messages`를 붙인다). 경로는 이 프록시의 접두어까지 */
export function modelProxyContainerUrl(config: ModelProxyConfig): string {
  return `${config.containerBase}${MODEL_PROXY_PATH.slice(0, -'/v1/messages'.length)}`;
}
