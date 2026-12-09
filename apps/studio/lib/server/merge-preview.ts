import { decodeNative, native } from '@jangseung/sandbox';
import type { MergePreviewEntry } from '../studio-events';

/**
 * 같은 프로젝트의 살아 있는 세션끼리 최신 체크포인트의 병합을 미리 재생해 충돌이면 알린다(ADR-267).
 *
 * 알림만 한다. 게이트 판정·체크포인트 생성·완료의 뜻은 이 결과로 바뀌지 않고, 이 모듈을 부르는 쪽도 결과를 기다리지 않는다.
 * 재생 자체(git 실행·판정)는 Rust(`jangseung-io/merge_preview.rs`)가 하고 여기는 대상을 고르고 결과를 세션에 싣는 일만 한다.
 * 확인하지 못한 것(git 실패·시간 초과·상한 초과·세션 저장소를 읽지 못함)은 `unknown`이다. "충돌 없음"으로 세지 않는다.
 */

/** 한 번에 재생하는 상대 세션 수의 상한. 넘은 만큼은 재생하지 않고 `unknown`으로 남긴다 */
export const MERGE_PREVIEW_PEER_LIMIT = 8;
/** 재생 하나의 시간 상한(ms). Rust가 git 호출 전체에 건다 */
export const MERGE_PREVIEW_TIMEOUT_MS = 15_000;
/** 결과를 기억하는 쌍의 수(오래된 것부터 버린다) */
const BOOK_LIMIT = 1_000;

export type ReplayResult = { kind: 'clean' } | { kind: 'conflict'; files: string[]; total: number } | { kind: 'unknown'; reason: string };

/** 재생에 필요한 세션 쪽의 것. 세션 객체를 몰라도 시험할 수 있게 sessions.ts가 이 모양으로 바꿔 넘긴다 */
export interface PreviewParty {
  id: string;
  projectId: string;
  /** 세션을 만든 사람(인증을 켠 서버). 없으면 인증을 끈 모드다. 같을 때(둘 다 없음 포함)만 짝을 짓는다: 다른 사용자의 세션에 알림·표시를 쓰지 않는다 */
  owner?: string;
  /** 사람이 붙인 이름. 없으면 id를 보인다 */
  label?: string;
  /** 지금 최신 체크포인트. 없으면 비교하지 않는다 */
  head: () => { sha: string; at: string } | undefined;
  /** 체크포인트 저장소의 git 디렉터리(절대 경로) */
  gitDir: string;
  /** 멈추지도 지워지지도 않았다 */
  alive: () => boolean;
  entries: () => readonly MergePreviewEntry[];
  setEntries: (entries: MergePreviewEntry[]) => void;
  notice: (text: string) => void;
}

export type Replay = (a: { gitDir: string; head: string }, b: { gitDir: string; head: string }) => Promise<ReplayResult>;

/** Rust 재생을 부른다. 던지지 않는다: 부르지 못했거나 모르는 모양이면 `unknown`이다 */
export const replayNative: Replay = async (a, b) => {
  try {
    const raw = decodeNative<unknown>(await native.mergePreviewReplay(a.gitDir, a.head, b.gitDir, b.head, MERGE_PREVIEW_TIMEOUT_MS));
    return readReplay(raw);
  } catch (error) {
    return { kind: 'unknown', reason: `재생을 부르지 못했습니다: ${error instanceof Error ? error.message : String(error)}` };
  }
};

/** 모르는 모양은 `unknown`이다(충돌 없음으로 읽지 않는다) */
export function readReplay(raw: unknown): ReplayResult {
  const value = raw as { kind?: unknown; files?: unknown; total?: unknown; reason?: unknown } | null;
  if (value?.kind === 'clean') return { kind: 'clean' };
  if (value?.kind === 'conflict' && Array.isArray(value.files) && typeof value.total === 'number') {
    return { kind: 'conflict', files: value.files.filter((file): file is string => typeof file === 'string'), total: value.total };
  }
  if (value?.kind === 'unknown' && typeof value.reason === 'string') return { kind: 'unknown', reason: value.reason };
  return { kind: 'unknown', reason: '재생 결과를 읽지 못했습니다' };
}

