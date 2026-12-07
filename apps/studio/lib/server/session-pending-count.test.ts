import { describe, expect, it } from 'vitest';
import { createPendingCountCache } from './session-pending-count';

// #1675: desk 사이드바의 "바뀐 파일 N"은 세션마다 git을 부르므로 값을 잠깐 기억하고, 동시에 도는 수를 묶고, 읽기는 목록을 만드는 쪽을 막지 않는다
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(values: Record<string, number | undefined | Error>, options: { ttlMs?: number; concurrency?: number } = {}) {
  let clock = 1_000;
  const calls: string[] = [];
  let running = 0;
  let peak = 0;
  const gates = new Map<string, () => void>();
  let changed = 0;
  const cache = createPendingCountCache({
    read: async (id) => {
      calls.push(id);
      running += 1;
      peak = Math.max(peak, running);
      await tick();
      running -= 1;
      const value = values[id];
      if (value instanceof Error) throw value;
      return value;
    },
    onChange: () => {
      changed += 1;
    },
    now: () => clock,
    ...options,
  });
  return { cache, calls, peak: () => peak, changed: () => changed, advance: (ms: number) => (clock += ms), gates };
}
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await tick();
};

describe('바뀐 파일 수 기억', () => {
  it('처음에는 모른다(undefined)고 답하고, 읽은 뒤에 값을 주며 바뀜을 알린다', async () => {
    const t = setup({ a: 3 });
    expect(t.cache.get('a')).toBeUndefined();
    await settle();
    expect(t.cache.get('a')).toBe(3);
    expect(t.changed()).toBe(1);
  });

  it('기억한 시간 안에는 다시 읽지 않고, 지나면 다시 읽는다', async () => {
    const t = setup({ a: 3 }, { ttlMs: 5_000 });
    t.cache.get('a');
    await settle();
    t.cache.get('a');
    t.advance(4_999);
    t.cache.get('a');
    await settle();
    expect(t.calls).toEqual(['a']);
    t.advance(2);
    t.cache.get('a');
    await settle();
    expect(t.calls).toEqual(['a', 'a']);
  });

  it('값이 그대로면 바뀜을 다시 알리지 않는다(알림이 목록을 다시 만들어 되풀이되지 않게)', async () => {
    const t = setup({ a: 3 }, { ttlMs: 10 });
    t.cache.get('a');
    await settle();
    t.advance(20);
    t.cache.get('a');
    await settle();
    expect(t.calls.length).toBe(2);
    expect(t.changed()).toBe(1);
  });

  it('읽는 중인 세션을 다시 부르면 읽기를 겹치지 않는다', async () => {
    const t = setup({ a: 1 });
    t.cache.get('a');
    t.cache.get('a');
    t.cache.get('a');
    await settle();
    expect(t.calls).toEqual(['a']);
  });

  it('동시에 읽는 수를 묶고 나머지는 차례로 읽는다', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const t = setup(Object.fromEntries(ids.map((id, at) => [id, at])), { concurrency: 2 });
    for (const id of ids) t.cache.get(id);
    await settle();
    expect(t.peak()).toBe(2);
    expect(ids.map((id) => t.cache.get(id))).toEqual([0, 1, 2, 3, 4]);
  });

  it('읽지 못하면 0이 아니라 모름이다: 앞서 알던 값도 낡았으므로 버린다', async () => {
    const values: Record<string, number | undefined | Error> = { a: 4 };
    const t = setup(values, { ttlMs: 10 });
    t.cache.get('a');
    await settle();
    expect(t.cache.get('a')).toBe(4);
    values.a = new Error('git 실패');
    t.advance(20);
    t.cache.get('a');
    await settle();
    expect(t.cache.get('a')).toBeUndefined();
    expect(t.changed()).toBe(2);
  });

  it('읽기가 모른다고 답해도(undefined) 0으로 바꾸지 않는다', async () => {
    const t = setup({ a: undefined });
    t.cache.get('a');
    await settle();
    expect(t.cache.get('a')).toBeUndefined();
  });

  it('오래 부르지 않은 세션의 기억은 지운다', async () => {
    const t = setup({ a: 1, b: 2 }, { ttlMs: 10 });
    t.cache.get('a');
    await settle();
    t.advance(10 * 100);
    t.cache.get('b');
    await settle();
    expect(t.cache.size()).toBe(1);
  });

  // 기준점(체크포인트)이 바뀌면 기억한 값은 틀린 값이다. 5초 안이어도 쓰지 않는다
  describe('기준이 바뀐 뒤(invalidate·refresh)', () => {
    function gated(initial: number) {
      let clock = 1_000;
      let truth = initial;
      const pending: Array<{ saw: number; release: () => void }> = [];
      let changed = 0;
      const cache = createPendingCountCache({
        read: async () => {
          const saw = truth;
          await new Promise<void>((resolve) => pending.push({ saw, release: resolve }));
          return saw;
        },
        onChange: () => {
          changed += 1;
        },
        now: () => clock,
        ttlMs: 5_000,
      });
      return { cache, setTruth: (value: number) => (truth = value), pending, changed: () => changed, advance: (ms: number) => (clock += ms) };
    }

    it('invalidate 뒤에는 5초 안이어도 낡은 값을 주지 않고(모름) 다시 읽는다', async () => {
      const t = setup({ a: 1 });
      t.cache.get('a');
      await settle();
      expect(t.cache.get('a')).toBe(1);
      t.cache.invalidate('a');
      expect(t.cache.get('a')).toBeUndefined();
      await settle();
      expect(t.calls).toEqual(['a', 'a']);
      expect(t.cache.get('a')).toBe(1);
    });

    it('invalidate 전에 시작한 읽기가 늦게 끝나도 그 값을 쓰지 않고, 새로 읽은 값을 쓴다', async () => {
      const t = gated(1);
      t.cache.get('a');
      expect(t.pending).toHaveLength(1);
      // 체크포인트가 남아 바뀐 파일이 0이 됐다. 읽기는 옛 상태(1)를 본 채 아직 끝나지 않았다
      t.setTruth(0);
      t.cache.invalidate('a');
      t.pending[0]!.release();
      await settle();
      expect(t.cache.get('a')).toBeUndefined();
      expect(t.changed()).toBe(0);
      // 새 읽기가 따로 시작됐다
      expect(t.pending).toHaveLength(2);
      expect(t.pending[1]!.saw).toBe(0);
      t.pending[1]!.release();
      await settle();
      expect(t.cache.get('a')).toBe(0);
    });

    it('refresh는 invalidate 뒤에 시작한 읽기가 끝나야 풀린다(옛 읽기가 끝나도 풀리지 않는다)', async () => {
      const t = gated(1);
      t.cache.get('a');
      t.setTruth(0);
      let done = false;
      const refreshed = t.cache.refresh('a').then(() => {
        done = true;
      });
      t.pending[0]!.release();
      await settle();
      expect(done).toBe(false);
      t.pending[1]!.release();
      await refreshed;
      expect(t.cache.get('a')).toBe(0);
    });

    it('refresh 때 기억이 없으면(목록이 이 세션을 본 적 없으면) 읽지 않고 바로 풀린다', async () => {
      const t = setup({ a: 1 });
      await t.cache.refresh('a');
      expect(t.calls).toEqual([]);
    });

    it('읽기가 끝나지 않아도 refresh는 상한 뒤에 풀리고 값은 모름으로 남는다(화면용 값이 체크포인트를 붙잡지 않는다)', async () => {
      let release: () => void = () => {};
      let reads = 0;
      const cache = createPendingCountCache({
        read: async () => {
          reads += 1;
          if (reads === 1) return 1;
          await new Promise<void>((resolve) => (release = resolve));
          return 0;
        },
        onChange: () => {},
        refreshTimeoutMs: 30,
      });
      cache.get('a');
      await settle();
      expect(cache.get('a')).toBe(1);
      const started = Date.now();
      await cache.refresh('a');
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(cache.get('a')).toBeUndefined();
      release();
      await settle();
      expect(cache.get('a')).toBe(0);
    });

    it('읽기가 실패해도 refresh는 풀린다(체크포인트 쪽이 막히지 않게)', async () => {
      const values: Record<string, number | undefined | Error> = { a: 2 };
      const t = setup(values);
      t.cache.get('a');
      await settle();
      values.a = new Error('git 실패');
      await t.cache.refresh('a');
      expect(t.cache.get('a')).toBeUndefined();
    });
  });
});
