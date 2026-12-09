import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { validateModelProfiles, type ModelProfile } from '@jangseung/agent';

/**
 * 컨테이너 방식 자체 CLI의 모델 설정(`agent-proxy.json`). 컨테이너에는 모델 키가 없다 — 이 파일에 든 것은 모델 설정, 서버 프록시 주소, 이 세션에서만 통하는 토큰뿐이다.
 * 서버가 세션별 관문 폴더(컨테이너에 읽기 전용으로 붙는다)에 쓴다. 호스트의 모델 파일(`agent-model.json`, model-file.ts)과 달리 소유자·권한을 보지 않는다:
 * 읽기 전용 마운트라 에이전트가 바꿀 수 없고, 마운트의 소유자는 컨테이너 안의 사용자와 달라도 정상이며, 든 값(세션 토큰)은 그 세션의 프록시에서만 통한다.
 * 그래도 링크·일반 파일이 아닌 것·큰 파일·모르는 꼴은 거절한다(fail closed)
 */
export const PROXY_FILE_NAME = 'agent-proxy.json';
const MAX_BYTES = 64 * 1024;
const TOKEN = /^[A-Za-z0-9_-]{16,256}$/;

export class ProxyFileError extends Error {}

export interface LoadedProxy {
  /** baseUrl·apiKeyEnv가 없는 anthropic 설정 */
  profile: ModelProfile;
  /** 프록시 기준 주소. SDK가 `/v1/messages`를 붙인다 */
  url: string;
  /** 세션 토큰. SDK의 API 키 자리로 보낸다(`x-api-key`) */
  token: string;
}

export function proxyFilePath(dir: string): string {
  return path.join(dir, PROXY_FILE_NAME);
}

export function loadProxyFile(file: string): LoadedProxy {
  // 한 번 연 핸들로 확인하고 읽는다(경로로 확인한 뒤 다시 읽으면 그 사이에 바꿔친 파일을 읽을 수 있다). 마지막 조각이 링크면 열지 않는다
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new ProxyFileError(`프록시 설정 파일이 일반 파일이 아닙니다(링크는 허용하지 않습니다): ${file}`);
    throw new ProxyFileError(`프록시 설정 파일이 없거나 읽을 수 없습니다: ${file}`);
  }
  let raw: unknown;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new ProxyFileError(`프록시 설정 파일이 일반 파일이 아닙니다: ${file}`);
    if (stat.size > MAX_BYTES) throw new ProxyFileError(`프록시 설정 파일이 너무 큽니다: ${file}`);
    try {
      raw = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      throw new ProxyFileError(`프록시 설정 파일이 올바른 JSON이 아닙니다: ${file}`);
    }
  } finally {
    closeSync(fd);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ProxyFileError('프록시 설정 파일은 {"profile": …, "proxy": …} 꼴의 객체여야 합니다');
  const { profile: rawProfile, proxy: rawProxy } = raw as { profile?: unknown; proxy?: unknown };
  if (typeof rawProfile !== 'object' || rawProfile === null || Array.isArray(rawProfile)) throw new ProxyFileError('프록시 설정 파일의 profile이 객체가 아닙니다');
  // 직접 연결 주소·키 환경 변수가 든 설정은 프록시 설정이 아니다. 거절한다(서버가 그런 값을 쓰지 않는다)
  if ('baseUrl' in rawProfile || 'apiKeyEnv' in rawProfile) throw new ProxyFileError('프록시 설정 파일의 모델 설정에 baseUrl·apiKeyEnv가 있습니다');
  if ((rawProfile as { provider?: unknown }).provider !== 'anthropic') throw new ProxyFileError('프록시는 anthropic 모델만 받습니다');
  if (typeof rawProxy !== 'object' || rawProxy === null || Array.isArray(rawProxy)) throw new ProxyFileError('프록시 설정 파일의 proxy가 객체가 아닙니다');
  const { url: rawUrl, token } = rawProxy as { url?: unknown; token?: unknown };
  if (typeof token !== 'string' || !TOKEN.test(token)) throw new ProxyFileError('프록시 설정 파일의 token이 올바르지 않습니다');
  let url: URL;
  try {
    url = new URL(String(rawUrl));
  } catch {
    throw new ProxyFileError('프록시 설정 파일의 url이 올바른 주소가 아닙니다');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new ProxyFileError('프록시 설정 파일의 url은 계정·질의·조각이 없는 http(s) 주소여야 합니다');
  }
  let profile: ModelProfile;
  try {
    const [validated] = validateModelProfiles([rawProfile]);
    if (!validated) throw new Error('모델 설정이 비어 있습니다');
    profile = validated;
  } catch (error) {
    throw new ProxyFileError(`프록시 설정 파일의 모델 설정이 올바르지 않습니다: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { profile, url: `${url.origin}${url.pathname.replace(/\/+$/, '')}`, token };
}
