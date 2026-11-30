import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  authConfig,
  canManage,
  decideRequest,
  hashToken,
  identify,
  isSameOrigin,
  LOCAL_USER,
  PROXY_SECRET_HEADER,
  sessionClaims,
  sessionUser,
  signPreviewGrant,
  signSession,
  USER_HEADER,
  verifyLogin,
  verifyPreviewGrant,
} from './auth';
import { LOCAL_TOKEN_COOKIE } from './local-token';

const SECRET = 's'.repeat(40);
const ALICE = 'a'.repeat(30);
const BOB = 'b'.repeat(30);
const TOKEN_ENV = { B_STUDIO_AUTH: 'token', B_STUDIO_AUTH_SECRET: SECRET, B_STUDIO_AUTH_TOKENS: `alice:${ALICE}, bob:sha256:${hashToken(BOB)}`, B_STUDIO_AUTH_ADMINS: 'bob' };
const PROXY_SECRET = 'p'.repeat(40);
const PROXY_ENV = { B_STUDIO_AUTH: 'proxy', B_STUDIO_AUTH_PROXY_SECRET: PROXY_SECRET, B_STUDIO_AUTH_USER_HEADER: 'X-Forwarded-Email' };
const NOW = 1_800_000_000_000;

/** 이 서버의 로컬 토큰(시험은 프로세스에 정해 둔 값을 쓴다. 파일을 만들지 않는다) */
const LOCAL_TOKEN = 'ab'.repeat(32);
const store = globalThis as typeof globalThis & { __bStudioLocalToken?: string };
let savedToken: string | undefined;
beforeAll(() => {
  savedToken = store.__bStudioLocalToken;
  store.__bStudioLocalToken = LOCAL_TOKEN;
});
afterAll(() => {
  store.__bStudioLocalToken = savedToken;
});

/** 요청 하나. 로컬 토큰 쿠키를 기본으로 싣는다(`headers.cookie`로 바꾸거나 비울 수 있다) */
const request = (pathname: string, init: { method?: string; headers?: Record<string, string>; cookie?: string; search?: string } = {}) => ({
  method: init.method ?? 'GET',
  pathname,
  search: init.search ?? '',
  headers: new Headers({ host: 'studio.internal:3000', cookie: `${LOCAL_TOKEN_COOKIE}=${LOCAL_TOKEN}`, ...init.headers }),
  cookie: init.cookie,
});

/** 이 컴퓨터의 주소로 온 요청 */
const LOCAL = { host: '127.0.0.1:3000' };

describe('authConfig', () => {
  it('설정하지 않으면 인증 없이 동작하고, 모르는 값과 약한 설정은 거부한다', () => {
    expect(authConfig({}).mode).toBe('none');
    expect(() => authConfig({ B_STUDIO_AUTH: 'sso' })).toThrow('none, token, proxy');
    expect(() => authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_SECRET: 'short' })).toThrow('32자 이상');
    expect(() => authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_TOKENS: '' })).toThrow('하나 이상');
    expect(() => authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_TOKENS: 'alice:short' })).toThrow('24자 이상');
    expect(() => authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_TOKENS: 'alice:sha256:abc' })).toThrow('24자 이상');
    expect(() => authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_TOKENS: `김철수:${ALICE}` })).toThrow('쓸 수 없는 글자');
    expect(() => authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_TOKENS: `alice:${ALICE},carol:${ALICE}` })).toThrow('같은 토큰');
    // 한쪽은 평문, 한쪽은 해시로 적어도 같은 토큰이면 거부한다
    expect(() => authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_TOKENS: `alice:${ALICE},carol:sha256:${hashToken(ALICE)}` })).toThrow('같은 토큰');
    expect(() => authConfig({ ...PROXY_ENV, B_STUDIO_AUTH_PROXY_SECRET: '' })).toThrow('32자 이상');
    expect(() => authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_SESSION_HOURS: '0' })).toThrow('SESSION_HOURS');

    const token = authConfig(TOKEN_ENV);
    expect([...token.tokens.keys()]).toEqual(['alice', 'bob']);
    expect(token.tokens.get('bob')).toEqual({ kind: 'sha256', hash: hashToken(BOB) });
    expect(token.admins).toEqual(new Set(['bob']));
    expect(token.sessionHours).toBe(12);
    expect(authConfig(PROXY_ENV).userHeader).toBe('x-forwarded-email');
  });
});

