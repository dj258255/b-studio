import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MergePreviewEntry } from '../studio-events';
import { createLimiter, forgetPeer, setAlternativeLookup, MERGE_PREVIEW_PEER_LIMIT, MergePreviewBook, previewAfterCheckpoint, readReplay, replayNative, type PreviewParty, type Replay, type ReplayResult } from './merge-preview';

interface FakeParty extends PreviewParty {
  notices: string[];
  state: { sha: string | undefined; alive: boolean; entries: MergePreviewEntry[] };
}

function party(id: string, sha: string | undefined, over: Partial<{ projectId: string; at: string; label: string; owner: string }> = {}): FakeParty {
  const state = { sha, alive: true, entries: [] as MergePreviewEntry[] };
  const notices: string[] = [];
  return {
    id,
    projectId: over.projectId ?? 'p1',
    ...(over.owner ? { owner: over.owner } : {}),
    ...(over.label ? { label: over.label } : {}),
    head: () => (state.sha ? { sha: state.sha, at: over.at ?? '2026-12-02T00:00:00.000Z' } : undefined),
    gitDir: `/repos/${id}/.git`,
    alive: () => state.alive,
    entries: () => state.entries,
    setEntries: (entries) => {
      state.entries = entries;
    },
    notice: (text) => notices.push(text),
    notices,
    state,
  };
}

const sha = (n: number): string => n.toString(16).padStart(40, '0');

function fakeReplay(results: (a: string, b: string) => ReplayResult): { replay: Replay; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    replay: async (a, b) => {
      calls.push(`${a.head.slice(-2)}+${b.head.slice(-2)}`);
      return results(a.head, b.head);
    },
  };
}

const conflict = (...files: string[]): ReplayResult => ({ kind: 'conflict', files, total: files.length });

