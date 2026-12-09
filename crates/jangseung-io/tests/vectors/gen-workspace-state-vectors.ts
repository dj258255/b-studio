/**
 * 작업 공간 상태(H4a, #1613, ADR-283) 벡터 생성기. 기대값은 진짜 TS `Workspace`(packages/agent/src/workspace.ts)가 낸다. 손으로 쓰지 않는다.
 *
 * 사례마다 임시 폴더를 만들고 `steps`를 순서대로 돌린다. 단계마다 결과(`results[i]`)를 기록하고, 같은 `steps`를 Rust(tests/workspace_state_vectors.rs)가
 * 같은 순서로 돌려 단계마다 같은 값을 내는지 견준다. 상태를 만드는 것은 파일 연산과 `Workspace` 메서드뿐이다.
 * 바깥 동기화(`useOutsideSync`)는 대본이다: 부를 때마다 `syncCalls`를 올리고, 대본대로 파일을 쓰고 `trackExternalChanges`를 부르거나 던진다.
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로는 쓰지 않고(이름은 프로젝트 안 상대 경로뿐, 절대 경로 사례는 `/abs` 같은 고정 글자),
 * 시각·inode가 없고, 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다(파일 시스템마다 같은 항목인지가 다르다).
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-workspace-state-vectors.ts
 * 임시 폴더만 쓴다. docker·git·모델·네트워크를 쓰지 않는다.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Workspace } from '../../../../packages/agent/src/workspace';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'workspace-state-vectors.json');

type Sync =
  | { kind: 'ok' }
  | { kind: 'throws' }
  /** 파일을 쓰고(내용) 바뀐 표에 알린다 — 추적기가 도구 밖 변경을 옮기는 모양 */
  | { kind: 'change'; file: string; content: string }
  /** 디스크는 그대로 두고 바뀐 표에만 알린다 */
  | { kind: 'track'; files: string[] }
  /** 바뀐 표에 알린 뒤 던진다 */
  | { kind: 'trackThenThrow'; files: string[] };

type Step =
  | { op: 'write'; path: string; content?: string; repeat?: [string, number]; hex?: string }
  | { op: 'mkdir'; path: string }
  | { op: 'rm'; path: string }
  | { op: 'link'; path: string; target: string }
  | { op: 'beginRun'; baseline?: string | null }
  | { op: 'snapshot'; file: string }
  | { op: 'watch'; rules: string[] }
  | { op: 'useOutsideSync'; sync: Sync }
  | { op: 'pin'; file: string }
  | { op: 'restored'; files: string[] }
  | { op: 'track'; files: string[] }
  | { op: 'observe'; since: number[] };

interface Fixture {
  name: string;
  steps: Step[];
}

const w = (p: string, content = ''): Step => ({ op: 'write', path: p, content });
const track = (...files: string[]): Step => ({ op: 'track', files });
const pin = (file: string): Step => ({ op: 'pin', file });
const restored = (...files: string[]): Step => ({ op: 'restored', files });
const observe = (...since: number[]): Step => ({ op: 'observe', since });
const watch = (...rules: string[]): Step => ({ op: 'watch', rules });
const sync = (s: Sync): Step => ({ op: 'useOutsideSync', sync: s });

const fixtures: Fixture[] = [];

// ── trackExternalChanges: 경로 모양 ─────────────────────────────────────
const trackShapes = [
  'a',
  './a',
  'a//b',
  'a/./b',
  'a/../c',
  'a/../.env',
  '/abs/x',
  'a\\b',
  'a\\..\\.env',
  '..\\x',
  'a\0b',
  '한글/파일.txt',
  '../x',
  'a/..',
  '.',
  '',
  'node_modules/x',
  'src/.git/config',
  '.env.example',
  '.env',
  '.ENV.local',
  'dir/',
  ' lead',
  'a/b/',
  './/a',
  '././a',
  'a/b/../../..',
  'a/b/../../../x',
  'build/out.js',
  'src/__pycache__/x',
  '.next/cache',
];
fixtures.push({
  name: 'track-path-shapes',
  steps: trackShapes.flatMap((file): Step[] => [track(file), observe(0)]),
});
fixtures.push({
  name: 'track-partial-failure-keeps-earlier',
  steps: [track('ok1', '../x', 'ok2'), observe(0), track('ok3', 'a/../.env', 'ok4'), observe(0, 1, 2), track('ok1', 'ok1'), observe(0, 1, 2, 3)],
});
fixtures.push({
  name: 'track-sort-utf16',
  steps: [track('b', 'a', 'é', '가', '😀', 'Z', '～z', 'a/b', 'a.b', 'a-b', 'A', '_x', '~y'), observe(0, 1, 5, 12, 13, 99)],
});
fixtures.push({
  name: 'track-version-and-since',
  steps: [observe(0), track('a'), observe(0, 1), track('b', 'c'), observe(0, 1, 2, 3, 4), track('a'), observe(0, 1, 2, 3, 4, 5, 6), track('b', 'b', 'b'), observe(0, 4, 6, 9)],
});