describe('토큰 로그인과 세션 쿠키', () => {
  const config = authConfig(TOKEN_ENV);

  it('이름과 토큰이 함께 맞아야 하고, 해시로 둔 토큰도 확인한다', () => {
    expect(verifyLogin(config, 'alice', ALICE)).toBe('alice');
    expect(verifyLogin(config, 'bob', BOB)).toBe('bob');
    expect(verifyLogin(config, 'bob', ALICE)).toBeUndefined();
    expect(verifyLogin(config, 'alice', 'x'.repeat(30))).toBeUndefined();
    expect(verifyLogin(config, 'carol', ALICE)).toBeUndefined();
    expect(verifyLogin(config, 'alice', '')).toBeUndefined();
  });

  it('로그인마다 새 세션 ID를 넣고, 서명한 쿠키만 받으며 고치거나 만료되거나 목록에서 빠진 사용자의 쿠키는 거부한다', () => {
    const cookie = signSession('alice', SECRET, NOW, 12);
    const claims = sessionClaims(cookie, config, NOW + 1_000);
    expect(claims).toMatchObject({ user: 'alice', issuedAt: NOW, expiresAt: NOW + 12 * 3_600_000 });
    expect(claims!.sid).toMatch(/^[0-9a-f]{32}$/);
    expect(sessionClaims(signSession('alice', SECRET, NOW, 12), config, NOW)!.sid).not.toBe(claims!.sid);

    const [payload, signature] = cookie.split('.');
    const forged = Buffer.from(JSON.stringify({ u: 'bob', sid: claims!.sid, iat: NOW, exp: NOW + 3_600_000 })).toString('base64url');
    expect(sessionUser(`${forged}.${signature}`, config, NOW)).toBeUndefined();
    expect(sessionUser(`${payload}.${signature}x`, config, NOW)).toBeUndefined();
    expect(sessionUser(signSession('alice', 'z'.repeat(40), NOW, 12), config, NOW)).toBeUndefined();
    expect(sessionUser(cookie, config, NOW + 12 * 3_600_000 + 1)).toBeUndefined();
    expect(sessionUser(signSession('carol', SECRET, NOW, 12), config, NOW)).toBeUndefined();
    expect(sessionUser('garbage', config, NOW)).toBeUndefined();
    expect(sessionUser(undefined, config, NOW)).toBeUndefined();

    // 세션 ID가 없던 이전 형식의 쿠키는 서명이 맞아도 받지 않는다
    const legacy = Buffer.from(JSON.stringify({ u: 'alice', exp: NOW + 3_600_000 })).toString('base64url');
    expect(sessionUser(`${legacy}.${createHmac('sha256', SECRET).update(legacy).digest('base64url')}`, config, NOW)).toBeUndefined();
  });

  it('로그아웃한 세션 ID와, 무효화한 시각까지 발급한 사용자의 쿠키를 거부한다', () => {
    const cookie = signSession('alice', SECRET, NOW, 12);
    const { sid, expiresAt } = sessionClaims(cookie, config, NOW)!;
    expect(sessionUser(cookie, config, NOW, { sessions: { [sid]: expiresAt }, users: {} })).toBeUndefined();
    expect(sessionUser(signSession('alice', SECRET, NOW, 12), config, NOW, { sessions: { [sid]: expiresAt }, users: {} })).toBe('alice');
    expect(sessionUser(cookie, config, NOW, { sessions: {}, users: { alice: NOW } })).toBeUndefined();
    expect(sessionUser(signSession('alice', SECRET, NOW + 1, 12), config, NOW + 2, { sessions: {}, users: { alice: NOW } })).toBe('alice');
    expect(sessionUser(cookie, config, NOW, { sessions: {}, users: { bob: NOW } })).toBe('alice');
  });
});