/**
 * 재생한 쌍과 이미 알린 쌍의 기억. 쌍은 두 체크포인트 sha(순서 없음)다: 같은 쌍은 다시 재생하지도 다시 알리지도 않고, 어느 쪽이든
 * 새 체크포인트가 생기면 새 쌍이라 다시 본다. 확인하지 못한 결과(`unknown`)는 기억하지 않아 다음에 다시 재생한다
 */
export class MergePreviewBook {
  readonly #results = new Map<string, ReplayResult>();
  readonly #told = new Set<string>();

  static pairKey(a: string, b: string): string {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
  }

  result(key: string): ReplayResult | undefined {
    return this.#results.get(key);
  }

  remember(key: string, result: ReplayResult): void {
    if (result.kind === 'unknown') return;
    this.#results.delete(key);
    this.#results.set(key, result);
    while (this.#results.size > BOOK_LIMIT) this.#results.delete(this.#results.keys().next().value as string);
  }

  /** 처음 알리는 것이면 true. 알렸다고 적는다 */
  tell(key: string): boolean {
    if (this.#told.has(key)) return false;
    this.#told.add(key);
    while (this.#told.size > BOOK_LIMIT * 4) this.#told.delete(this.#told.values().next().value as string);
    return true;
  }
}

/**
 * 알림·스냅샷에 싣는 글(파일 이름은 에이전트가 쓴 저장소에서, 세션 이름은 사람이 붙인 값에서 온다)의 제어·형식 문자를 `?`로 바꾸고 길이를 줄인다.
 * 규칙은 desk의 `cleanText`와 같다: C0·DEL·C1, 너비 없는 글자·방향 표시(U+200B–200F), 줄·문단 구분과 bidi 제어(U+2028–202E), 단어 결합·보이지 않는 연산자·bidi 격리(U+2060–2069), BOM
 */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
export const PLAIN_TEXT_MAX = 200;

export function plainText(text: string): string {
  const clean = text.replace(UNSAFE_TEXT, '?');
  return clean.length > PLAIN_TEXT_MAX ? `${clean.slice(0, PLAIN_TEXT_MAX)}…` : clean;
}

function describe(party: PreviewParty): string {
  return plainText(party.label?.trim() || party.id);
}

/** 서버 전체에서 동시에 도는 재생 수의 상한. 세션마다만 직렬화하면 세션 수만큼 git이 동시에 돈다 */
export const MERGE_PREVIEW_CONCURRENCY = 2;

export interface Limiter {
  run: <T>(job: () => Promise<T>) => Promise<T>;
}

/** 동시에 `max`개까지만 돌리는 줄. 기다리는 일은 먼저 온 순서로 시작한다. `job`이 던져도 자리를 돌려준다 */
export function createLimiter(max: number): Limiter {
  let running = 0;
  const waiting: Array<() => void> = [];
  const next = (): void => {
    if (running < max) waiting.shift()?.();
  };
  return {
    run: async (job) => {
      if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
      running += 1;
      try {
        return await job();
      } finally {
        running -= 1;
        next();
      }
    },
  };
}

/**
 * 서로 대체하는 세션인가(같은 Fleet의 후보들). Fleet은 같은 요청을 여러 에이전트에게 주고 사람이 하나만 고르므로 후보끼리는 합칠 대상이 아니다.
 * 세션은 자기 Fleet을 모르고 `fleets.ts`가 `sessions.ts`를 읽으므로(순환), `fleets.ts`가 이 자리에 조회 함수를 등록한다. 등록이 없으면 모두 합칠 대상이다.
 * 조회가 던지면 짝을 짓지 않는다(알림이 없는 쪽으로 닫는다)
 */
let alternativeLookup: ((a: string, b: string) => boolean) | undefined;

export function setAlternativeLookup(lookup: ((a: string, b: string) => boolean) | undefined): void {
  alternativeLookup = lookup;
}

function areAlternatives(a: string, b: string): boolean {
  if (!alternativeLookup) return false;
  try {
    return alternativeLookup(a, b);
  } catch (error) {
    console.error('[b-studio] 병합 미리 재생의 대체 관계 조회가 실패해 짝을 짓지 않았습니다', error instanceof Error ? error.message : String(error));
    return true;
  }
}

const replayLimiter = createLimiter(MERGE_PREVIEW_CONCURRENCY);

function entryOf(peer: PreviewParty, mine: string, theirs: string, result: ReplayResult, at: string): MergePreviewEntry {
  const base = { peer: peer.id, ...(peer.label ? { peerLabel: plainText(peer.label) } : {}), mine, theirs, at };
  if (result.kind === 'clean') return { ...base, state: 'clean' };
  // 항목은 JSON·`/api/agents`·SSE로 나가므로 이름은 정리한 값만 싣는다
  if (result.kind === 'conflict') return { ...base, state: 'conflict', files: result.files.map(plainText), total: result.total };
  return { ...base, state: 'unknown', reason: plainText(result.reason) };
}

function conflictText(other: PreviewParty, result: Extract<ReplayResult, { kind: 'conflict' }>): string {
  const shown = result.files.slice(0, 5).map(plainText).join(', ');
  const more = result.total > 5 ? ` 외 ${result.total - 5}개` : '';
  return `세션 ${describe(other)}의 최신 체크포인트와 합치면 충돌하는 것으로 보입니다(${result.total}개 파일: ${shown}${more}). 미리 재생한 추정이며 아무것도 바꾸지 않았습니다`;
}

function unknownText(other: PreviewParty, reason: string): string {
  return `세션 ${describe(other)}와 합치면 충돌하는지 확인하지 못했습니다(충돌 없음이 아닙니다): ${plainText(reason)}`;
}

function limitReason(limit: number): string {
  return `한 번에 확인하는 세션 수(${limit}개)를 넘어 재생하지 않았습니다`;
}

/**
 * `me`에 새 체크포인트가 생긴 직후 부른다. 같은 프로젝트의 다른 살아 있는 세션(최신 체크포인트가 있는 것만) 최대 `limit`개와 재생하고,
 * 넘는 상대는 `unknown`으로 남긴다. 결과는 양쪽 세션의 `entries`에 싣고 충돌이 처음 알려질 때 양쪽에 notice를 낸다.
 * 재생이 도는 사이 어느 쪽이든 멈췄거나 새 체크포인트가 생겼으면 그 상대의 늦은 결과는 버린다(새 체크포인트가 다시 부른다). 던지지 않는다
 */
export async function previewAfterCheckpoint(input: { me: PreviewParty; all: readonly PreviewParty[]; book: MergePreviewBook; replay?: Replay; limit?: number; now?: () => string; limiter?: Limiter }): Promise<void> {
  const { me, book } = input;
  const replay = input.replay ?? replayNative;
  const limit = input.limit ?? MERGE_PREVIEW_PEER_LIMIT;
  const now = input.now ?? (() => new Date().toISOString());
  const start = me.head();
  if (!start || !me.alive()) return;
  const peers = input.all
    .filter((party) => party.id !== me.id && party.projectId === me.projectId && party.owner === me.owner && !areAlternatives(me.id, party.id) && party.alive() && party.head() !== undefined)
    // 가장 최근에 체크포인트를 남긴 세션부터 본다(상한을 넘으면 오래 조용한 세션이 밀린다)
    .sort((x, y) => Date.parse(y.head()!.at) - Date.parse(x.head()!.at) || x.id.localeCompare(y.id));

  const mineEntries: MergePreviewEntry[] = [];
  let overflow = 0;
  for (const [index, peer] of peers.entries()) {
    const theirsStart = peer.head()!;
    let result: ReplayResult;
    const key = MergePreviewBook.pairKey(start.sha, theirsStart.sha);
    if (index >= limit) {
      result = { kind: 'unknown', reason: limitReason(limit) };
    } else {
      const cached = book.result(key);
      if (cached) {
        result = cached;
      } else {
        // 전역 상한에서 기다리는 동안 상태가 바뀔 수 있다. 자리를 받은 뒤 다시 보고, 바뀌었으면 돌리지 않는다(아래 늦은 결과 확인이 버린다)
        const ran = await (input.limiter ?? replayLimiter).run(async (): Promise<ReplayResult | undefined> => {
          if (!me.alive() || me.head()?.sha !== start.sha || !peer.alive() || peer.head()?.sha !== theirsStart.sha) return undefined;
          return replay({ gitDir: me.gitDir, head: start.sha }, { gitDir: peer.gitDir, head: theirsStart.sha });
        });
        if (!ran) {
          if (!me.alive() || me.head()?.sha !== start.sha) return;
          continue;
        }
        result = ran;
      }
      book.remember(key, result);
    }
    // 늦은 결과: 재생하는 사이 어느 쪽이든 멈췄거나 최신 체크포인트가 바뀌었으면 싣지 않는다
    const nowMe = me.head();
    const nowPeer = peer.head();
    if (!me.alive() || nowMe?.sha !== start.sha) return;
    if (!peer.alive() || nowPeer?.sha !== theirsStart.sha) continue;
    const at = now();
    const mine = entryOf(peer, start.sha, theirsStart.sha, result, at);
    mineEntries.push(mine);
    const previous = peer.entries().find((entry) => entry.peer === me.id);
    const theirs = entryOf(me, theirsStart.sha, start.sha, result, at);
    peer.setEntries([...peer.entries().filter((entry) => entry.peer !== me.id), theirs]);
    if (index >= limit) {
      overflow += 1;
      continue;
    }
    if (result.kind === 'conflict' && book.tell(`${key}:conflict`)) {
      me.notice(conflictText(peer, result));
      peer.notice(conflictText(me, result));
    } else if (result.kind === 'unknown' && book.tell(`${[me.id, peer.id].sort().join('+')}:unknown:${result.reason}`)) {
      // 확인하지 못한 것은 재생을 시작한 쪽에만 알린다(상대 세션의 대화를 확인 못 한 일로 채우지 않는다). 상대 쪽은 스냅샷 표시에 있다.
      // 같은 두 세션이 같은 까닭으로 계속 모를 때는 체크포인트마다 알리지 않는다(까닭이 바뀌면 다시 알린다)
      me.notice(unknownText(peer, result.reason));
    } else if (result.kind === 'clean' && previous?.state === 'conflict' && book.tell(`${key}:clean`)) {
      const text = `세션 ${describe(peer)}와 합쳐도 이제 충돌하지 않습니다`;
      me.notice(text);
      peer.notice(`세션 ${describe(me)}와 합쳐도 이제 충돌하지 않습니다`);
    }
  }
  if (overflow > 0 && book.tell(`${me.id}:${start.sha}:limit`)) me.notice(`같은 프로젝트의 다른 세션 ${peers.length}개 가운데 ${overflow}개는 ${limitReason(limit)}. 충돌 없음이 아니라 모름으로 표시했습니다`);
  // 이 세션이 가진 항목은 이번에 본 상대들로 다시 만든다(사라진 세션의 항목은 떨어진다). 재생이 끝난 뒤의 상태를 한 번에 바꾼다
  if (me.alive() && me.head()?.sha === start.sha) me.setEntries(mineEntries);
}

/** 세션 하나가 멈추거나 지워질 때 다른 세션의 항목에서 그 세션을 뺀다 */
export function forgetPeer(all: readonly PreviewParty[], id: string): void {
  for (const party of all) {
    if (party.id === id) continue;
    const kept = party.entries().filter((entry) => entry.peer !== id);
    if (kept.length !== party.entries().length) party.setEntries(kept);
  }
}
