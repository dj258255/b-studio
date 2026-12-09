import type { AgentUsage } from '@jangseung/agent';

const TOKEN_FORMAT = new Intl.NumberFormat('ko-KR', { notation: 'compact', maximumFractionDigits: 1 });

export function addTokens(base: AgentUsage | undefined, usage: AgentUsage): AgentUsage {
  return {
    inputTokens: (base?.inputTokens ?? 0) + usage.inputTokens,
    outputTokens: (base?.outputTokens ?? 0) + usage.outputTokens,
    cacheReadTokens: (base?.cacheReadTokens ?? 0) + usage.cacheReadTokens,
    cacheWriteTokens: (base?.cacheWriteTokens ?? 0) + usage.cacheWriteTokens,
  };
}

/** 스크립트 모델(데모 모드)은 토큰을 쓰지 않는다 */
export function hasTokens(usage: AgentUsage | undefined): usage is AgentUsage {
  return Boolean(usage && usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens > 0);
}

/** 화면에 보이는 네 값의 합. 세션 토큰 한도는 이 값으로 잰다 */
export function totalTokens(usage: AgentUsage | undefined): number {
  return usage ? usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : 0;
}

/** JANGSEUNG_SESSION_TOKEN_LIMIT 값. 비우면 한도가 없고, 오타가 조용히 "한도 없음"이 되지 않도록 양의 정수가 아니면 던진다 */
export function parseTokenLimit(value: string | undefined): number | undefined {
  return parsePositiveInteger(value, 'JANGSEUNG_SESSION_TOKEN_LIMIT');
}

/** JANGSEUNG_USER_TOKEN_LIMIT 값. 세션이 아니라 사람 한 명이 한 기간에 쓸 수 있는 양이다 */
export function parseUserTokenLimit(value: string | undefined): number | undefined {
  return parsePositiveInteger(value, 'JANGSEUNG_USER_TOKEN_LIMIT');
}

function parsePositiveInteger(value: string | undefined, name: string): number | undefined {
  const text = value?.trim().replaceAll('_', '');
  if (!text) return undefined;
  if (!/^\d+$/.test(text) || Number(text) <= 0) throw new Error(`${name}는 양의 정수여야 합니다 (지금 값: ${value})`);
  return Number(text);
}

/** 사람별 한도를 다시 세는 주기 */
export type UsageWindow = 'day' | 'month';

/** JANGSEUNG_USER_TOKEN_WINDOW 값. 비우면 하루 단위로 다시 센다 */
export function parseUsageWindow(value: string | undefined): UsageWindow {
  const text = value?.trim().toLowerCase();
  if (!text) return 'day';
  if (text !== 'day' && text !== 'month') throw new Error(`JANGSEUNG_USER_TOKEN_WINDOW는 day 또는 month여야 합니다 (지금 값: ${value})`);
  return text;
}

/**
 * 사용량을 모아 두는 기간의 이름. 서버가 있는 곳의 날짜로 끊어, 운영자가 화면에서 보는 날짜와 같게 한다.
 * day는 2026-09-12, month는 2026-09
 */
export function periodKey(window: UsageWindow, at: Date = new Date()): string {
  const year = at.getFullYear();
  const month = String(at.getMonth() + 1).padStart(2, '0');
  return window === 'month' ? `${year}-${month}` : `${year}-${month}-${String(at.getDate()).padStart(2, '0')}`;
}

/** 사람별 한도를 알릴 때 쓰는 기간 이름 */
export function describeWindow(window: UsageWindow): string {
  return window === 'month' ? '이번 달' : '오늘';
}

export function formatTokenCount(count: number): string {
  return TOKEN_FORMAT.format(count);
}

/** 샌드박스 패키지는 서버 전용 모듈을 불러오므로 화면용 표기를 따로 둔다 */
export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return '-';
  if (bytes >= 1_024 ** 3) return `${(bytes / 1_024 ** 3).toFixed(2)}GiB`;
  if (bytes >= 1_024 ** 2) return `${Math.round(bytes / 1_024 ** 2)}MiB`;
  return `${Math.round(bytes / 1_024)}KiB`;
}
