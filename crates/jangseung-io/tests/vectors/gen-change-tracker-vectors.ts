/**
 * 변경 추적기(H4b, #1615, ADR-284) 벡터 생성기. 기대값은 진짜 TS `ChangeTracker`(packages/agent/src/change-tracker.ts)와 진짜 TS `Workspace`가 낸다. 손으로 쓰지 않는다.
 *
 * 사례마다 `ChangeTracker`를 새로 만들고 `steps`를 순서대로 돌린다. `pendingFiles`와 `fingerprint`는 대본이다:
 * `script` 단계가 "다음에 불릴 때 돌려줄 값(또는 던질 글)"을 정하고, 불릴 때마다 횟수와 받은 인자를 적는다.
 * 사례마다 `tolerateExisting`을 참과 거짓으로 두 번 돌려(`name`에 `/tolerate`·`/strict`) 둘 다 견준다.
 * 단계마다 결과(`sync`의 `changed`·`rejected` 또는 던진 글, `tracked`, `workspace.changedFiles()`, 버전, 부른 횟수)를 적는다. Rust(tests/change_tracker_vectors.rs)가 같은 단계를 돌려 같은 값을 내는지 본다.
 *
 * 기계에 달린 값은 넣지 않는다: 임시 경로는 쓰지 않고(이름은 프로젝트 안 상대 경로뿐), 시각·inode가 없고, 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다.
 * 지문은 대본이 주는 글자일 뿐이라 git·해시를 쓰지 않는다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-change-tracker-vectors.ts
 * 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChangeTracker } from '../../../../packages/agent/src/change-tracker';
import { Workspace } from '../../../../packages/agent/src/workspace';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'change-tracker-vectors.json');

type Throws = { throws: string };
type Pending = string[] | Throws;
type Prints = Record<string, string> | Throws;

type Step =
  /** 다음 `pendingFiles`·`fingerprint` 호출이 돌려줄 값을 정한다(바꾸기 전까지 같은 값) */
  | { op: 'script'; pending?: Pending; prints?: Prints }
  | { op: 'sync'; pending?: Pending; prints?: Prints }
  /** `workspace.useOutsideSync(() => tracker.sync())` — 터미널이 하는 연결 */
  | { op: 'wire' }
  | { op: 'watch'; rules: string[] }
  | { op: 'write'; path: string; content: string }
  | { op: 'pin'; file: string }
  | { op: 'restored'; files: string[] }
  /** 도구가 직접 바뀐 표에 알린 변경 */
  | { op: 'track'; files: string[] }
  | { op: 'tracked' };

interface Fixture {
  name: string;
  steps: Step[];
}

const sync = (pending?: Pending, prints?: Prints): Step => ({ op: 'sync', ...(pending !== undefined ? { pending } : {}), ...(prints !== undefined ? { prints } : {}) });
const script = (pending?: Pending, prints?: Prints): Step => ({ op: 'script', ...(pending !== undefined ? { pending } : {}), ...(prints !== undefined ? { prints } : {}) });
const throws = (message: string): Throws => ({ throws: message });

const fixtures: Fixture[] = [];

fixtures.push({
  name: 'basic-changed-and-unchanged',
  steps: [
    sync(['a', 'b'], { a: 'h1', b: 'h1' }),
    sync(),
    sync(['a', 'b'], { a: 'h2', b: 'h1' }),
    // 변경 목록에서 빠진 파일은 더 따라가지 않는다. 다시 나타나면 같은 지문이어도 새로 바뀐 것이다
    sync(['a'], { a: 'h2' }),
    sync(['a', 'b'], { a: 'h2', b: 'h1' }),
    sync([], {}),
    sync(['a'], { a: 'h2' }),
    { op: 'tracked' },
  ],
});

fixtures.push({
  name: 'denied-names-and-outside-project',
  steps: [
    sync(['.env', 'node_modules/x', 'ok', '../out', '/abs/x', 'a/../.env', 'src/.git/config', 'build/out.js', '.env.example', 'sub/.ENV.local'], {
      '.env': 'p1',
      'node_modules/x': 'p1',
      ok: 'p1',
      '../out': 'p1',
      '/abs/x': 'p1',
      'a/../.env': 'p1',
      'src/.git/config': 'p1',
      'build/out.js': 'p1',
      '.env.example': 'p1',
      'sub/.ENV.local': 'p1',
    }),
    sync(),
    // 지문이 바뀌면 처음부터 있던 것이라도 이번 실행의 탓이다
    sync(['.env', 'node_modules/x', 'ok'], { '.env': 'p2', 'node_modules/x': 'p1', ok: 'p1' }),
    // 처음 본 때의 지문으로 돌아가면 다시 봐준다(strict에서는 계속 거절)
    sync(['.env', 'node_modules/x', 'ok'], { '.env': 'p1', 'node_modules/x': 'p1', ok: 'p1' }),
    { op: 'tracked' },
  ],
});