describe('previewAfterCheckpoint', () => {
  it('두 세션의 새 체크포인트가 충돌하면 양쪽에 알림과 스냅샷 항목을 남긴다', async () => {
    const me = party('aaaa1111', sha(1), { label: '결제 고치기' });
    const peer = party('bbbb2222', sha(2));
    const { replay, calls } = fakeReplay(() => conflict('src/a.ts', 'src/b.ts'));
    await previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook(), replay, now: () => 'T' });
    expect(calls).toEqual(['01+02']);
    for (const side of [me, peer]) expect(side.notices).toHaveLength(1);
    expect(me.notices[0]).toContain('충돌하는 것으로 보입니다(2개 파일: src/a.ts, src/b.ts)');
    expect(me.notices[0]).toContain('아무것도 바꾸지 않았습니다');
    expect(peer.notices[0]).toContain('결제 고치기');
    expect(me.state.entries).toEqual([{ peer: 'bbbb2222', mine: sha(1), theirs: sha(2), state: 'conflict', files: ['src/a.ts', 'src/b.ts'], total: 2, at: 'T' }]);
    expect(peer.state.entries).toEqual([{ peer: 'aaaa1111', peerLabel: '결제 고치기', mine: sha(2), theirs: sha(1), state: 'conflict', files: ['src/a.ts', 'src/b.ts'], total: 2, at: 'T' }]);
  });

  it('알림 글에는 파일 이름의 제어 문자를 싣지 않는다(이름은 에이전트가 쓴 저장소에서 온다)', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const { replay } = fakeReplay(() => conflict('evil\u001b[2Jname.ts', 'x'.repeat(300)));
    await previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook(), replay });
    expect(me.notices[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(me.notices[0]).toContain('evil?[2Jname.ts');
    expect(me.notices[0]).not.toContain('x'.repeat(201));
  });

  it('충돌하지 않으면 항목은 clean이고 알림은 없다', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    await previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook(), replay: fakeReplay(() => ({ kind: 'clean' })).replay });
    expect(me.state.entries.map((entry) => entry.state)).toEqual(['clean']);
    expect(me.notices).toEqual([]);
    expect(peer.notices).toEqual([]);
  });

  it('같은 체크포인트 쌍은 다시 재생하지도 다시 알리지도 않고, 새 체크포인트가 생기면 다시 본다', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const book = new MergePreviewBook();
    const { replay, calls } = fakeReplay(() => conflict('x'));
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    // 상대가 먼저 부르는 쪽이 바뀌어도 같은 쌍이다
    await previewAfterCheckpoint({ me: peer, all: [me, peer], book, replay });
    expect(calls).toHaveLength(1);
    expect(me.notices).toHaveLength(1);
    expect(peer.notices).toHaveLength(1);
    // 새 체크포인트 → 새 쌍
    me.state.sha = sha(3);
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    expect(calls).toHaveLength(2);
    expect(me.notices).toHaveLength(2);
    expect(me.state.entries[0]?.mine).toBe(sha(3));
  });

  it('상한을 넘은 상대는 재생하지 않고 충돌 없음이 아니라 모름으로 남기며, 알림은 한 번이다', async () => {
    const me = party('me', sha(100));
    const peers = Array.from({ length: MERGE_PREVIEW_PEER_LIMIT + 3 }, (_, i) => party(`p${i}`, sha(i + 1), { at: `2026-12-02T00:00:${String(59 - i).padStart(2, '0')}.000Z` }));
    const { replay, calls } = fakeReplay(() => ({ kind: 'clean' }));
    await previewAfterCheckpoint({ me, all: [me, ...peers], book: new MergePreviewBook(), replay });
    expect(calls).toHaveLength(MERGE_PREVIEW_PEER_LIMIT);
    const unknown = me.state.entries.filter((entry) => entry.state === 'unknown');
    expect(unknown).toHaveLength(3);
    expect(unknown.every((entry) => entry.reason?.includes(`${MERGE_PREVIEW_PEER_LIMIT}개`))).toBe(true);
    // 가장 최근 체크포인트의 세션부터 재생한다 → 넘친 것은 가장 오래 조용한 세션들이다
    expect(unknown.map((entry) => entry.peer)).toEqual([`p${MERGE_PREVIEW_PEER_LIMIT}`, `p${MERGE_PREVIEW_PEER_LIMIT + 1}`, `p${MERGE_PREVIEW_PEER_LIMIT + 2}`]);
    expect(me.notices).toHaveLength(1);
    expect(me.notices[0]).toContain('3개는');
    expect(me.notices[0]).toContain('모름으로 표시');
    // 넘친 상대의 쪽에도 모름 항목이 남는다(조용히 비지 않는다)
    expect(peers.at(-1)!.state.entries[0]).toMatchObject({ peer: 'me', state: 'unknown' });
  });

  it('재생이 실패하면(모름) 충돌 없음으로 세지 않고 다음에 다시 재생한다', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const book = new MergePreviewBook();
    let result: ReplayResult = { kind: 'unknown', reason: 'git이 실패했습니다' };
    const { replay, calls } = fakeReplay(() => result);
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    expect(me.state.entries).toMatchObject([{ state: 'unknown', reason: 'git이 실패했습니다' }]);
    expect(me.notices[0]).toContain('확인하지 못했습니다(충돌 없음이 아닙니다)');
    expect(peer.notices).toEqual([]);
    result = { kind: 'clean' };
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    expect(calls).toHaveLength(2);
    expect(me.state.entries.map((entry) => entry.state)).toEqual(['clean']);
  });

  it('같은 두 세션이 같은 까닭으로 계속 모를 때는 체크포인트마다 알리지 않는다', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const book = new MergePreviewBook();
    const { replay } = fakeReplay(() => ({ kind: 'unknown', reason: '시작한 시점이 다릅니다' }));
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    me.state.sha = sha(3);
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    expect(me.notices).toHaveLength(1);
    expect(me.state.entries[0]?.mine).toBe(sha(3));
  });

  it('충돌이던 쌍이 새 체크포인트로 풀리면 양쪽에 알린다', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const book = new MergePreviewBook();
    let result: ReplayResult = conflict('f');
    const { replay } = fakeReplay(() => result);
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    result = { kind: 'clean' };
    peer.state.sha = sha(4);
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    expect(me.notices.at(-1)).toContain('이제 충돌하지 않습니다');
    expect(peer.notices.at(-1)).toContain('이제 충돌하지 않습니다');
    expect(me.state.entries.map((entry) => entry.state)).toEqual(['clean']);
  });

  it('다른 프로젝트·멈춘 세션·체크포인트가 없는 세션과는 비교하지 않는다', async () => {
    const me = party('a', sha(1));
    const other = party('o', sha(2), { projectId: 'p2' });
    const stopped = party('s', sha(3));
    stopped.state.alive = false;
    const empty = party('e', undefined);
    const { replay, calls } = fakeReplay(() => conflict('f'));
    await previewAfterCheckpoint({ me, all: [me, other, stopped, empty], book: new MergePreviewBook(), replay });
    expect(calls).toEqual([]);
    expect(me.state.entries).toEqual([]);
    expect(me.notices).toEqual([]);
  });

  it('재생하는 사이 상대가 멈췄거나 새 체크포인트가 생기면 그 늦은 결과는 버린다', async () => {
    const me = party('a', sha(1));
    const stoppedLater = party('b', sha(2));
    const advanced = party('c', sha(3));
    const { replay } = fakeReplay((_a, b) => {
      if (b === sha(2)) stoppedLater.state.alive = false;
      if (b === sha(3)) advanced.state.sha = sha(9);
      return conflict('f');
    });
    await previewAfterCheckpoint({ me, all: [me, stoppedLater, advanced], book: new MergePreviewBook(), replay });
    expect(me.state.entries).toEqual([]);
    expect(stoppedLater.state.entries).toEqual([]);
    expect(advanced.state.entries).toEqual([]);
    expect(me.notices).toEqual([]);
    expect(advanced.notices).toEqual([]);
  });

  it('재생하는 사이 이 세션이 멈추면 아무것도 싣지 않는다', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const { replay } = fakeReplay(() => {
      me.state.alive = false;
      return conflict('f');
    });
    await previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook(), replay });
    expect(peer.state.entries).toEqual([]);
    expect(peer.notices).toEqual([]);
    expect(me.notices).toEqual([]);
  });

  it('사라진 세션의 항목은 다음 재생에서 떨어지고, forgetPeer로도 뺄 수 있다', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const gone = party('g', sha(3));
    const { replay } = fakeReplay(() => ({ kind: 'clean' }));
    const book = new MergePreviewBook();
    await previewAfterCheckpoint({ me, all: [me, peer, gone], book, replay });
    expect(me.state.entries.map((entry) => entry.peer).sort()).toEqual(['b', 'g']);
    forgetPeer([me, peer, gone], 'g');
    expect(me.state.entries.map((entry) => entry.peer)).toEqual(['b']);
    expect(peer.state.entries.map((entry) => entry.peer)).toEqual(['a']);
    me.state.sha = sha(5);
    await previewAfterCheckpoint({ me, all: [me, peer], book, replay });
    expect(me.state.entries.map((entry) => entry.peer)).toEqual(['b']);
  });
});

