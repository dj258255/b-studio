/**
 * desk 사이드바가 세션마다 보이는 "바뀐 파일 수"의 기억(#1675). 세션 목록은 에이전트가 일하는 동안 자주 다시 만들어지는데,
 * 그때마다 세션마다 git을 부르면 세션이 많을수록 비싸다. 그래서 값을 `ttlMs` 동안 기억하고, 읽기는 동시에 `concurrency`개까지만 돌리며,
 * 목록을 만드는 쪽은 기다리지 않는다(`get`은 늘 바로 답한다: 기억한 값, 없으면 모름).
 *
 * 틀리는 방향은 "모름"이다: 읽지 못했거나 모른다고 답한 읽기는 0이 아니라 `undefined`이고, 앞서 알던 값도 낡았으므로 버린다.
 * 값이 바뀔 때만 `onChange`를 불러 목록을 다시 만들게 한다(같은 값에 알리면 알림이 읽기를 부르고 읽기가 알림을 부르는 고리가 된다)
 */
export interface PendingCountDeps {
  /** 세션 하나의 바뀐 파일 수를 읽는다. 모르면 undefined, 실패하면 던진다 */
  read: (id: string) => Promise<number | undefined>;
  /** 기억한 값이 바뀌었다 */
  onChange: () => void;
  now?: () => number;
  /** 한 번 읽은 값을 이 시간 동안 쓴다. 기본 5초 */
  ttlMs?: number;
  /** 동시에 읽는 수. 기본 2 */
  concurrency?: number;
}

export interface PendingCountCache {
  /** 기억한 값(없거나 모르면 undefined). 낡았으면 뒤에서 다시 읽게 예약한다 */
  get: (id: string) => number | undefined;
  /** 기억한 세션 수(시험용) */
  size: () => number;
}

export const PENDING_COUNT_TTL_MS = 5_000;
export const PENDING_COUNT_CONCURRENCY = 2;
/** 이 배수만큼 오래 부르지 않은 세션의 기억은 지운다 */
const FORGET_AFTER_TTLS = 60;

export function createPendingCountCache(deps: PendingCountDeps): PendingCountCache {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? PENDING_COUNT_TTL_MS;
  const concurrency = Math.max(1, deps.concurrency ?? PENDING_COUNT_CONCURRENCY);
  const entries = new Map<string, { value: number | undefined; readAt: number | undefined; askedAt: number }>();
  const queue = new Set<string>();
  const running = new Set<string>();

  const drain = (): void => {
    while (running.size < concurrency) {
      const next = queue.values().next();
      if (next.done) return;
      const id = next.value;
      queue.delete(id);
      running.add(id);
      void (async () => {
        let value: number | undefined;
        try {
          const read = await deps.read(id);
          value = typeof read === 'number' && Number.isSafeInteger(read) && read >= 0 ? read : undefined;
        } catch {
          value = undefined;
        }
        const entry = entries.get(id);
        running.delete(id);
        if (entry) {
          const before = entry.value;
          entry.value = value;
          entry.readAt = now();
          if (before !== value) {
            try {
              deps.onChange();
            } catch {
              // 알림이 깨져도 읽기 차례는 이어 간다
            }
          }
        }
        drain();
      })();
    }
  };

  return {
    get(id) {
      const at = now();
      for (const [key, entry] of entries) {
        if (at - entry.askedAt > ttlMs * FORGET_AFTER_TTLS && !running.has(key) && !queue.has(key)) entries.delete(key);
      }
      let entry = entries.get(id);
      if (!entry) {
        entry = { value: undefined, readAt: undefined, askedAt: at };
        entries.set(id, entry);
      }
      entry.askedAt = at;
      if ((entry.readAt === undefined || at - entry.readAt >= ttlMs) && !running.has(id) && !queue.has(id)) {
        queue.add(id);
        drain();
      }
      return entry.value;
    },
    size: () => entries.size,
  };
}