fixtures.push({
  name: 'root-and-odd-shapes',
  steps: [
    sync(['', '.', './', 'a/..', 'a\\b', 'a\0b', '한글/파일.txt', './x', 'x//y', 'a/./b', ' lead'], {
      '': 'p',
      '.': 'p',
      'a/..': 'p',
      'a\\b': 'p',
      'a\0b': 'p',
      '한글/파일.txt': 'p',
      './x': 'p',
      'x//y': 'p',
      'a/./b': 'p',
      ' lead': 'p',
    }),
    sync(),
  ],
});

fixtures.push({
  name: 'link-fingerprints',
  steps: [
    sync(['l', 'm', 'n'], { l: 'link:target', m: 'LINK:x', n: 'link:' }),
    sync(),
    sync(['l', 'm', 'n'], { l: 'link:other', m: 'LINK:x', n: 'plain' }),
    // 링크였다가 일반 파일이 되면 그때부터 받는다
    sync(['l', 'm', 'n'], { l: 'regular', m: 'LINK:x', n: 'plain' }),
    sync(['l', 'm', 'n'], { l: 'link:target', m: 'LINK:x', n: 'plain' }),
    { op: 'tracked' },
  ],
});

fixtures.push({
  name: 'tolerated-then-reverted',
  steps: [
    sync(['.env', 'ok'], { '.env': 'secret1', ok: 'a' }),
    sync(['ok'], { ok: 'a' }),
    sync(['.env', 'ok'], { '.env': 'secret1', ok: 'a' }),
    sync(['.env', 'ok'], { '.env': 'secret2', ok: 'a' }),
    sync(['.env', 'ok'], { '.env': 'secret1', ok: 'a' }),
    sync(['.env', 'ok'], { '.env': 'secret3', ok: 'a' }),
    sync(['.env', 'ok'], { '.env': 'secret3', ok: 'a' }),
  ],
});

fixtures.push({
  name: 'new-secret-after-first-sync',
  steps: [sync(['ok'], { ok: 'a' }), sync(['ok', '.env', 'node_modules/y'], { ok: 'a', '.env': 's', 'node_modules/y': 's' }), sync(), sync(['ok', '.env'], { ok: 'a', '.env': 's' })],
});

fixtures.push({
  name: 'first-sync-with-nothing-then-secret',
  steps: [sync([], {}), sync(['.env'], { '.env': 's' }), sync(['.env'], { '.env': 's' })],
});

fixtures.push({
  name: 'missing-and-extra-prints',
  steps: [
    // 지문 표에 없는 파일은 `missing`, 요청하지 않은 파일의 지문은 쓰지 않는다
    sync(['a', 'b'], { a: 'h', extra: 'x' }),
    sync(['a', 'b', 'extra'], { a: 'h', b: 'missing' }),
    sync(['b'], { b: 'now' }),
    { op: 'tracked' },
  ],
});

fixtures.push({
  name: 'directory-entries-are-skipped',
  steps: [sync(['dir/', 'a', 'sub/dir/', '.env/'], { 'dir/': 'x', a: 'h', 'sub/dir/': 'x', '.env/': 'x' }), sync()],
});

fixtures.push({
  name: 'duplicate-entries',
  steps: [sync(['a', 'a', '.env', '.env', 'b', 'a'], { a: 'h', '.env': 's', b: 'h' }), sync(['a', 'a', '.env', '.env'], { a: 'h', '.env': 's' })],
});

fixtures.push({
  name: 'sort-utf16',
  steps: [
    sync(['é', '가', '😀', 'Z', 'a', '～z', 'B', 'a-b', 'a/b', 'a.b', '_x', '~y'], {}),
    sync(['é/.env', '가/.env', '😀/.env', 'Z/.env', '～z/.env', 'B/.env', '_x/.env'], { 'é/.env': 'p', '가/.env': 'p', '😀/.env': 'p', 'Z/.env': 'p', '～z/.env': 'p', 'B/.env': 'p', '_x/.env': 'p' }),
    sync(['é/.env', '가/.env', '😀/.env', 'Z/.env', '～z/.env', 'B/.env', '_x/.env'], { 'é/.env': 'q', '가/.env': 'q', '😀/.env': 'q', 'Z/.env': 'q', '～z/.env': 'q', 'B/.env': 'q', '_x/.env': 'q' }),
  ],
});

fixtures.push({
  name: 'partial-failure-keeps-earlier-in-workspace',
  steps: [sync(['ok1', '../x', 'ok2', '.env', 'ok3'], { ok1: 'h', '../x': 'h', ok2: 'h', '.env': 'h', ok3: 'h' }), sync(['ok1', 'ok2', 'ok3'], { ok1: 'h', ok2: 'h', ok3: 'h' }), { op: 'tracked' }],
});