describe('소유자·표시·전역 상한', () => {
  it('인증을 켠 서버에서는 만든 사람이 같은 세션끼리만 짝을 짓는다', async () => {
    const me = party('a', sha(1), { owner: 'kim' });
    const same = party('b', sha(2), { owner: 'kim' });
    const other = party('c', sha(3), { owner: 'lee' });
    const anonymous = party('d', sha(4));
    const { replay, calls } = fakeReplay(() => conflict('f'));
    await previewAfterCheckpoint({ me, all: [me, same, other, anonymous], book: new MergePreviewBook(), replay });
    expect(calls).toHaveLength(1);
    expect(me.state.entries.map((entry) => entry.peer)).toEqual(['b']);
    for (const untouched of [other, anonymous]) {
      expect(untouched.state.entries).toEqual([]);
      expect(untouched.notices).toEqual([]);
    }
  });

  it('인증을 끈 모드(소유자 없음)는 같은 프로젝트 전부와 짝을 짓는다', async () => {
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const { calls, replay } = fakeReplay(() => ({ kind: 'clean' }));
    await previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook(), replay });
    expect(calls).toHaveLength(1);
  });

  it('파일 이름·세션 이름의 줄 구분·bidi·형식 문자는 알림과 스냅샷 항목에서 지우고 길이를 줄인다', async () => {
    const bad = 'a\u2028b\u2029c\u202ed\u2066e\u200bf\ufeffg\u0085h\nz';
    const me = party('a', sha(1), { label: `내${bad}` });
    const peer = party('b', sha(2), { label: `상${bad}` });
    const long = 'y'.repeat(500);
    const { replay } = fakeReplay(() => conflict(bad, long));
    await previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook(), replay });
    const forbidden = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
    for (const side of [me, peer]) {
      for (const text of side.notices) expect(text).not.toMatch(forbidden);
      for (const entry of side.state.entries) {
        expect(JSON.stringify([entry.files, entry.peerLabel])).not.toMatch(forbidden);
        expect(entry.peerLabel).toBeDefined();
        for (const file of entry.files ?? []) expect(file.length).toBeLessThanOrEqual(201);
      }
    }
    expect(me.state.entries[0]?.files?.[1]?.length).toBe(201);
  });

  it('전역 상한: 동시에 셋을 걸면 둘만 돈다', async () => {
    const limiter = createLimiter(2);
    let running = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    const job = () =>
      limiter.run(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise<void>((resolve) => release.push(resolve));
        running -= 1;
      });
    const all = [job(), job(), job()];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(running).toBe(2);
    release.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(running).toBe(2);
    expect(release).toHaveLength(2);
    for (const done of release.splice(0)) done();
    await Promise.all(all);
    expect(peak).toBe(2);
  });

  it('상한에서 오래 기다리는 동안 상대가 바뀌면 기다리던 재생은 돌지 않고 버린다', async () => {
    const limiter = createLimiter(1);
    let free!: () => void;
    const blocker = limiter.run(() => new Promise<void>((resolve) => (free = resolve)));
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const { replay, calls } = fakeReplay(() => conflict('f'));
    const pending = previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook(), replay, limiter });
    await new Promise((resolve) => setTimeout(resolve, 20));
    peer.state.sha = sha(9);
    free();
    await blocker;
    await pending;
    expect(calls).toEqual([]);
    expect(me.state.entries).toEqual([]);
    expect(me.notices).toEqual([]);
  });
});

