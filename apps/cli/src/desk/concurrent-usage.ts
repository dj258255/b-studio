/**
 * 같은 계정으로 동시에 도는 세션이 많은데 구독 5시간 창이 문턱을 넘었다는 알림(#1579). 알림만 한다:
 * 세션 만들기·실행·게이트를 막지도 바꾸지도 않는다. 이 모듈은 값을 읽어 "알릴 계정"을 돌려줄 뿐이다.
 *
 * 틀리는 방향은 "알리지 않는 쪽"이다: 사용량을 모르거나(읽지 못함, 지원하지 않는 계정, 5시간 창 없음), 값이 오래됐거나, 창이 이미 끝났으면
 * 알리지 않는다. 사용률 증가 속도로 한도에 닿을 때를 어림하는 알림은 근거가 약해 만들지 않았다(ADR-270).
 */
import type { DeskAccountLimits, DeskItem } from './types';

/** 5시간 창이 이만큼(%) 이상 찼을 때 알린다. 카드의 한도 경고(80%)와 같은 값이다 */
export const CONCURRENT_USAGE_PCT = 80;
/** 같은 계정으로 이만큼 이상 동시에 돌 때 알린다. 하나뿐이면 그냥 한도 경고(카드)로 충분하다 */
export const CONCURRENT_USAGE_MIN_RUNNING = 2;
/** 사용량을 읽은 지 이 시간이 지났으면 값이 낡았다고 보고 알리지 않는다. 스튜디오가 Claude 사용량을 10분에 한 번만 다시 읽으므로(`usage-limits.ts`) 그보다 길어야 정상 값이 낡은 값이 되지 않는다 */
export const CONCURRENT_USAGE_MAX_AGE_MS = 15 * 60_000;

export interface ConcurrentUsage {
  /** 계정 id(세션의 accountId, 없으면 백엔드 이름: 그 CLI의 기본 계정) */
  accountId: string;
  /** 지금 이 계정으로 일하는(턴이 도는) 세션 id */
  running: string[];
  /** 5시간 창 사용률(0~100) */
  usedPercent: number;
  resetsAt?: string;
}

/** "동시에 돈다": 요청(턴)을 처리하는 중. 쉬는 세션·터미널만 열린 세션은 창을 쓰지 않으므로 세지 않는다 */
function isRunning(item: DeskItem): boolean {
  return item.kind === 'session' && !item.id.startsWith('plan:') && item.state === 'working';
}

/** 알릴 만한 5시간 창 값: 읽은 값이고, 낡지 않았고, 창이 아직 열려 있다. 아니면 undefined(모름) */
function liveFiveHour(account: DeskAccountLimits, now: number): { usedPercent: number; resetsAt?: string } | undefined {
  if (account.status === 'unsupported' || account.status === 'unknown' || account.stale || account.error) return undefined;
  const fetched = account.fetchedAt ? Date.parse(account.fetchedAt) : NaN;
  if (!Number.isFinite(fetched) || now - fetched > CONCURRENT_USAGE_MAX_AGE_MS || fetched - now > 60_000) return undefined;
  const window = account.windows.find((entry) => entry.kind === 'five_hour');
  if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0) return undefined;
  if (window.resetsAt !== undefined) {
    const resets = Date.parse(window.resetsAt);
    if (!Number.isFinite(resets) || resets <= now) return undefined;
  }
  return { usedPercent: window.usedPercent, ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}) };
}

/** 알릴 계정들(계정 id → 내용). 문턱·동시 수·낡음을 모두 통과한 계정만 든다 */
export function concurrentUsage(items: readonly DeskItem[], accounts: readonly DeskAccountLimits[], now: number): Map<string, ConcurrentUsage> {
  const byAccount = new Map<string, string[]>();
  for (const item of items) {
    if (!isRunning(item)) continue;
    const id = item.accountId ?? item.backend;
    if (!id) continue;
    byAccount.set(id, [...(byAccount.get(id) ?? []), item.id]);
  }
  const result = new Map<string, ConcurrentUsage>();
  for (const account of accounts) {
    const running = byAccount.get(account.id);
    if (!running || running.length < CONCURRENT_USAGE_MIN_RUNNING) continue;
    const window = liveFiveHour(account, now);
    if (!window || window.usedPercent < CONCURRENT_USAGE_PCT) continue;
    result.set(account.id, { accountId: account.id, running, usedPercent: window.usedPercent, ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}) });
  }
  return result;
}

/** 이 세션의 계정에 알릴 것이 있으면 그것. 화면 문구가 아니라 값이다 */
export function concurrentUsageOf(item: DeskItem, notices: ReadonlyMap<string, ConcurrentUsage>): ConcurrentUsage | undefined {
  const id = item.accountId ?? item.backend;
  return id ? notices.get(id) : undefined;
}

/** 한 줄 글(status·events). 화면 문구라 내부 문서 번호를 쓰지 않는다 */
export function concurrentUsageText(notice: { running: number; usedPercent: number }): string {
  return `같은 계정에서 ${notice.running}개 세션이 동시에 도는 중이고 5시간 사용량이 ${Math.round(Math.min(100, notice.usedPercent))}%입니다. 막지는 않으니 한도에 닿기 전에 세션 수를 줄일지 정하세요`;
}