// ── snapshotRead·beginRun ───────────────────────────────────────────────
fixtures.push({
  name: 'snapshot-shapes',
  steps: [
    w('docs/requirements.md', 'first\n'),
    { op: 'write', path: 'bin.dat', hex: 'fffe41' },
    w('한글.md', '안녕\n'),
    { op: 'mkdir', path: 'dir' },
    { op: 'link', path: 'link.md', target: 'docs/requirements.md' },
    { op: 'link', path: 'dirlink', target: 'docs' },
    { op: 'write', path: 'big.txt', repeat: ['x', 256 * 1024 + 1] },
    { op: 'write', path: 'exact.txt', repeat: ['y', 256 * 1024] },
    ...['docs/requirements.md', './docs/requirements.md', 'docs//requirements.md', 'docs/./requirements.md', 'bin.dat', '한글.md', 'nope.md', 'dir', 'link.md', 'dirlink/requirements.md', 'big.txt', 'exact.txt', '../x', 'a/../../x', '/abs', 'a\0b', '.', '', 'docs/..', 'x/../docs/requirements.md', 'a\\b'].map((file): Step => ({ op: 'snapshot', file })),
    // 한 번 고정한 값은 파일이 바뀌어도 그대로다(정규화한 경로로 같은 칸)
    w('docs/requirements.md', 'second\n'),
    { op: 'snapshot', file: 'docs/requirements.md' },
    { op: 'snapshot', file: './docs/requirements.md' },
    { op: 'snapshot', file: 'docs//requirements.md' },
    w('later.md', 'later\n'),
    { op: 'snapshot', file: 'later.md' },
    { op: 'rm', path: 'later.md' },
    { op: 'snapshot', file: 'later.md' },
  ],
});
fixtures.push({
  name: 'begin-run-variants',
  steps: [
    w('docs/requirements.md', 'disk\n'),
    { op: 'beginRun' },
    { op: 'snapshot', file: 'docs/requirements.md' },
    w('docs/requirements.md', 'edited\n'),
    { op: 'beginRun' },
    { op: 'snapshot', file: 'docs/requirements.md' },
    { op: 'beginRun', baseline: 'from checkpoint\n' },
    { op: 'snapshot', file: 'docs/requirements.md' },
    { op: 'beginRun', baseline: null },
    { op: 'snapshot', file: 'docs/requirements.md' },
    { op: 'beginRun', baseline: '' },
    { op: 'snapshot', file: 'docs/requirements.md' },
    { op: 'beginRun' },
    { op: 'snapshot', file: 'docs/requirements.md' },
  ],
});
fixtures.push({
  name: 'begin-run-null-hides-disk',
  steps: [w('docs/requirements.md', 'on disk\n'), { op: 'beginRun', baseline: null }, { op: 'snapshot', file: 'docs/requirements.md' }, { op: 'snapshot', file: 'docs/../docs/requirements.md' }],
});
fixtures.push({
  name: 'begin-run-missing-file',
  steps: [{ op: 'beginRun' }, { op: 'snapshot', file: 'docs/requirements.md' }, w('docs/requirements.md', 'created later\n'), { op: 'snapshot', file: 'docs/requirements.md' }],
});