describe('서로 대체하는 세션(Fleet 후보)', () => {
  afterEach(() => setAlternativeLookup(undefined));

  it('같은 묶음의 후보끼리는 짝을 짓지 않고, 다른 묶음·묶음 밖 세션과는 짝을 짓는다', async () => {
    const group: Record<string, string> = { a: 'f1', b: 'f1', c: 'f2' };
    setAlternativeLookup((x, y) => group[x] !== undefined && group[x] === group[y]);
    const me = party('a', sha(1));
    const sameFleet = party('b', sha(2));
    const otherFleet = party('c', sha(3));
    const outside = party('d', sha(4));
    const { replay, calls } = fakeReplay(() => conflict('f'));
    await previewAfterCheckpoint({ me, all: [me, sameFleet, otherFleet, outside], book: new MergePreviewBook(), replay });
    expect(calls).toHaveLength(2);
    expect(me.state.entries.map((entry) => entry.peer).sort()).toEqual(['c', 'd']);
    expect(sameFleet.state.entries).toEqual([]);
    expect(sameFleet.notices).toEqual([]);
  });

  it('조회가 던지면 짝을 짓지 않는다', async () => {
    setAlternativeLookup(() => {
      throw new Error('조회 실패');
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const me = party('a', sha(1));
    const peer = party('b', sha(2));
    const { replay, calls } = fakeReplay(() => conflict('f'));
    await previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook(), replay });
    spy.mockRestore();
    expect(calls).toEqual([]);
    expect(me.state.entries).toEqual([]);
    expect(me.notices).toEqual([]);
  });
});

