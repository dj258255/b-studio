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
  /** refresh가 다시 읽기를 기다리는 상한. 넘으면 값은 모름인 채로 푼다(화면용 값이 체크포인트 쪽을 붙잡지 않게). 기본 2초 */
  refreshTimeoutMs?: number;
}

export interface PendingCountCache {
  /** 기억한 값(없거나 모르면 undefined). 낡았으면 뒤에서 다시 읽게 예약한다 */
  get: (id: string) => number | undefined;
  /**
   * 이 세션의 기준(마지막 체크포인트)이 바뀌었다. 기억한 값은 틀린 값이므로 쓰지 않고(모름) 뒤에서 다시 읽게 예약한다.
   * 이미 돌고 있던 읽기는 바뀌기 전 상태를 읽었을 수 있으므로 늦게 끝나도 그 값을 쓰지 않고 다시 읽는다. 기억이 없으면(목록이 이 세션을 본 적 없으면) 할 일이 없다
   */
  invalidate: (id: string) => void;
  /** invalidate하고, 그 뒤에 시작한 읽기가 끝날 때까지(성공하든 실패하든) 기다린다. 기억이 없으면 바로 풀린다 */
  refresh: (id: string) => Promise<void>;
  /** 기억한 세션 수(시험용) */
  size: () => number;
}

export const PENDING_COUNT_TTL_MS = 5_000;
export const PENDING_COUNT_CONCURRENCY = 2;
export const PENDING_COUNT_REFRESH_TIMEOUT_MS = 2_000;
/** 이 배수만큼 오래 부르지 않은 세션의 기억은 지운다 */
const FORGET_AFTER_TTLS = 60;

export function createPendingCountCache(deps: PendingCountDeps): PendingCountCache {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? PENDING_COUNT_TTL_MS;
  const concurrency = Math.max(1, deps.concurrency ?? PENDING_COUNT_CONCURRENCY);
  const refreshTimeoutMs = Math.max(0, deps.refreshTimeoutMs ?? PENDING_COUNT_REFRESH_TIMEOUT_MS);
  interface Entry {
    value: number | undefined;
    readAt: number | undefined;
    askedAt: number;
    /** invalidate할 때마다 오른다. 읽기는 시작할 때의 세대를 들고 있다가, 끝났을 때 달라졌으면 값을 버린다 */
    generation: number;
    /** 세대가 맞는 읽기가 끝나면 푼다(refresh). 버려진 읽기는 풀지 않는다 */
    waiters: Array<() => void>;
  }
  const entries = new Map<string, Entry>();
  const queue = new Set<string>();
  const running = new Set<string>();

  const drain = (): void => {
    while (running.size < concurrency) {
      const next = queue.values().next();
      if (next.done) return;
      const id = next.value;
      queue.delete(id);
      running.add(id);
      const startedGeneration = entries.get(id)?.generation;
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
        if (entry && entry.generation !== startedGeneration) {
          // 읽는 사이 기준이 바뀌었다. 이 값은 바뀌기 전 상태일 수 있으므로 버리고 다시 읽는다
          queue.add(id);
        } else if (entry) {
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
          const waiting = entry.waiters;
          entry.waiters = [];
          for (const resolve of waiting) resolve();
        }
        drain();
      })();
    }
  };

  const invalidate = (id: string): void => {
    const entry = entries.get(id);
    if (!entry) return;
    entry.generation += 1;
    entry.value = undefined;
    entry.readAt = undefined;
    entry.askedAt = now();
    if (!queue.has(id) && !running.has(id)) {
      queue.add(id);
      drain();
    }
    // 돌고 있는 읽기는 끝나면서 세대가 달라진 것을 보고 스스로 다시 예약한다
  };

  return {
    invalidate,
    refresh(id) {
      const entry = entries.get(id);
      if (!entry) return Promise.resolve();
      invalidate(id);
      // 읽기가 멈추거나(git), 다른 세션 차례에 밀리거나, 기준이 거듭 바뀌어 세대가 맞는 읽기가 끝나지 않아도 상한 뒤에는 푼다. 값은 그대로 모름이다
      return new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, refreshTimeoutMs);
        timer.unref?.();
        entry.waiters.push(finish);
      });
    },
    get(id) {
      const at = now();
      for (const [key, entry] of entries) {
        if (at - entry.askedAt > ttlMs * FORGET_AFTER_TTLS && !running.has(key) && !queue.has(key)) {
          for (const resolve of entry.waiters) resolve();
          entries.delete(key);
        }
      }
      let entry = entries.get(id);
      if (!entry) {
        entry = { value: undefined, readAt: undefined, askedAt: at, generation: 0, waiters: [] };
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