describe('identify', () => {
  it('token 모드는 쿠키만 믿고, 브라우저가 보낸 내부 사용자 헤더는 무시한다', () => {
    const config = authConfig(TOKEN_ENV);
    expect(identify(new Headers({ [USER_HEADER]: 'alice' }), undefined, config, NOW)).toBeUndefined();
    expect(identify(new Headers(), signSession('bob', SECRET, NOW, 1), config, NOW)).toBe('bob');
  });

  it('proxy 모드는 SSO 프록시만 아는 값이 맞을 때만 사용자 헤더를 믿는다', () => {
    const config = authConfig(PROXY_ENV);
    expect(identify(new Headers({ 'x-forwarded-email': 'alice@corp.example', [PROXY_SECRET_HEADER]: PROXY_SECRET }), undefined, config)).toBe('alice@corp.example');
    expect(identify(new Headers({ 'x-forwarded-email': 'alice@corp.example' }), undefined, config)).toBeUndefined();
    expect(identify(new Headers({ 'x-forwarded-email': 'alice@corp.example', [PROXY_SECRET_HEADER]: 'q'.repeat(40) }), undefined, config)).toBeUndefined();
    expect(identify(new Headers({ [PROXY_SECRET_HEADER]: PROXY_SECRET }), undefined, config)).toBeUndefined();
  });

  it('인증을 켜지 않으면 로컬 사용자로 본다', () => {
    expect(identify(new Headers(), undefined, authConfig({}))).toBe(LOCAL_USER);
  });
});

describe('권한과 출처', () => {
  it('인증을 켜면 만든 사람과 관리자만 세션을 바꾼다', () => {
    const config = authConfig(TOKEN_ENV);
    expect(canManage('alice', 'alice', config)).toBe(true);
    expect(canManage('alice', 'bob', config)).toBe(false);
    expect(canManage('bob', 'alice', config)).toBe(true);
    expect(canManage('alice', undefined, config)).toBe(false);
    expect(canManage(LOCAL_USER, undefined, authConfig({}))).toBe(true);
  });

  it('상태를 바꾸는 요청의 출처를 확인한다', () => {
    expect(isSameOrigin(new Headers({ host: 'studio.internal:3000', origin: 'http://studio.internal:3000' }))).toBe(true);
    expect(isSameOrigin(new Headers({ host: 'studio.internal:3000', origin: 'https://evil.example' }))).toBe(false);
    expect(isSameOrigin(new Headers({ host: '127.0.0.1:3000', 'x-forwarded-host': 'studio.corp.example', origin: 'https://studio.corp.example' }))).toBe(true);
    expect(isSameOrigin(new Headers({ host: 'studio.internal:3000', origin: 'null' }))).toBe(false);
    expect(isSameOrigin(new Headers({ host: 'studio.internal:3000' }))).toBe(true);
  });
});

