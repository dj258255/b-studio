import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE as STUDIO_SESSION_COOKIE } from '../../../studio/lib/server/auth';
import { isLoopbackOrigin, isSessionCookiePair, loginRemote, normalizeOrigin, parseSessionSetCookie, plainHttpWarning, RemoteLoginError, SESSION_COOKIE } from './remote';

describe('세션 쿠키 이름', () => {
  it('스튜디오 서버의 세션 쿠키 이름과 같다(값을 복사해 두므로 어긋나면 여기서 실패한다)', () => {
    expect(SESSION_COOKIE).toBe(STUDIO_SESSION_COOKIE);
  });
});

describe('서버 주소', () => {
  it('스킴·호스트·포트만 받고 경로·쿼리·계정 정보는 받지 않는다', () => {
    expect(normalizeOrigin('http://example.com:3000')).toBe('http://example.com:3000');
    expect(normalizeOrigin('HTTPS://Example.COM/')).toBe('https://example.com');
    expect(normalizeOrigin('ftp://x')).toBeUndefined();
    expect(normalizeOrigin('http://x/api?a=1')).toBeUndefined();
    expect(normalizeOrigin('http://user:pw@x')).toBeUndefined();
    expect(normalizeOrigin('nonsense')).toBeUndefined();
  });

  it('이 컴퓨터 주소가 아닌 http만 평문 경고를 낸다', () => {
    expect(plainHttpWarning('http://127.0.0.1:3000')).toBeUndefined();
    expect(plainHttpWarning('http://localhost:3000')).toBeUndefined();
    expect(plainHttpWarning('http://[::1]:3000')).toBeUndefined();
    expect(plainHttpWarning('https://studio.example.com')).toBeUndefined();
    expect(plainHttpWarning('http://studio.example.com')).toContain('암호화하지 않은 http');
    expect(plainHttpWarning('http://10.0.0.5:3000')).toContain('토큰');
    // 이름만 localhost처럼 보이는 다른 호스트는 이 컴퓨터가 아니다
    expect(isLoopbackOrigin('http://localhost.evil.example')).toBe(false);
    expect(isLoopbackOrigin('http://127.0.0.1.evil.example')).toBe(false);
  });
});

describe('세션 쿠키 값 검사', () => {
  it('서버의 세션 쿠키 이름과 쿠키에 쓸 수 있는 글자만 받는다', () => {
    expect(isSessionCookiePair('b_studio_session=abc.DEF_-123')).toBe(true);
    expect(isSessionCookiePair('other=abc')).toBe(false);
    expect(isSessionCookiePair('b_studio_session=')).toBe(false);
    expect(isSessionCookiePair('b_studio_session=a;b')).toBe(false);
    expect(isSessionCookiePair('b_studio_session=a b')).toBe(false);
    expect(isSessionCookiePair('b_studio_session=a\r\nX-Injected: 1')).toBe(false);
    expect(isSessionCookiePair('b_studio_session=a\nb')).toBe(false);
    expect(isSessionCookiePair('b_studio_session=a\u0000b')).toBe(false);
    expect(isSessionCookiePair('b_studio_session=a"b')).toBe(false);
    expect(isSessionCookiePair(`b_studio_session=${'a'.repeat(5000)}`)).toBe(false);
    expect(isSessionCookiePair(undefined)).toBe(false);
  });

  it('이름이 다르거나 값이 이상한 Set-Cookie는 받지 않는다', () => {
    expect(parseSessionSetCookie(['other=abc; Path=/'], 0)).toBeUndefined();
    expect(parseSessionSetCookie(['b_studio_session=a\r\nX: 1; Path=/'], 0)).toBeUndefined();
    expect(parseSessionSetCookie(['b_studio_session=a b; Path=/'], 0)).toBeUndefined();
    // 여러 줄 중 세션 쿠키가 아닌 것은 건너뛴다
    expect(parseSessionSetCookie(['theme=dark', 'b_studio_session=ok.sig; Path=/'], 0)).toEqual({ cookie: 'b_studio_session=ok.sig' });
  });

  it('Max-Age로 만료 시각을 구하고 모르면 비운다', () => {
    expect(parseSessionSetCookie(['b_studio_session=v; Path=/; Max-Age=3600'], 1_000)).toEqual({ cookie: 'b_studio_session=v', expiresAt: 1_000 + 3_600_000 });
    expect(parseSessionSetCookie(['b_studio_session=v; max-age=60'], 0)).toEqual({ cookie: 'b_studio_session=v', expiresAt: 60_000 });
    // 없으면 모른다(영원히 유효로 치지 않고 서버의 401에 맡긴다)
    expect(parseSessionSetCookie(['b_studio_session=v; Path=/; HttpOnly'], 0)).toEqual({ cookie: 'b_studio_session=v' });
    // 읽지 못하는 값도 모른다
    expect(parseSessionSetCookie(['b_studio_session=v; Max-Age=abc'], 0)).toEqual({ cookie: 'b_studio_session=v' });
    // 지우라는 응답은 세션이 아니다
    expect(parseSessionSetCookie(['b_studio_session=v; Max-Age=0'], 0)).toBeUndefined();
    expect(parseSessionSetCookie(['b_studio_session=v; Max-Age=-5'], 0)).toBeUndefined();
    // 서버 상한(720시간)보다 길게 알려도 상한으로 줄인다
    expect(parseSessionSetCookie(['b_studio_session=v; Max-Age=99999999'], 0)).toEqual({ cookie: 'b_studio_session=v', expiresAt: 720 * 3600 * 1000 });
  });
});

describe('로그인은 리다이렉트를 따라가지 않는다', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  async function listen(handler: (res: ServerResponse) => void): Promise<{ origin: string; hits: string[] }> {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url} cookie=${req.headers.cookie ?? ''}`);
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        hits.push(`body=${body}`);
        handler(res);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
  }

  it('다른 출처로 302를 주면 이름·토큰을 그쪽으로 보내지 않고 오류로 알린다', async () => {
    const other = await listen((res) => res.end());
    const first = await listen((res) => {
      res.writeHead(302, { location: `${other.origin}/api/auth/login` });
      res.end();
    });
    const error = await loginRemote(first.origin, 'beomsu', 'secret-token').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteLoginError);
    expect((error as RemoteLoginError).kind).toBe('redirect');
    expect(other.hits).toEqual([]);
    expect(String((error as Error).message)).not.toContain('secret-token');
  });

  it('로그인 응답에 쓸 수 있는 세션 쿠키가 없으면 실패한다', async () => {
    const server = await listen((res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'other=abc; Path=/' });
      res.end('{}');
    });
    await expect(loginRemote(server.origin, 'a', 'b')).rejects.toMatchObject({ kind: 'no-cookie' });
  });

  it('잠그면(429) locked, 틀리면(401) rejected로 나누고 서버 글의 제어 문자는 지운다', async () => {
    const locked = await listen((res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: '잠겼습니다\u001b[31m' }));
    });
    const error = (await loginRemote(locked.origin, 'a', 'b').catch((caught: unknown) => caught)) as RemoteLoginError;
    expect(error.kind).toBe('locked');
    expect(error.message).not.toContain('\u001b');
  });
});