fixtures.push({
  name: 'pending-throws',
  steps: [
    sync(throws('변경 목록을 읽지 못했습니다'), { a: 'h' }),
    // 앞 호출이 던져도 "처음 본 때"는 지나갔다. 이 호출의 비밀 파일은 봐주지 않는다(strict와 같다)
    sync(['.env', 'a'], { '.env': 's', a: 'h' }),
    sync(throws('두 번째 실패'), { a: 'h' }),
    sync(['a'], { a: 'h' }),
    { op: 'tracked' },
  ],
});

fixtures.push({
  name: 'fingerprint-throws',
  steps: [
    sync(['a', '.env'], { a: 'h', '.env': 's' }),
    sync(['a', 'b'], throws('지문을 읽지 못했습니다')),
    // 던진 호출은 아무것도 바꾸지 않는다: 알린 파일 목록도 그대로다
    { op: 'tracked' },
    sync(['a', 'b'], { a: 'h', b: 'h' }),
    sync(['b'], throws('또 실패')),
    { op: 'tracked' },
    sync(['a', 'b'], { a: 'h', b: 'h' }),
  ],
});

fixtures.push({
  name: 'fingerprint-throws-on-first-sync',
  steps: [sync(['.env', 'a'], throws('첫 지문 실패')), sync(['.env', 'a'], { '.env': 's', a: 'h' }), sync(['.env', 'a'], { '.env': 's', a: 'h' })],
});

fixtures.push({
  name: 'workspace-changes-by-tools-do-not-affect-tracking',
  steps: [sync(['a'], { a: 'h' }), { op: 'track', files: ['a', 'z'] }, sync(['a'], { a: 'h' }), { op: 'track', files: ['../bad', 'later'] }, sync(['a', 'c'], { a: 'h', c: 'h' }), { op: 'tracked' }],
});

fixtures.push({
  name: 'wired-pin-sees-tracker-sync',
  steps: [
    { op: 'write', path: 'docs/a.md', content: 'A' },
    { op: 'write', path: 'docs/b.md', content: 'B' },
    { op: 'write', path: 'docs/c.md', content: 'C' },
    { op: 'watch', rules: ['docs'] },
    { op: 'wire' },
    // 핀 직전의 바깥 동기화가 추적기 sync를 부른다: a는 이미 바뀐 것으로 올라 고정하지 않는다
    script(['docs/a.md'], { 'docs/a.md': 'h1' }),
    { op: 'pin', file: 'docs/a.md' },
    { op: 'pin', file: 'docs/b.md' },
    { op: 'restored', files: ['docs/a.md', 'docs/b.md'] },
    { op: 'write', path: 'docs/a.md', content: 'A2' },
    { op: 'write', path: 'docs/b.md', content: 'B2' },
    { op: 'restored', files: ['docs/a.md', 'docs/b.md'] },
    { op: 'write', path: 'docs/a.md', content: 'A' },
    { op: 'write', path: 'docs/b.md', content: 'B' },
    { op: 'restored', files: ['docs/a.md', 'docs/b.md'] },
    { op: 'tracked' },
  ],
});

fixtures.push({
  name: 'wired-pin-pending-throws-leaves-unpinned',
  steps: [
    { op: 'write', path: 'docs/a.md', content: 'A' },
    { op: 'write', path: 'docs/b.md', content: 'B' },
    { op: 'watch', rules: ['docs'] },
    { op: 'wire' },
    script(throws('변경 목록 실패'), {}),
    { op: 'pin', file: 'docs/a.md' },
    // 던진 동기화는 "고정하지 못함"으로 적고, 이후 정상이어도 다시 시도하지 않는다
    script([], {}),
    { op: 'pin', file: 'docs/a.md' },
    { op: 'pin', file: 'docs/b.md' },
    { op: 'write', path: 'docs/a.md', content: 'A2' },
    { op: 'write', path: 'docs/b.md', content: 'B2' },
    { op: 'write', path: 'docs/a.md', content: 'A' },
    { op: 'write', path: 'docs/b.md', content: 'B' },
    { op: 'restored', files: ['docs/a.md', 'docs/b.md'] },
  ],
});

fixtures.push({
  name: 'wired-pin-fingerprint-throws-leaves-unpinned',
  steps: [
    { op: 'write', path: 'docs/a.md', content: 'A' },
    { op: 'watch', rules: ['docs'] },
    { op: 'wire' },
    script(['docs/a.md'], throws('지문 실패')),
    { op: 'pin', file: 'docs/a.md' },
    { op: 'restored', files: ['docs/a.md'] },
    { op: 'tracked' },
  ],
});

