/**
 * 원격 서버에서 받은 세션 쿠키를 desk 설정 폴더 아래에 서버(origin)별로 둔다. 접근 토큰은 저장하지 않는다.
 *
 * 닫는 쪽으로 쓴다: 폴더는 0700, 파일은 0600으로 만들 때부터 그 권한으로 만들고(만든 뒤 chmod하지 않는다), 임시 파일에 쓴 뒤 rename한다.
 * 읽을 때 폴더나 파일이 링크이거나, 일반 파일이 아니거나, 내 것이 아니거나, 권한이 넓거나, 너무 크거나, 내용이 깨졌으면 쓰지 않고
 * (저장된 쿠키가 없는 것으로 치고) 까닭을 알린다. 알리는 글에는 쿠키 값을 싣지 않는다.
 *
 * Windows에는 POSIX 권한 비트가 없어 권한 검사(0700·0600·소유자)를 건너뛴다. 링크·일반 파일·크기·내용 검사는 그대로 하고,
 * 파일 보호는 사용자 프로필 폴더의 접근 권한에 맡긴다.
 */
import { pickDataPathIn } from '@jangseung/spec/data-dirs';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { isSessionCookiePair, normalizeOrigin } from './remote';

const FOLDER = 'remote';
const FILE = 'sessions.json';
const MAX_BYTES = 64 * 1024;
const MAX_ORIGINS = 32;

export interface StoredSession {
  /** `이름=값` */
  cookie: string;
  /** 만료 시각(ms). 없으면 모른다 */
  expiresAt?: number;
}

export interface StoreOptions {
  now?: number;
  platform?: NodeJS.Platform;
}

type Entries = Record<string, StoredSession>;

function isPosix(options: StoreOptions): boolean {
  return (options.platform ?? process.platform) !== 'win32';
}

function folderPath(dir: string): string {
  return pickDataPathIn(dir, FOLDER);
}

function ownedByOthers(uid: number): boolean {
  return typeof process.getuid === 'function' && uid !== process.getuid();
}

/** 폴더를 쓸 수 있는가. 못 쓰면 까닭을 돌려준다. 없으면 undefined(없음 자체는 오류가 아니다) */
function checkFolder(folder: string, options: StoreOptions): { ok: true } | { ok: false; missing: boolean; reason: string } {
  let stat;
  try {
    stat = lstatSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, missing: true, reason: '' };
    return { ok: false, missing: false, reason: '로그인 저장 폴더를 읽지 못했습니다' };
  }
  if (stat.isSymbolicLink()) return { ok: false, missing: false, reason: '로그인 저장 폴더가 링크라서 쓰지 않습니다' };
  if (!stat.isDirectory()) return { ok: false, missing: false, reason: '로그인 저장 자리가 폴더가 아니라서 쓰지 않습니다' };
  if (isPosix(options) && (ownedByOthers(stat.uid) || (stat.mode & 0o077) !== 0)) return { ok: false, missing: false, reason: '로그인 저장 폴더의 권한이 0700보다 넓거나 내 것이 아니라서 쓰지 않습니다' };
  return { ok: true };
}

function validEntries(raw: unknown, now: number): { entries: Entries; dropped: number } {
  const entries: Entries = {};
  let dropped = 0;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { entries, dropped: 1 };
  for (const [origin, value] of Object.entries(raw as Record<string, unknown>)) {
    const item = value as { cookie?: unknown; expiresAt?: unknown } | null;
    const okOrigin = normalizeOrigin(origin) === origin;
    const okExpiry = item?.expiresAt === undefined || (typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) && item.expiresAt >= 0);
    if (!okOrigin || !item || typeof item !== 'object' || !isSessionCookiePair(item.cookie) || !okExpiry) {
      dropped += 1;
      continue;
    }
    // 지난 항목은 읽을 때 버린다(다음에 저장할 때 파일에서도 사라진다)
    if (typeof item.expiresAt === 'number' && item.expiresAt <= now) continue;
    if (Object.keys(entries).length >= MAX_ORIGINS) {
      dropped += 1;
      continue;
    }
    entries[origin] = { cookie: item.cookie, ...(typeof item.expiresAt === 'number' ? { expiresAt: item.expiresAt } : {}) };
  }
  return { entries, dropped };
}

