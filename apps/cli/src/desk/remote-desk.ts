/**
 * desk가 인증을 켠 원격 서버에 붙는 흐름: 저장된 세션 쿠키가 있으면 쓰고, 없거나 서버가 401로 거절하면 이름과 접근 토큰으로 로그인한다.
 * 이름·토큰은 JANGSEUNG_USER·JANGSEUNG_TOKEN 환경 변수가 있으면 그것을, 없으면 터미널에서 묻는다(토큰은 화면에 찍지 않는다).
 * 토큰을 명령 인자로 받는 길은 없다(프로세스 목록에 남는다). 저장하는 것은 세션 쿠키뿐이다
 */
import { StudioClient, StudioRequestError } from './client';
import { askLine } from './prompt';
import { loginRemote, normalizeOrigin, plainHttpWarning, plainText, RemoteLoginError } from './remote';
import { loadStoredSession, removeStoredSession, saveStoredSession, type StoreOptions } from './remote-store';
import type { DeskOverview } from './types';
import { readEnv } from '@jangseung/spec/env';

export interface RemoteDeps {
  env: Record<string, string | undefined>;
  /** 쿠키를 저장하는 설정 폴더(deskConfigDir) */
  configDir: string;
  /** 사람에게 알리는 글(stderr). 쿠키 값과 토큰은 싣지 않는다 */
  say: (line: string) => void;
  /** 한 줄을 묻는다. 취소하면 undefined */
  ask?: (question: string, secret: boolean) => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  platform?: NodeJS.Platform;
}

export type RemoteResult = { client: StudioClient; first: DeskOverview } | { error: string; code: number };

const MAX_ATTEMPTS = 3;

function storeOptions(deps: RemoteDeps): StoreOptions {
  return { now: (deps.now ?? Date.now)(), ...(deps.platform ? { platform: deps.platform } : {}) };
}

function reach(origin: string, error: unknown): string {
  return `스튜디오(${origin})에 닿지 못했습니다: ${plainText(error instanceof Error ? error.message : String(error))}`;
}

/** 서버(url)에 붙어 첫 목록까지 받는다. 오류면 종료 코드와 함께 까닭을 돌려준다(쿠키 값·토큰은 싣지 않는다) */
export async function connectRemote(url: string, deps: RemoteDeps): Promise<RemoteResult> {
  const origin = normalizeOrigin(url);
  if (!origin) return { error: `--url(JANGSEUNG_URL)은 http://주소:포트 꼴이어야 합니다 (지금 값: ${plainText(url)})`, code: 2 };
  const warning = plainHttpWarning(origin);
  if (warning) deps.say(warning);

  const make = (cookie: string): StudioClient =>
    new StudioClient({
      origin,
      token: '',
      cookie,
      // 서버가 이 쿠키를 거절하면 저장된 것도 지운다(그 사이 다른 곳에서 새로 로그인했으면 그것은 둔다)
      onUnauthorized: () => void removeStoredSession(deps.configDir, origin, { ...storeOptions(deps), onlyIfCookie: cookie }),
    });

  const stored = loadStoredSession(deps.configDir, origin, storeOptions(deps));
  for (const line of stored.warnings) deps.say(line);
  if (stored.session) {
    const client = make(stored.session.cookie);
    try {
      return { client, first: await client.agents() };
    } catch (error) {
      if (!(error instanceof StudioRequestError && error.status === 401)) return { error: reach(origin, error), code: 1 };
      deps.say('저장된 로그인이 끝나 다시 로그인합니다');
    }
  }
  return login(origin, deps, make);
}

async function login(origin: string, deps: RemoteDeps, make: (cookie: string) => StudioClient): Promise<RemoteResult> {
  const ask = deps.ask ?? ((question: string, secret: boolean) => askLine(question, { secret }));
  let userFromEnv = readEnv(deps.env, 'JANGSEUNG_USER')?.trim() || undefined;
  let tokenFromEnv = readEnv(deps.env, 'JANGSEUNG_TOKEN') || undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const prompted = userFromEnv === undefined || tokenFromEnv === undefined;
    const user = userFromEnv ?? (await ask('이름: ', false))?.trim();
    const token = user ? (tokenFromEnv ?? (await ask('접근 토큰(`jangseung auth token <이름>`이 내준 것): ', true))) : undefined;
    if (!user || !token) return { error: '로그인을 취소했습니다', code: 1 };
    try {
      const session = await loginRemote(origin, user, token, deps.fetchImpl, deps.now);
      const saved = saveStoredSession(deps.configDir, origin, session, storeOptions(deps));
      for (const line of saved.warnings) deps.say(line);
      if (!saved.saved) deps.say('이번 로그인은 저장하지 않아 다음에 다시 로그인해야 합니다');
      const client = make(session.cookie);
      try {
        return { client, first: await client.agents() };
      } catch (error) {
        return { error: reach(origin, error), code: 1 };
      }
    } catch (error) {
      if (!(error instanceof RemoteLoginError)) return { error: reach(origin, error), code: 1 };
      // 이름·토큰이 틀렸고 사람이 직접 넣은 것이면 다시 묻는다. 환경 변수로 받은 것만이면 같은 값을 다시 보내지 않는다
      if (error.kind === 'rejected' && prompted && attempt < MAX_ATTEMPTS) {
        deps.say(error.message);
        userFromEnv = undefined;
        tokenFromEnv = undefined;
        continue;
      }
      return { error: error.message, code: 1 };
    }
  }
  return { error: '로그인하지 못했습니다', code: 1 };
}

/** `jangseung desk logout --url <주소>`: 서버의 로그아웃을 부르고 저장된 로그인을 지운다. 서버가 거절해도 로컬 항목은 지운다 */
export async function logoutRemote(url: string, deps: RemoteDeps): Promise<number> {
  const origin = normalizeOrigin(url);
  if (!origin) {
    deps.say(`--url(JANGSEUNG_URL)은 http://주소:포트 꼴이어야 합니다 (지금 값: ${plainText(url)})`);
    return 2;
  }
  const stored = loadStoredSession(deps.configDir, origin, { ...storeOptions(deps) });
  for (const line of stored.warnings) deps.say(line);
  if (!stored.session) {
    // 쓸 수 없어 버린 파일이 있으면 지운다
    removeStoredSession(deps.configDir, origin, storeOptions(deps));
    deps.say(`${origin}에 저장된 로그인이 없습니다`);
    return 0;
  }
  let serverDone = false;
  let reason = '';
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${origin}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: stored.session.cookie },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    serverDone = response.ok;
    if (!response.ok) reason = response.status >= 300 && response.status < 400 ? `다른 주소로 보내려 해서(${response.status}) 따르지 않았습니다` : `서버가 ${response.status}로 답했습니다`;
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    reason = plainText(error instanceof Error ? error.message : String(error));
  }
  const removed = removeStoredSession(deps.configDir, origin, storeOptions(deps));
  for (const line of removed.warnings) deps.say(line);
  if (!removed.removed) {
    deps.say('저장된 로그인을 지우지 못했습니다');
    return 1;
  }
  if (!serverDone) {
    deps.say(`저장된 로그인은 지웠지만 서버의 세션은 끝내지 못했습니다(${reason}). 서버에서 만료되기 전까지 그 쿠키는 유효할 수 있습니다`);
    return 1;
  }
  deps.say(`${origin}에서 로그아웃했습니다`);
  return 0;
}