describe('decideRequest', () => {
  it('token 모드: 로그인하지 않은 요청은 화면 주소든 API든 401(화면은 없다), 로그인 API는 통과시킨다', () => {
    expect(decideRequest(request('/sessions/abc', { search: '?tab=code' }), TOKEN_ENV, NOW)).toMatchObject({ kind: 'reject', status: 401 });
    expect(decideRequest(request('/api/projects'), TOKEN_ENV, NOW)).toMatchObject({ kind: 'reject', status: 401 });
    expect(decideRequest(request('/api/projects', { headers: { [USER_HEADER]: 'alice' } }), TOKEN_ENV, NOW)).toMatchObject({ kind: 'reject', status: 401 });
    expect(decideRequest(request('/api/auth/login', { method: 'POST' }), TOKEN_ENV, NOW)).toEqual({ kind: 'pass' });
    expect(decideRequest(request('/api/health'), TOKEN_ENV, NOW)).toEqual({ kind: 'pass' });
    // 스테일 라우트 확인도 인증 없이 통과해야 한다(401이면 멀쩡한 서버를 재시작한다)
    expect(decideRequest(request('/api/health/routes'), TOKEN_ENV, NOW)).toEqual({ kind: 'pass' });
    expect(decideRequest(request('/api/projects', { cookie: signSession('alice', SECRET, NOW, 1) }), TOKEN_ENV, NOW)).toEqual({ kind: 'allow', user: 'alice' });
  });

  it('token 모드는 무효화 기록을 읽어 로그아웃한 쿠키를 거부하고, 기록을 읽지 못하면 500으로 막는다', () => {
    const cookie = signSession('alice', SECRET, NOW, 1);
    const { sid } = sessionClaims(cookie, authConfig(TOKEN_ENV), NOW)!;
    expect(decideRequest(request('/api/projects', { cookie }), TOKEN_ENV, NOW, () => ({ sessions: { [sid]: NOW + 3_600_000 }, users: {} }))).toMatchObject({ kind: 'reject', status: 401 });
    const broken = () => {
      throw new Error('revocations.json을(를) 읽지 못했습니다');
    };
    expect(decideRequest(request('/api/projects', { cookie }), TOKEN_ENV, NOW, broken)).toMatchObject({ kind: 'reject', status: 500, message: expect.stringContaining('revocations.json') });
    // 로그인 경로와 인증을 끈 스튜디오는 기록을 읽지 않는다
    expect(decideRequest(request('/api/health'), TOKEN_ENV, NOW, broken)).toEqual({ kind: 'pass' });
    expect(decideRequest(request('/api/projects', { headers: LOCAL }), {}, NOW, broken)).toEqual({ kind: 'allow', user: LOCAL_USER });
  });

  it('다른 출처에서 보낸 상태 변경 요청은 인증 모드와 상관없이 막는다', () => {
    const crossSite = { method: 'POST', headers: { origin: 'https://evil.example' } };
    expect(decideRequest(request('/api/sessions', crossSite), {}, NOW)).toMatchObject({ kind: 'reject', status: 403 });
    expect(decideRequest(request('/api/auth/login', crossSite), TOKEN_ENV, NOW)).toMatchObject({ kind: 'reject', status: 403 });
    expect(decideRequest(request('/api/sessions', { method: 'POST', headers: { ...LOCAL, origin: 'http://127.0.0.1:3000' } }), {}, NOW)).toEqual({ kind: 'allow', user: LOCAL_USER });
    // 이 컴퓨터의 주소로 왔어도 다른 사이트의 화면이 보낸 요청은 막는다
    expect(decideRequest(request('/api/sessions', { method: 'POST', headers: { ...LOCAL, origin: 'https://evil.example' } }), {}, NOW)).toMatchObject({ kind: 'reject', status: 403 });
  });

  it('인증이 없는 모드는 이 컴퓨터의 주소로 온 요청만 받는다. 다른 사이트가 자기 이름을 이 컴퓨터로 풀리게 해도(DNS 리바인딩) 읽지도 쓰지도 못한다 (#675)', () => {
    // 리바인딩된 요청: 브라우저가 그 사이트의 이름을 Host와 Origin 양쪽에 넣는다. 같은 출처 검사는 둘이 같아 지나간다
    const rebound = { host: 'evil.example:3000', origin: 'http://evil.example:3000' };
    expect(decideRequest(request('/api/sessions', { headers: rebound }), {}, NOW)).toMatchObject({ kind: 'reject', status: 403, message: expect.stringContaining('B_STUDIO_ALLOWED_HOSTS') });
    expect(decideRequest(request('/api/sessions/abc/messages', { method: 'POST', headers: rebound }), {}, NOW)).toMatchObject({ kind: 'reject', status: 403 });
    // 화면도 내주지 않는다(세션 내용이 화면에 실린다)
    expect(decideRequest(request('/sessions/abc', { headers: rebound }), {}, NOW)).toMatchObject({ kind: 'reject', status: 403 });

    for (const host of ['127.0.0.1:3000', 'localhost:3000', 'LOCALHOST', '[::1]:3000', '127.0.0.1']) {
      expect(decideRequest(request('/api/sessions', { headers: { host } }), {}, NOW)).toEqual({ kind: 'allow', user: LOCAL_USER });
    }
    // 루프백처럼 보이는 다른 이름과, 브라우저의 스크립트가 넣을 수 있는 헤더는 믿지 않는다
    for (const host of ['127.0.0.1.evil.example', 'localhost.evil.example:3000', 'evil-localhost', '127.0.0.2', '0.0.0.0:3000', '']) {
      expect(decideRequest(request('/api/sessions', { headers: { host } }), {}, NOW)).toMatchObject({ kind: 'reject', status: 403 });
    }
    expect(decideRequest(request('/api/sessions', { headers: { ...rebound, 'x-forwarded-host': '127.0.0.1:3000' } }), {}, NOW)).toMatchObject({ kind: 'reject', status: 403 });

    // 상태 확인 경로는 사용자 데이터가 없어 그대로 통과한다(컨테이너의 상태 확인이 IP로 부른다)
    expect(decideRequest(request('/api/health', { headers: { host: '10.0.0.7:3000' } }), {}, NOW)).toEqual({ kind: 'pass' });
  });

  it('인증이 없는 모드는 공개 경로 말고는 로컬 토큰 쿠키가 있어야 받는다. 경로 꼴을 바꿔도 같다', () => {
    const none = (path: string, cookie?: string, method = 'GET') => decideRequest(request(path, { method, headers: { ...LOCAL, cookie: cookie ?? '' } }), {}, NOW);
    const token = `${LOCAL_TOKEN_COOKIE}=${LOCAL_TOKEN}`;
    // 토큰이 없거나 틀리면 Host가 맞아도 거절한다(같은 컴퓨터의 컨테이너·프로세스는 Host를 꾸밀 수 있다)
    for (const path of ['/api/sessions', '/api/folders', '/api/projects/open', '/api/sessions/abc/steer', '/api/sessions/abc/export', '/api/sessions/abc/events', '/api/ai-accounts']) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        for (const cookie of [undefined, '', `${LOCAL_TOKEN_COOKIE}=`, `${LOCAL_TOKEN_COOKIE}=nope`, `${LOCAL_TOKEN_COOKIE}=${LOCAL_TOKEN}0`, `${LOCAL_TOKEN_COOKIE}=${LOCAL_TOKEN.slice(0, -1)}`, `x${LOCAL_TOKEN_COOKIE}=${LOCAL_TOKEN}`, `${LOCAL_TOKEN_COOKIE.toUpperCase()}=${LOCAL_TOKEN}`, `b_studio_session=${LOCAL_TOKEN}`]) {
          expect(none(path, cookie, method), `${method} ${path} ${cookie}`).toMatchObject({ kind: 'reject', status: 403 });
        }
      }
      expect(none(path, token)).toEqual({ kind: 'allow', user: LOCAL_USER });
    }
    // 같은 이름이 둘이면 첫 값만 본다
    expect(none('/api/folders', `${LOCAL_TOKEN_COOKIE}=bad; ${token}`)).toMatchObject({ kind: 'reject', status: 403 });
    expect(none('/api/folders', `a=1; ${token}; ${LOCAL_TOKEN_COOKIE}=bad`)).toEqual({ kind: 'allow', user: LOCAL_USER });
    // 라우터는 겹친 `/`, 끝 `/`, 퍼센트 인코딩을 같은 라우트로 읽는다. 앞단은 경로 꼴로 거르지 않으므로 어느 꼴이든 토큰이 있어야 한다
    for (const path of ['/API/sessions', '/api//sessions', '/api/sessions/', '/api/sessions%2F', '/%61pi/sessions', '/api/%73essions', '//api/sessions', '/api/./sessions', '/api/health/', '/api/health//', '/API/health', '/api//health', '/api/%68ealth', '/api/auth/login', '/api/auth/logout', '/api/healthz', '/', '/x']) {
      expect(none(path), path).toMatchObject({ kind: 'reject', status: 403 });
      expect(none(path, token), path).toEqual({ kind: 'allow', user: LOCAL_USER });
    }
    // 공개 경로는 정확히 일치하는 것뿐이다(상태 확인 둘). 토큰이 없어도 통과하고, 쿼리는 경로가 아니다
    for (const path of ['/api/health', '/api/health/routes']) expect(none(path), path).toEqual({ kind: 'pass' });
    // 게시판 MCP와 모델 프록시(스위치를 켠 서버)는 따로 로그인 없이 열린다: 라우트가 자기 토큰으로 인증한다
    expect(decideRequest(request('/api/task-plans/p1/board/mcp', { method: 'POST', headers: { ...LOCAL, cookie: '' } }), {}, NOW)).toEqual({ kind: 'pass' });
    expect(decideRequest(request('/api/model-proxy/v1/messages', { method: 'POST', headers: { ...LOCAL, cookie: '' } }), { B_STUDIO_MODEL_PROXY: '1' }, NOW)).toEqual({ kind: 'pass' });
    expect(decideRequest(request('/api/model-proxy/v1/messages', { method: 'POST', headers: { ...LOCAL, cookie: '' } }), {}, NOW)).toMatchObject({ kind: 'reject', status: 403 });
    // 다른 Host는 토큰이 맞아도 Host 쪽 거절이 먼저다
    expect(decideRequest(request('/api/sessions', { headers: { host: 'evil.example' } }), {}, NOW)).toMatchObject({ kind: 'reject', status: 403, message: expect.stringContaining('B_STUDIO_ALLOWED_HOSTS') });
    // 토큰을 확인하는 함수를 주입할 수 있다(앞단 시험·벡터가 쓴다). 인증을 켠 모드는 이 확인을 하지 않는다
    expect(decideRequest(request('/api/sessions', { headers: { ...LOCAL, cookie: '' } }), {}, NOW, undefined, () => true)).toEqual({ kind: 'allow', user: LOCAL_USER });
    expect(decideRequest(request('/api/projects', { cookie: signSession('alice', SECRET, NOW, 1), headers: { host: 'studio.internal', cookie: '' } }), TOKEN_ENV, NOW, undefined, () => false)).toEqual({ kind: 'allow', user: 'alice' });
  });

  it('인증 없이 다른 이름으로 띄운 구성은 그 이름을 적어야 받는다. 적은 이름만 받는다', () => {
    const env = { B_STUDIO_ALLOWED_HOSTS: ' Studio.Internal , build-box ' };
    expect(decideRequest(request('/api/sessions'), env, NOW)).toEqual({ kind: 'allow', user: LOCAL_USER });
    expect(decideRequest(request('/api/sessions', { headers: { host: 'build-box:8080' } }), env, NOW)).toEqual({ kind: 'allow', user: LOCAL_USER });
    expect(decideRequest(request('/api/sessions', { headers: LOCAL }), env, NOW)).toEqual({ kind: 'allow', user: LOCAL_USER });
    expect(decideRequest(request('/api/sessions', { headers: { host: 'evil.example:3000' } }), env, NOW)).toMatchObject({ kind: 'reject', status: 403 });
    expect(decideRequest(request('/api/sessions', { headers: { host: 'studio.internal.evil.example' } }), env, NOW)).toMatchObject({ kind: 'reject', status: 403 });
    // 적어 둔 이름으로 와도 다른 사이트의 화면이 보낸 쓰기 요청은 막는다
    expect(decideRequest(request('/api/sessions', { method: 'POST', headers: { origin: 'https://evil.example' } }), env, NOW)).toMatchObject({ kind: 'reject', status: 403 });
    // 빈 값과 쉼표만 있는 값은 아무 이름도 허용하지 않는다
    expect(decideRequest(request('/api/sessions'), { B_STUDIO_ALLOWED_HOSTS: ' , ' }, NOW)).toMatchObject({ kind: 'reject', status: 403 });
  });

  it('인증을 켠 모드는 Host로 거르지 않는다(누구인지는 쿠키와 프록시가 가린다)', () => {
    expect(decideRequest(request('/api/projects', { headers: { host: 'studio.corp.example' }, cookie: signSession('alice', SECRET, NOW, 1) }), TOKEN_ENV, NOW)).toEqual({ kind: 'allow', user: 'alice' });
    expect(decideRequest(request('/', { headers: { host: 'studio.corp.example', 'x-forwarded-email': 'alice@corp.example', [PROXY_SECRET_HEADER]: PROXY_SECRET } }), PROXY_ENV, NOW)).toEqual({ kind: 'allow', user: 'alice@corp.example' });
  });

  it('게시판 MCP 경로는 로그인 쿠키 없이도 통과시킨다 — 그 라우트 안에서 토큰으로 따로 인증한다(외부 에이전트 연결)', () => {
    expect(decideRequest(request('/api/task-plans/plan-1/board/mcp'), TOKEN_ENV, NOW)).toEqual({ kind: 'pass' });
    expect(decideRequest(request('/api/task-plans/plan-1/board/mcp', { method: 'POST' }), TOKEN_ENV, NOW)).toEqual({ kind: 'pass' });
    expect(decideRequest(request('/api/task-plans/plan-1/board/mcp', { method: 'DELETE' }), PROXY_ENV, NOW)).toEqual({ kind: 'pass' });
    // 토큰을 내주는 라우트(mint·revoke)는 그대로 로그인이 있어야 한다 — 공개는 /board/mcp 하나뿐이다
    expect(decideRequest(request('/api/task-plans/plan-1/board/tokens', { method: 'POST' }), TOKEN_ENV, NOW)).toMatchObject({ kind: 'reject', status: 401 });
  });

  it('모델 프록시 경로는 운영자가 스위치를 켠 서버에서만, 그 경로 하나만 로그인 없이 통과시킨다 — 라우트 안에서 세션 토큰으로 따로 인증한다', () => {
    const on = { ...TOKEN_ENV, B_STUDIO_MODEL_PROXY: '1' };
    const proxyOn = { ...PROXY_ENV, B_STUDIO_MODEL_PROXY: '1' };
    expect(decideRequest(request('/api/model-proxy/v1/messages', { method: 'POST' }), on, NOW)).toEqual({ kind: 'pass' });
    expect(decideRequest(request('/api/model-proxy/v1/messages', { method: 'POST' }), proxyOn, NOW)).toEqual({ kind: 'pass' });
    // 스위치가 꺼져 있거나 1이 아니면 예외는 없다
    expect(decideRequest(request('/api/model-proxy/v1/messages', { method: 'POST' }), TOKEN_ENV, NOW)).toMatchObject({ kind: 'reject', status: 401 });
    for (const value of ['true', '0', 'yes', '']) {
      expect(decideRequest(request('/api/model-proxy/v1/messages', { method: 'POST' }), { ...TOKEN_ENV, B_STUDIO_MODEL_PROXY: value }, NOW)).toMatchObject({ kind: 'reject', status: 401 });
    }
    // 스위치를 켜도 그 경로 하나뿐이다: 다른 경로·끝 슬래시·하위 경로는 로그인이 있어야 한다
    for (const path of ['/api/model-proxy/v1/messages/', '/api/model-proxy/v1', '/api/model-proxy/v1/models', '/api/model-proxy/v1/messages/x', '/api/model-proxy', '/api/sessions']) {
      expect(decideRequest(request(path, { method: 'POST' }), on, NOW), path).toMatchObject({ kind: 'reject', status: 401 });
    }
    // 같은 출처 검사는 예외보다 앞이다: 다른 출처의 브라우저가 보낸 쓰기는 막는다
    expect(decideRequest(request('/api/model-proxy/v1/messages', { method: 'POST', headers: { origin: 'https://evil.example', host: 'studio.corp.example' } }), on, NOW)).toMatchObject({ kind: 'reject', status: 403 });
  });

  it('proxy 모드는 로그인 화면 대신 SSO를 거치라고 알리고, 설정이 틀리면 500으로 막는다', () => {
    expect(decideRequest(request('/'), PROXY_ENV, NOW)).toMatchObject({ kind: 'reject', status: 401 });
    expect(decideRequest(request('/', { headers: { 'x-forwarded-email': 'alice@corp.example', [PROXY_SECRET_HEADER]: PROXY_SECRET } }), PROXY_ENV, NOW)).toEqual({
      kind: 'allow',
      user: 'alice@corp.example',
    });
    expect(decideRequest(request('/'), { B_STUDIO_AUTH: 'token' }, NOW)).toMatchObject({ kind: 'reject', status: 500 });
  });
});