// ── pinBeforeWrite·restoredProtectedFiles ───────────────────────────────
fixtures.push({
  name: 'pin-basic-restore',
  steps: [
    w('docs/requirements.md', 'A'),
    w('src/app.ts', 'x'),
    watch('docs/requirements.md'),
    sync({ kind: 'ok' }),
    pin('docs/requirements.md'),
    pin('src/app.ts'),
    restored('docs/requirements.md', 'src/app.ts'),
    w('docs/requirements.md', 'B'),
    restored('docs/requirements.md'),
    w('docs/requirements.md', 'A'),
    restored('docs/requirements.md', 'src/app.ts', 'nope'),
    // 처음 한 번만 고정한다: 지금 내용(A)을 다시 고정해도 처음 고정값이 그대로다
    w('docs/requirements.md', 'C'),
    pin('docs/requirements.md'),
    w('docs/requirements.md', 'A'),
    restored('docs/requirements.md'),
    w('docs/requirements.md', 'C'),
    restored('docs/requirements.md'),
  ],
});
fixtures.push({
  name: 'pin-no-rules-no-sync',
  steps: [w('docs/a.md', 'A'), sync({ kind: 'ok' }), pin('docs/a.md'), restored('docs/a.md'), watch(), pin('docs/a.md'), restored('docs/a.md'), watch('docs'), pin('docs/a.md'), restored('docs/a.md')],
});
fixtures.push({
  name: 'pin-sync-calls-only-for-new-protected',
  steps: [
    w('docs/a.md', 'A'),
    w('other/b.md', 'B'),
    watch('docs'),
    sync({ kind: 'ok' }),
    pin('other/b.md'),
    pin('docs/a.md'),
    pin('docs/a.md'),
    pin('docs/a.md'),
    pin('docs/new.md'),
    pin('docs/new.md'),
    pin('../escape'),
    pin('/abs'),
  ],
});
fixtures.push({
  name: 'pin-already-changed-by-tracker',
  steps: [w('docs/a.md', 'A'), watch('docs'), sync({ kind: 'ok' }), track('docs/a.md'), pin('docs/a.md'), restored('docs/a.md'), w('docs/a.md', 'B'), restored('docs/a.md'), w('docs/a.md', 'A'), restored('docs/a.md'), observe(0)],
});
fixtures.push({
  name: 'pin-order-sync-then-changed-check',
  steps: [
    w('docs/a.md', 'A'),
    w('docs/b.md', 'B'),
    watch('docs'),
    // 동기화가 디스크를 바꾸지 않고 바뀐 표에만 올린다: 동기화가 확인보다 먼저여야 a는 고정되지 않는다
    sync({ kind: 'track', files: ['docs/a.md'] }),
    pin('docs/a.md'),
    restored('docs/a.md'),
    pin('docs/b.md'),
    restored('docs/b.md'),
    observe(0),
  ],
});
fixtures.push({
  name: 'pin-sync-changes-disk-before-pin',
  steps: [
    w('docs/a.md', 'A'),
    watch('docs'),
    // 동기화가 파일을 바꾸고 표에 올린다. 동기화 뒤에 읽어 고정하면 B가 원래 내용이 되어 되돌렸다고 읽힌다 — 표 확인이 그 앞을 막는다
    sync({ kind: 'change', file: 'docs/a.md', content: 'B' }),
    pin('docs/a.md'),
    restored('docs/a.md'),
    w('docs/a.md', 'A'),
    restored('docs/a.md'),
    w('docs/a.md', 'B'),
    restored('docs/a.md'),
    observe(0),
  ],
});
fixtures.push({
  name: 'pin-without-outside-sync-set',
  steps: [w('docs/a.md', 'A'), watch('docs'), pin('docs/a.md'), restored('docs/a.md'), w('docs/a.md', 'B'), restored('docs/a.md'), track('docs/b.md'), pin('docs/b.md'), restored('docs/b.md')],
});
fixtures.push({
  name: 'pin-sync-throws-leaves-unpinned',
  steps: [
    w('docs/a.md', 'A'),
    watch('docs'),
    sync({ kind: 'throws' }),
    pin('docs/a.md'),
    restored('docs/a.md'),
    // 던진 뒤 다시 불러도 이미 "고정하지 못함"으로 적혀 있어 다시 시도하지 않는다
    sync({ kind: 'ok' }),
    pin('docs/a.md'),
    restored('docs/a.md'),
    observe(0),
  ],
});
fixtures.push({
  name: 'pin-sync-track-then-throw',
  steps: [w('docs/a.md', 'A'), w('docs/b.md', 'B'), watch('docs'), sync({ kind: 'trackThenThrow', files: ['docs/b.md'] }), pin('docs/a.md'), restored('docs/a.md'), pin('docs/b.md'), restored('docs/b.md'), observe(0)],
});
fixtures.push({
  name: 'pin-missing-file-then-created-then-removed',
  steps: [watch('config'), sync({ kind: 'ok' }), pin('config/new.txt'), restored('config/new.txt'), w('config/new.txt', 'made'), restored('config/new.txt'), { op: 'rm', path: 'config/new.txt' }, restored('config/new.txt')],
});
fixtures.push({
  name: 'pin-irregular-files-never-restore',
  steps: [
    w('docs/a.md', 'A'),
    { op: 'link', path: 'docs/link.md', target: 'a.md' },
    { op: 'mkdir', path: 'docs/dir' },
    { op: 'write', path: 'docs/big.bin', repeat: ['z', 1024 * 1024 + 1] },
    { op: 'write', path: 'docs/limit.bin', repeat: ['q', 1024 * 1024] },
    watch('docs'),
    sync({ kind: 'ok' }),
    pin('docs/link.md'),
    pin('docs/dir'),
    pin('docs/big.bin'),
    pin('docs/limit.bin'),
    restored('docs/link.md', 'docs/dir', 'docs/big.bin', 'docs/limit.bin'),
    { op: 'rm', path: 'docs/link.md' },
    restored('docs/link.md'),
  ],
});
fixtures.push({
  name: 'pin-path-shapes',
  steps: [
    ...['a.md', 'b.md', 'c.md', 'f.md', 'g.md', '한글.md', 'sp ace.md'].map((n) => w(`docs/${n}`, 'orig')),
    w('.env', 'secret'),
    w('docs/.env', 'secret'),
    w('docs/node_modules/x', 'x'),
    watch('docs'),
    sync({ kind: 'ok' }),
    pin('./docs/a.md'),
    pin('docs//b.md'),
    pin('docs/x/../c.md'),
    pin('src/../docs/f.md'),
    pin('docs/./g.md'),
    pin('docs/한글.md'),
    pin('docs/sp ace.md'),
    pin('/abs/docs/h.md'),
    pin('docs\\d.md'),
    pin('docs/e\0.md'),
    pin('docs/../.env'),
    pin('docs/.env'),
    pin('docs/node_modules/x'),
    pin('docs/.ENV'),
    pin('../docs/a.md'),
    pin('docs'),
    pin(''),
    pin('.'),
    ...['docs/a.md', 'docs/b.md', 'docs/c.md', 'docs/f.md', 'docs/g.md', 'docs/한글.md', 'docs/sp ace.md'].map((n) => w(n, 'new')),
    restored('docs/a.md', 'docs/b.md', 'docs/c.md', 'docs/f.md', 'docs/g.md', 'docs/한글.md', 'docs/sp ace.md', './docs/a.md', 'docs//b.md', '', '.', 'docs'),
    ...['docs/a.md', 'docs/b.md', 'docs/c.md', 'docs/f.md', 'docs/g.md', 'docs/한글.md', 'docs/sp ace.md'].map((n) => w(n, 'orig')),
    restored('docs/a.md', 'docs/b.md', 'docs/c.md', 'docs/f.md', 'docs/g.md', 'docs/한글.md', 'docs/sp ace.md', './docs/a.md', 'docs//b.md', '', '.', 'docs', 'docs/.env', '.env'),
    observe(0),
  ],
});
fixtures.push({
  name: 'pin-through-link-parent',
  steps: [w('docs/a.md', 'A'), { op: 'link', path: 'linkdocs', target: 'docs' }, watch('linkdocs', 'docs'), sync({ kind: 'ok' }), pin('linkdocs/a.md'), restored('linkdocs/a.md'), pin('docs/a.md'), restored('linkdocs/a.md', 'docs/a.md')],
});
fixtures.push({
  name: 'pin-rule-shapes',
  steps: [
    w('docs/a.md', 'A'),
    w('docs.bak/b.md', 'B'),
    w('.github/workflows/ci.yml', 'ci'),
    w('app.config.ts', 'cfg'),
    w('app.config.ts.bak', 'cfg'),
    watch('./docs/', '.github/workflows', '.config'),
    sync({ kind: 'ok' }),
    pin('docs/a.md'),
    pin('docs.bak/b.md'),
    pin('.github/workflows/ci.yml'),
    pin('app.config.ts'),
    pin('app.config.ts.bak'),
    restored('docs/a.md', 'docs.bak/b.md', '.github/workflows/ci.yml', 'app.config.ts', 'app.config.ts.bak'),
  ],
});
fixtures.push({
  name: 'pin-then-track-then-restore',
  steps: [w('docs/a.md', 'A'), watch('docs'), sync({ kind: 'ok' }), pin('docs/a.md'), w('docs/a.md', 'B'), track('docs/a.md'), restored('docs/a.md'), w('docs/a.md', 'A'), restored('docs/a.md'), observe(0)],
});
fixtures.push({
  name: 'pin-hangul-and-spaces-in-tracked-names',
  steps: [w('docs/한글 이름.md', 'A'), watch('docs'), sync({ kind: 'track', files: ['docs/한글 이름.md'] }), pin('docs/한글 이름.md'), restored('docs/한글 이름.md'), observe(0)],
});