describe('readReplay', () => {
  it('모르는 모양은 모름이다(충돌 없음으로 읽지 않는다)', () => {
    expect(readReplay({ kind: 'clean' })).toEqual({ kind: 'clean' });
    expect(readReplay({ kind: 'conflict', files: ['a', 1], total: 2 })).toEqual({ kind: 'conflict', files: ['a'], total: 2 });
    for (const bad of [null, undefined, {}, { kind: 'conflict' }, { kind: 'conflict', files: 'a', total: 1 }, { kind: 'unknown' }, { kind: 'cleaned' }, 'clean']) {
      expect(readReplay(bad)).toMatchObject({ kind: 'unknown' });
    }
  });
});

describe('replayNative (진짜 git, 임시 저장소)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  }

  function setup(): { a: string; b: string } {
    const root = mkdtempSync(path.join(tmpdir(), 'b-studio-mp-'));
    dirs.push(root);
    const origin = path.join(root, 'origin');
    mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(origin, 'f.txt'), 'x\n');
    writeFileSync(path.join(origin, 'g.txt'), 'y\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'base');
    const [a, b] = [path.join(root, 'a'), path.join(root, 'b')];
    git(root, 'clone', '-q', origin, a);
    git(root, 'clone', '-q', origin, b);
    return { a, b };
  }

  function commit(dir: string, file: string, text: string): string {
    writeFileSync(path.join(dir, file), text);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'c');
    return git(dir, 'rev-parse', 'HEAD');
  }

  it('Rust 재생을 napi로 불러 깨끗함·충돌·모름을 읽는다', async () => {
    const { a, b } = setup();
    const ha = commit(a, 'f.txt', 'A\n');
    const hb = commit(b, 'g.txt', 'B\n');
    const gitDirA = path.join(a, '.git');
    const gitDirB = path.join(b, '.git');
    expect(await replayNative({ gitDir: gitDirA, head: ha }, { gitDir: gitDirB, head: hb })).toEqual({ kind: 'clean' });
    const hb2 = commit(b, 'f.txt', 'B2\n');
    expect(await replayNative({ gitDir: gitDirA, head: ha }, { gitDir: gitDirB, head: hb2 })).toEqual({ kind: 'conflict', files: ['f.txt'], total: 1 });
    // 모르는 쪽: 없는 저장소·옵션처럼 보이는 id
    expect(await replayNative({ gitDir: gitDirA, head: ha }, { gitDir: path.join(a, 'nope'), head: hb2 })).toMatchObject({ kind: 'unknown' });
    expect(await replayNative({ gitDir: gitDirA, head: '--output=/tmp/x' }, { gitDir: gitDirB, head: hb2 })).toMatchObject({ kind: 'unknown' });
  });

  it('실제 두 저장소 사이에서 알림·항목이 만들어지고 세션 저장소는 바뀌지 않는다', async () => {
    const { a, b } = setup();
    const ha = commit(a, 'f.txt', 'A\n');
    const hb = commit(b, 'f.txt', 'B\n');
    const before = [a, b].map((dir) => git(dir, 'for-each-ref') + git(dir, 'status', '--porcelain=v1'));
    const me = party('a', ha);
    const peer = party('b', hb);
    Object.assign(me, { gitDir: path.join(a, '.git') });
    Object.assign(peer, { gitDir: path.join(b, '.git') });
    await previewAfterCheckpoint({ me, all: [me, peer], book: new MergePreviewBook() });
    expect(me.state.entries).toMatchObject([{ peer: 'b', state: 'conflict', files: ['f.txt'] }]);
    expect(me.notices).toHaveLength(1);
    expect([a, b].map((dir) => git(dir, 'for-each-ref') + git(dir, 'status', '--porcelain=v1'))).toEqual(before);
  });
});
