/**
 * 인증을 켠 서버(token 방식)에 붙는 데 쓰는 것: 주소 정리, 로그인, 세션 쿠키 검사. desk와 스크립트 제어 명령(ctl/connect.ts)이
 * 같은 코드를 쓴다. 쿠키는 이 서버가 준 세션 쿠키 한 가지만 받고, 값에 쓸 수 없는 글자가 있으면 저장도 사용도 하지 않는다.
 *
 * SESSION_COOKIE는 스튜디오의 apps/studio/lib/server/auth.ts와 같은 값이다. desk는 스튜디오 코드를 가져오지 않으므로(desk/types.ts)
 * 값을 복사해 두고, remote.test.ts가 두 값이 같은지 확인한다.
 */

export const SESSION_COOKIE = 'b_studio_session';
/** 서버 세션 시간의 상한(JANGSEUNG_AUTH_SESSION_HOURS 최대 720시간)과 같다. 더 길게 알리면 이 값으로 줄인다 */
const MAX_COOKIE_SECONDS = 720 * 3600;
/** 쿠키 값의 상한. 서명한 세션은 수백 자다 */
const MAX_VALUE = 2048;
/** RFC 6265의 cookie-octet: 공백·제어 문자·`"`·`,`·`;`·`\`를 뺀 출력 가능한 글자 */
const COOKIE_VALUE = new RegExp(`^[\\x21\\x23-\\x2B\\x2D-\\x3A\\x3C-\\x5B\\x5D-\\x7E]{1,${MAX_VALUE}}$`);

/** 서버 주소를 정리한다. 경로·쿼리·계정 정보는 받지 않는다(그 주소 아래에 요청을 붙이므로 뜻이 달라진다) */
export function normalizeOrigin(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** 이 컴퓨터를 가리키는 주소인가(127.0.0.1·localhost·::1) */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  } catch {
    return false;
  }
}

/** 이 컴퓨터가 아닌 곳에 평문 http로 붙으면 토큰과 세션 쿠키가 암호화 없이 나간다. 막지는 않고 알린다 */
export function plainHttpWarning(origin: string): string | undefined {
  if (!origin.startsWith('http://') || isLoopbackOrigin(origin)) return undefined;
  return `${origin}은 암호화하지 않은 http입니다. 접근 토큰과 세션 쿠키가 그대로 오갑니다. 믿을 수 있는 사설망·VPN이 아니라면 https 주소를 쓰세요`;
}

/** `이름=값` 한 쌍이 서버의 세션 쿠키이고 값에 쓸 수 없는 글자(CR·LF·`;`·제어 문자·공백 등)가 없는가 */
export function isSessionCookiePair(pair: unknown): pair is string {
  if (typeof pair !== 'string') return false;
  const eq = pair.indexOf('=');
  return eq > 0 && pair.slice(0, eq) === SESSION_COOKIE && COOKIE_VALUE.test(pair.slice(eq + 1));
}

export interface ParsedSessionCookie {
  /** `이름=값` */
  cookie: string;
  /** Max-Age로 구한 만료 시각(ms). 알리지 않았거나 읽지 못하면 없다("모른다": 서버의 401에 맡긴다) */
  expiresAt?: number;
}

/**
 * 로그인 응답의 Set-Cookie 줄들에서 세션 쿠키를 꺼낸다. 이름이 다르거나 값이 이상하거나 지우라는 응답(Max-Age 0 이하)이면 없다.
 * 같은 이름이 여럿이면 처음 것만 본다
 */
export function parseSessionSetCookie(lines: readonly string[], now: number): ParsedSessionCookie | undefined {
  for (const line of lines) {
    const [first, ...attributes] = line.split(';');
    const pair = first?.trim() ?? '';
    if (!pair.startsWith(`${SESSION_COOKIE}=`)) continue;
    if (!isSessionCookiePair(pair)) return undefined;
    let expiresAt: number | undefined;
    for (const attribute of attributes) {
      const [name, value] = attribute.split('=').map((part) => part.trim());
      if (name?.toLowerCase() !== 'max-age') continue;
      if (value === undefined || !/^-?\d{1,10}$/.test(value)) break;
      const seconds = Number(value);
      if (seconds <= 0) return undefined;
      expiresAt = now + Math.min(seconds, MAX_COOKIE_SECONDS) * 1000;
      break;
    }
    return { cookie: pair, ...(expiresAt === undefined ? {} : { expiresAt }) };
  }
  return undefined;
}

export type RemoteLoginFailure = 'unreachable' | 'redirect' | 'rejected' | 'locked' | 'failed' | 'no-cookie';

export class RemoteLoginError extends Error {
  readonly kind: RemoteLoginFailure;
  constructor(message: string, kind: RemoteLoginFailure) {
    super(message);
    this.kind = kind;
  }
}

/** 서버가 준 글을 화면에 찍기 전에 제어 문자를 지우고 줄인다 */
export function plainText(value: string, max = 200): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, max);
}

const LOGIN_TIMEOUT_MS = 15_000;

/**
 * 이름과 접근 토큰으로 로그인해 세션 쿠키를 받는다(POST /api/auth/login). 리다이렉트는 따라가지 않는다 —
 * 이름과 토큰이 서버가 보낸 다른 주소로 가면 안 된다. 오류 글에는 토큰도 쿠키 값도 싣지 않는다
 */
export async function loginRemote(origin: string, user: string, token: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<ParsedSessionCookie> {
  let response: Response;
  try {
    response = await fetchImpl(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: user, token }),
      redirect: 'manual',
      signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
    });
  } catch (error) {
    throw new RemoteLoginError(`스튜디오(${origin})에 붙지 못했습니다: ${plainText(error instanceof Error ? error.message : String(error))}`, 'unreachable');
  }
  if (response.status >= 300 && response.status < 400) {
    throw new RemoteLoginError(`서버가 로그인 요청을 다른 주소로 보내려 해서(${response.status}) 따르지 않았습니다. 주소를 확인하세요`, 'redirect');
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown };
    const reason = typeof body.error === 'string' && body.error ? plainText(body.error) : `${response.status}`;
    throw new RemoteLoginError(`로그인하지 못했습니다: ${reason}`, response.status === 429 ? 'locked' : response.status === 401 ? 'rejected' : 'failed');
  }
  const parsed = parseSessionSetCookie(response.headers.getSetCookie(), now());
  if (!parsed) throw new RemoteLoginError('로그인 응답에 쓸 수 있는 세션 쿠키가 없습니다', 'no-cookie');
  return parsed;
}