/** 파일 전체를 읽는다. 쓸 수 없으면 비어 있는 것으로 치고 까닭을 warnings에 담는다 */
function readEntries(dir: string, options: StoreOptions): { entries: Entries; warnings: string[]; folderOk: boolean } {
  const now = options.now ?? Date.now();
  const folder = folderPath(dir);
  const checked = checkFolder(folder, options);
  if (!checked.ok) return { entries: {}, warnings: checked.missing ? [] : [checked.reason], folderOk: checked.missing };
  const file = join(folder, FILE);
  let fd: number;
  try {
    // O_NOFOLLOW: 파일이 링크면 열지 않는다(확인과 읽기 사이에 바꿔치는 틈을 두지 않으려고 열린 파일에서 직접 검사한다)
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { entries: {}, warnings: [], folderOk: true };
    if (code === 'ELOOP' || code === 'EMLINK') return { entries: {}, warnings: ['저장된 로그인 파일이 링크라서 쓰지 않습니다'], folderOk: true };
    return { entries: {}, warnings: ['저장된 로그인 파일을 열지 못했습니다'], folderOk: true };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { entries: {}, warnings: ['저장된 로그인 파일이 일반 파일이 아니라서 쓰지 않습니다'], folderOk: true };
    if (isPosix(options) && (ownedByOthers(stat.uid) || (stat.mode & 0o077) !== 0)) return { entries: {}, warnings: ['저장된 로그인 파일의 권한이 0600보다 넓거나 내 것이 아니라서 쓰지 않습니다'], folderOk: true };
    // 상한은 읽기 전에 본다
    if (stat.size > MAX_BYTES) return { entries: {}, warnings: ['저장된 로그인 파일이 너무 커서 쓰지 않습니다'], folderOk: true };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      return { entries: {}, warnings: ['저장된 로그인 파일이 깨져 있어 쓰지 않습니다'], folderOk: true };
    }
    const data = parsed as { version?: unknown; origins?: unknown } | null;
    if (!data || typeof data !== 'object' || data.version !== 1) return { entries: {}, warnings: ['저장된 로그인 파일의 형식을 몰라 쓰지 않습니다'], folderOk: true };
    const { entries, dropped } = validEntries(data.origins, now);
    return { entries, warnings: dropped > 0 ? ['저장된 로그인 중 깨진 항목은 버렸습니다'] : [], folderOk: true };
  } finally {
    closeSync(fd);
  }
}

/** 임시 파일(0600, 새로 만들기만, 링크 따라가지 않음)에 쓰고 rename한다 */
function writeEntries(dir: string, entries: Entries, options: StoreOptions): string[] {
  const folder = folderPath(dir);
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  } catch {
    return ['로그인을 저장할 폴더를 만들지 못했습니다'];
  }
  const checked = checkFolder(folder, options);
  if (!checked.ok) return [checked.reason || '로그인 저장 폴더를 쓸 수 없습니다'];
  const file = join(folder, FILE);
  if (Object.keys(entries).length === 0) {
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return ['저장된 로그인 파일을 지우지 못했습니다'];
    }
    return [];
  }
  const temp = join(folder, `.sessions-${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    writeSync(fd, `${JSON.stringify({ version: 1, origins: entries })}\n`);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, file);
    return [];
  } catch {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // 임시 파일이 없으면 그만이다
    }
    return ['로그인을 파일에 저장하지 못했습니다'];
  }
}

/** 서버(origin)의 저장된 세션. 없거나 만료됐거나 쓸 수 없으면 session이 없다 */
export function loadStoredSession(dir: string, origin: string, options: StoreOptions = {}): { session?: StoredSession; warnings: string[] } {
  const { entries, warnings } = readEntries(dir, options);
  const session = Object.hasOwn(entries, origin) ? entries[origin] : undefined;
  return { ...(session ? { session } : {}), warnings };
}

/** 세션 쿠키를 저장한다(다른 서버의 항목은 그대로). 저장하지 못해도 던지지 않고 까닭을 돌려준다 */
export function saveStoredSession(dir: string, origin: string, session: StoredSession, options: StoreOptions = {}): { saved: boolean; warnings: string[] } {
  if (normalizeOrigin(origin) !== origin || !isSessionCookiePair(session.cookie)) return { saved: false, warnings: ['저장할 수 없는 로그인 값이라 저장하지 않았습니다'] };
  const { entries, warnings } = readEntries(dir, options);
  // 깨지거나 넓은 권한이던 옛 파일은 새 파일로 바꾼다(rename은 링크 자체를 바꾸고 너머를 건드리지 않는다)
  const next: Entries = { ...entries, [origin]: { cookie: session.cookie, ...(session.expiresAt === undefined ? {} : { expiresAt: session.expiresAt }) } };
  const problems = writeEntries(dir, next, options);
  return { saved: problems.length === 0, warnings: [...warnings, ...problems] };
}

/** 서버(origin)의 저장된 로그인을 지운다. cookie를 주면 그 쿠키일 때만 지운다(그 사이에 다른 곳에서 새로 로그인했으면 두다) */
export function removeStoredSession(dir: string, origin: string, options: StoreOptions & { onlyIfCookie?: string } = {}): { removed: boolean; warnings: string[] } {
  const { entries, warnings, folderOk } = readEntries(dir, options);
  if (!Object.hasOwn(entries, origin)) {
    // 쓸 수 없어 버린 파일(깨짐·넓은 권한·링크)이 남아 있으면 로그아웃 때 그 파일 자체를 지운다(링크면 링크만 지운다)
    if (options.onlyIfCookie === undefined && folderOk && warnings.length > 0 && Object.keys(entries).length === 0) return { removed: false, warnings: [...warnings, ...writeEntries(dir, {}, options)] };
    return { removed: false, warnings };
  }
  if (options.onlyIfCookie !== undefined && entries[origin]!.cookie !== options.onlyIfCookie) return { removed: false, warnings };
  const { [origin]: _gone, ...rest } = entries;
  const problems = writeEntries(dir, rest, options);
  return { removed: problems.length === 0, warnings: [...warnings, ...problems] };
}