describe('미리보기 접근 티켓과 쿠키', () => {
  const config = authConfig(TOKEN_ENV);
  const HOST = `web--67e417ec--${'c'.repeat(32)}.preview.corp.example`;
  const sid = 'd'.repeat(32);
  const grant = { host: HOST, user: 'alice', sid, issuedAt: NOW, expiresAt: NOW + 60_000, nonce: 'e'.repeat(32), sessionExpiresAt: NOW + 3_600_000 };

  it('서명한 티켓을 같은 호스트에서만 받고, 쿠키 자리에는 쓰지 못한다', () => {
    const ticket = signPreviewGrant('ticket', grant, config);
    expect(verifyPreviewGrant(ticket, 'ticket', `${HOST.toUpperCase()}:4100`, config, NOW + 1_000)).toEqual(grant);
    expect(verifyPreviewGrant(ticket, 'cookie', HOST, config, NOW)).toBeUndefined();
    expect(verifyPreviewGrant(ticket, 'ticket', HOST.replace('web--', 'api--'), config, NOW)).toBeUndefined();
    expect(verifyPreviewGrant(ticket, 'ticket', HOST, config, NOW + 60_000)).toBeUndefined();
    expect(verifyPreviewGrant(`${ticket}x`, 'ticket', HOST, config, NOW)).toBeUndefined();
    // 세션 쿠키 서명 키로 만든 값은 미리보기 서명으로 통하지 않는다
    expect(verifyPreviewGrant(signSession('alice', SECRET, NOW, 1), 'ticket', HOST, config, NOW)).toBeUndefined();
  });

  it('token 모드는 로그아웃한 세션, 무효화한 사용자, 목록에서 빠진 사용자, 세션 ID가 없는 값을 거부한다', () => {
    const cookie = signPreviewGrant('cookie', { ...grant, expiresAt: NOW + 3_600_000 }, config);
    expect(verifyPreviewGrant(cookie, 'cookie', HOST, config, NOW)).toBeDefined();
    expect(verifyPreviewGrant(cookie, 'cookie', HOST, config, NOW, { sessions: { [sid]: NOW + 1 }, users: {} })).toBeUndefined();
    expect(verifyPreviewGrant(cookie, 'cookie', HOST, config, NOW, { sessions: {}, users: { alice: NOW } })).toBeUndefined();
    expect(verifyPreviewGrant(cookie, 'cookie', HOST, authConfig({ ...TOKEN_ENV, B_STUDIO_AUTH_TOKENS: `bob:${BOB}` }), NOW)).toBeUndefined();
    expect(verifyPreviewGrant(signPreviewGrant('cookie', { ...grant, sid: undefined }, config), 'cookie', HOST, config, NOW)).toBeUndefined();
  });

  it('proxy 모드는 세션 ID 없이 프록시 비밀 값에서 만든 키로 확인하고, 인증을 끄면 받지 않는다', () => {
    const proxy = authConfig(PROXY_ENV);
    const proxyGrant = { host: HOST, user: 'alice@corp.example', issuedAt: NOW, expiresAt: NOW + 60_000 };
    const cookie = signPreviewGrant('cookie', proxyGrant, proxy);
    expect(verifyPreviewGrant(cookie, 'cookie', HOST, proxy, NOW)).toEqual(proxyGrant);
    expect(verifyPreviewGrant(cookie, 'cookie', HOST, config, NOW)).toBeUndefined();
    expect(verifyPreviewGrant(cookie, 'cookie', HOST, authConfig({}), NOW)).toBeUndefined();
  });
});