// ── 실행 ────────────────────────────────────────────────────────────────
function writeBytes(abs: string, step: Extract<Step, { op: 'write' }>): void {
  mkdirSync(path.dirname(abs), { recursive: true });
  if (step.hex !== undefined) writeFileSync(abs, Buffer.from(step.hex, 'hex'));
  else if (step.repeat) writeFileSync(abs, step.repeat[0].repeat(step.repeat[1]));
  else writeFileSync(abs, step.content ?? '');
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Json = Record<string, unknown>;

async function run(fixture: Fixture, tmp: string): Promise<Json[]> {
  const root = path.join(tmp, 'project');
  mkdirSync(root, { recursive: true });
  const ws = new Workspace(root);
  let syncCalls = 0;
  const results: Json[] = [];
  for (const step of fixture.steps) {
    let result: Json = {};
    try {
      switch (step.op) {
        case 'write':
          writeBytes(path.join(root, step.path), step);
          break;
        case 'mkdir':
          mkdirSync(path.join(root, step.path), { recursive: true });
          break;
        case 'rm':
          rmSync(path.join(root, step.path), { recursive: true, force: true });
          break;
        case 'link':
          mkdirSync(path.dirname(path.join(root, step.path)), { recursive: true });
          symlinkSync(step.target, path.join(root, step.path));
          break;
        case 'beginRun':
          if (step.baseline === undefined) ws.beginRun();
          else ws.beginRun(step.baseline);
          break;
        case 'snapshot': {
          const read = ws.snapshotRead(step.file);
          result = { read: read.kind === 'text' ? { kind: 'text', content: read.content } : read.kind === 'irregular' ? { kind: 'irregular', reason: read.reason } : { kind: 'missing' } };
          break;
        }
        case 'watch':
          ws.watchProtectedPaths(step.rules);
          break;
        case 'useOutsideSync': {
          const script = step.sync;
          ws.useOutsideSync(async () => {
            syncCalls += 1;
            if (script.kind === 'throws') throw new Error('동기화 실패');
            if (script.kind === 'change') {
              writeFileSync(path.join(root, script.file), script.content);
              ws.trackExternalChanges([script.file]);
            }
            if (script.kind === 'track' || script.kind === 'trackThenThrow') ws.trackExternalChanges(script.files);
            if (script.kind === 'trackThenThrow') throw new Error('동기화 실패');
          });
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
        case 'observe':
          result = { files: ws.changedFiles(), version: ws.version, since: step.since.map((v) => ws.changedSince(v)) };
          break;
      }
    } catch (error) {
      result = { error: message(error) };
    }
    results.push({ ...result, syncCalls, version: ws.version, changed: ws.changedFiles() });
  }
  return results;
}

const world = realpathSync(mkdtempSync(path.join(tmpdir(), 'wsvec-')));
const out: Array<Fixture & { results: Json[] }> = [];
try {
  for (const [index, fixture] of fixtures.entries()) {
    const tmp = path.join(world, String(index));
    mkdirSync(tmp);
    out.push({ ...fixture, results: await run(fixture, tmp) });
  }
} finally {
  rmSync(world, { recursive: true, force: true });
}
/** 단계마다 한 줄이라 줄 단위로 읽고 비교할 수 있다 */
const lines = (items: unknown[]): string => items.map((item) => `  ${JSON.stringify(item)}`).join(',\n');
const text = `[\n${out.map((f) => ` {"name":${JSON.stringify(f.name)},\n "steps":[\n${lines(f.steps)}\n ],\n "results":[\n${lines(f.results)}\n ]}`).join(',\n')}\n]\n`;
if (text.includes(world) || text.includes(tmpdir())) {
  console.error('벡터에 임시 경로가 들어갔습니다');
  process.exit(1);
}
writeFileSync(OUT, text);
console.log(`${out.length}개 사례, ${out.reduce((n, f) => n + f.results.length, 0)}개 단계 -> ${OUT}`);