fixtures.push({
  name: 'wired-pin-sync-rejects-secret-but-still-pins',
  steps: [
    { op: 'write', path: 'docs/a.md', content: 'A' },
    { op: 'watch', rules: ['docs'] },
    { op: 'wire' },
    // 추적기 sync가 거절을 모아도 던지지 않으므로 동기화는 성공이다: 고정한다
    script(['.env', 'build/x'], { '.env': 's', 'build/x': 's' }),
    { op: 'pin', file: 'docs/a.md' },
    { op: 'write', path: 'docs/a.md', content: 'A2' },
    { op: 'write', path: 'docs/a.md', content: 'A' },
    { op: 'restored', files: ['docs/a.md'] },
    { op: 'tracked' },
  ],
});

// ── 실행 ────────────────────────────────────────────────────────────────
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Json = Record<string, unknown>;

const isThrows = (value: unknown): value is Throws => typeof value === 'object' && value !== null && !Array.isArray(value) && 'throws' in value;

async function run(fixture: Fixture, tmp: string, tolerateExisting: boolean): Promise<Json[]> {
  const root = path.join(tmp, 'project');
  mkdirSync(root, { recursive: true });
  const ws = new Workspace(root);
  let pending: Pending = [];
  let prints: Prints = {};
  let pendingCalls = 0;
  let fingerprintCalls = 0;
  let lastFingerprintArgs: string[] | null = null;
  const tracker = new ChangeTracker(
    ws,
    async () => {
      pendingCalls += 1;
      if (isThrows(pending)) throw new Error(pending.throws);
      return [...pending];
    },
    {
      tolerateExisting,
      fingerprint: async (files) => {
        fingerprintCalls += 1;
        lastFingerprintArgs = [...files];
        if (isThrows(prints)) throw new Error(prints.throws);
        return new Map(Object.entries(prints));
      },
    },
  );
  const results: Json[] = [];
  for (const step of fixture.steps) {
    let result: Json = {};
    try {
      switch (step.op) {
        case 'script':
          if (step.pending !== undefined) pending = step.pending;
          if (step.prints !== undefined) prints = step.prints;
          break;
        case 'sync': {
          if (step.pending !== undefined) pending = step.pending;
          if (step.prints !== undefined) prints = step.prints;
          const outcome = await tracker.sync();
          result = { changed: outcome.changed, rejected: outcome.rejected };
          break;
        }
        case 'wire':
          ws.useOutsideSync(() => tracker.sync());
          break;
        case 'watch':
          ws.watchProtectedPaths(step.rules);
          break;
        case 'write': {
          const abs = path.join(root, step.path);
          mkdirSync(path.dirname(abs), { recursive: true });
          writeFileSync(abs, step.content);
          break;
        }
        case 'pin':
          await ws.pinBeforeWrite(step.file);
          break;
        case 'restored':
          result = { restored: ws.restoredProtectedFiles(step.files) };
          break;
        case 'track':
          ws.trackExternalChanges(step.files);
          break;
        case 'tracked':
          break;
      }
    } catch (error) {
      result = { error: message(error) };
    }
    results.push({
      ...result,
      tracked: [...tracker.tracked.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      wsChanged: ws.changedFiles(),
      version: ws.version,
      pendingCalls,
      fingerprintCalls,
      lastFingerprintArgs,
    });
  }
  return results;
}

const world = realpathSync(mkdtempSync(path.join(tmpdir(), 'ctvec-')));
const out: Array<{ name: string; tolerateExisting: boolean; steps: Step[]; results: Json[] }> = [];
try {
  let index = 0;
  for (const fixture of fixtures) {
    for (const tolerateExisting of [true, false]) {
      const tmp = path.join(world, String(index++));
      mkdirSync(tmp);
      out.push({ name: `${fixture.name}/${tolerateExisting ? 'tolerate' : 'strict'}`, tolerateExisting, steps: fixture.steps, results: await run(fixture, tmp, tolerateExisting) });
    }
  }
} finally {
  rmSync(world, { recursive: true, force: true });
}
/** 단계마다 한 줄이라 줄 단위로 읽고 비교할 수 있다 */
const lines = (items: unknown[]): string => items.map((item) => `  ${JSON.stringify(item)}`).join(',\n');
const text = `[\n${out.map((f) => ` {"name":${JSON.stringify(f.name)},"tolerateExisting":${f.tolerateExisting},\n "steps":[\n${lines(f.steps)}\n ],\n "results":[\n${lines(f.results)}\n ]}`).join(',\n')}\n]\n`;
if (text.includes(world) || text.includes(tmpdir())) {
  console.error('벡터에 임시 경로가 들어갔습니다');
  process.exit(1);
}
writeFileSync(OUT, text);
console.log(`${out.length}개 사례, ${out.reduce((n, f) => n + f.results.length, 0)}개 단계 -> ${OUT}`);
