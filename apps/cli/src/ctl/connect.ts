/**
 * 스튜디오에 붙는다. 개인 PC는 desk와 같은 로컬 토큰 파일(findStudio)을 쓰고, 인증을 켠 서버(token 방식)는
 * 이름과 접근 토큰(`jangseung auth token`이 내준 것)으로 로그인해 세션 쿠키를 받아 쓴다. 판정은 모두 스튜디오가 한다
 */
import { findStudio, StudioClient } from '../desk/client';
import { loginRemote, normalizeOrigin, plainHttpWarning, RemoteLoginError } from '../desk/remote';
import { EXIT } from './phase';
import { readEnv } from '@jangseung/spec/env';

export class CtlError extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

export interface ConnectOptions {
  port?: number;
  /** 인증을 켠 서버의 주소(http://host:port). 주면 로컬 토큰 대신 로그인한다 */
  url?: string;
  user?: string;
  token?: string;
}

export async function connectStudio(env: Record<string, string | undefined>, options: ConnectOptions, fetchImpl: typeof fetch = fetch): Promise<StudioClient> {
  const url = options.url ?? readEnv(env, 'JANGSEUNG_URL');
  if (url) {
    const origin = normalizeOrigin(url);
    if (!origin) throw new CtlError(`--url(JANGSEUNG_URL)은 http://주소:포트 꼴이어야 합니다 (지금 값: ${url})`, EXIT.usage);
    const user = options.user ?? readEnv(env, 'JANGSEUNG_USER');
    const token = options.token ?? readEnv(env, 'JANGSEUNG_TOKEN');
    if (!user || !token) throw new CtlError('인증을 켠 서버에는 이름과 접근 토큰이 필요합니다: JANGSEUNG_USER·JANGSEUNG_TOKEN 환경 변수(또는 --user·--token). 토큰은 `jangseung auth token <이름>`이 내줍니다', EXIT.usage);
    // 로그인·쿠키 검사·리다이렉트 거절은 desk와 같은 코드다(desk/remote.ts)
    const warning = plainHttpWarning(origin);
    if (warning) console.error(warning);
    try {
      const session = await loginRemote(origin, user, token, fetchImpl);
      return new StudioClient({ origin, token: '', cookie: session.cookie });
    } catch (error) {
      if (error instanceof RemoteLoginError) throw new CtlError(error.message, EXIT.unreachable);
      throw error;
    }
  }
  const found = await findStudio(env, { ...(options.port === undefined ? {} : { port: options.port }) });
  if ('error' in found) throw new CtlError(found.error, EXIT.unreachable);
  return new StudioClient(found);
}
