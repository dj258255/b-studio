/**
 * 체크포인트 변경 읽기 셋 벡터 생성기(H4f, ADR-289). 기대값은 진짜 TS(`CheckpointStore.pendingTestChanges`·`CheckpointStore.pendingChanges`·`baselineFromCheckpoints(...).load()`)가 낸다. 손으로 쓰지 않는다.
 *
 * 사례마다 임시 폴더에 저장소를 만들고 `steps`를 순서대로 돌린 뒤 세 읽기를 부른다. 같은 `steps`를 Rust(tests/checkpoint_changes_vectors.rs)가 같은 순서로 돌려 같은 값을 내는지 견준다.
 * 상태를 만드는 것은 실제 git 명령과 파일 연산뿐이고(`init`만 각 쪽의 `CheckpointStore.init`/`init_checkpoint`), 사례의 상태는 이 파일의 `steps`에만 있다.
 * 변경 전 기준(`baselineFromCheckpoints`)이 받는 체크포인트 sha는 사례의 `baselineRef`로 정한다(`head`·`first`·`none`·`bogus`). sha 값은 벡터에 넣지 않는다.
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로는 쓰지 않고(이름은 저장소 안 상대 경로뿐), 시각·inode·sha가 없고, `core.ignorecase`·`core.precomposeunicode`는 사례마다 명시해 `git init`이
 * 기계의 파일 시스템을 보고 정하게 두지 않는다. 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다. 오류의 글은 비교하지 않고 사례의 `messageHas`(오류에 들어야 하는 글)만 쓴다.
 *
 * Node와 일부러 다른 것(Rust가 따로 시험한다): `pendingChanges`의 순서(Node는 `localeCompare`라 기계의 ICU에 달렸다. 비교는 정렬한 뒤), 위험한 저장소 설정에서 `pendingChanges`(Node는 설정을 보지 않는다).
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-checkpoint-changes-vectors.ts
 * 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다. 원격 없음, 진짜 docker·모델·GitHub를 쓰지 않는다. 권한 없는 사용자로 돌려야 한다(읽을 수 없는 파일 사례).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { baselineFromCheckpoints, CheckpointStore } from '../../../../packages/agent/src/index';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'checkpoint-changes-vectors.json');

if (process.getuid?.() === 0) {
  console.error('권한 없는 사용자로 돌려야 합니다(읽을 수 없는 파일 사례가 root에서는 읽힙니다)');
  process.exit(1);
}

const world = mkdtempSync(path.join(tmpdir(), 'ccvec-'));
const homeDir = path.join(world, 'home');
mkdirSync(homeDir, { recursive: true });
process.env.HOME = homeDir;
process.env.XDG_CONFIG_HOME = path.join(homeDir, '.config');
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
writeFileSync(path.join(homeDir, '.gitconfig'), '[user]\n\tname = Fixture User\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n');

type Step =
  | { op: 'write'; path: string; content?: string; base64?: string; mode?: string }
  | { op: 'link'; path: string; target: string }
  | { op: 'rm'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'chmod'; path: string; mode: string }
  | { op: 'git'; args: string[] }
  | { op: 'init' };

type BaselineRef = 'head' | 'first' | 'none' | 'bogus';

interface Fixture {
  name: string;
  /** 생성 파일 제공자가 돌려주는 목록(저장소 안 상대 경로). 주면 제공자가 있는 저장소다 */
  excluded?: string[];
  /** 모노레포 하위 폴더(저장소 루트 기준). `b-studio.subdir`로 남는다 */
  subdir?: string;
  steps: Step[];
  baselineRef?: BaselineRef;
  /** 세 읽기 가운데 오류여야 하는 것의 글에 들어야 하는 글(기계에 달린 글은 비교하지 않는다) */
  messageHas?: string;
}

const w = (p: string, content = '', mode?: string): Step => ({ op: 'write', path: p, content, ...(mode ? { mode } : {}) });
const sh = (...args: string[]): Step => ({ op: 'git', args });
const commitAll = (message: string): Step[] => [sh('add', '-A'), sh('commit', '-q', '-m', message)];

/** 저장소를 만들고 기계에 달린 설정을 고정한다 */
const prelude = (subdir?: string): Step[] => [
  sh('init', '-q', '-b', 'main'),
  sh('config', 'core.ignorecase', 'false'),
  sh('config', 'core.precomposeunicode', 'false'),
  ...(subdir ? [sh('config', 'b-studio.subdir', subdir)] : []),
];

const TEST_BODY = "import { it, expect } from 'vitest';\nit('a', () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n";
const base: Step[] = [
  w('README.md', '# demo\n'),
  w('src/main.ts', 'export const a = 1;\n'),
  w('src/util.ts', 'export const u = 1;\n'),
  w('src/app.test.ts', TEST_BODY),
  w('src/한글 테스트.test.ts', TEST_BODY),
  w('src/lib.rs', 'pub fn a() {}\n\n#[test]\nfn t() {}\n'),
  w('tests/helper_test.py', 'def test_a():\n    assert 1 == 1\n'),
  w('package.json', '{\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n'),
  w('vitest.config.ts', "export default {\n  test: {\n    include: [\n      'src/**/*.test.ts',\n    ],\n  },\n};\n"),
  w('keep.txt', 'keep\n'),
  w('run.sh', '#!/bin/sh\necho hi\n', '755'),
  w('bin.dat', ''),
];

function many(count: number, dir: string, suffix: string): Step[] {
  return Array.from({ length: count }, (_, i) => w(`${dir}/f${String(i).padStart(3, '0')}${suffix}`, `export const n = ${i};\n`));
}

const pre = (extra: Step[] = [], subdir?: string): Step[] => [...prelude(subdir), ...base, { op: 'init' }, ...extra];

const fixtures: Fixture[] = [
  { name: 'clean', steps: pre() },
  { name: 'test-added', steps: pre([w('src/new.test.ts', "import { it, expect } from 'vitest';\nit('n', () => { expect(1).toBe(1); });\n")]) },
  { name: 'test-added-with-skip', steps: pre([w('src/skipped.test.ts', "it.skip('x', () => {});\nit('y', () => { expect(1).toBe(1); });\n")]) },
  { name: 'test-modified-skip-and-fewer-assertions', steps: pre([w('src/app.test.ts', "import { it, expect } from 'vitest';\nit.skip('a', () => {\n  expect(1).toBe(1);\n});\n")]) },
  { name: 'test-modified-more-assertions', steps: pre([w('src/app.test.ts', `${TEST_BODY}it('b', () => { expect(3).toBe(3); });\n`)]) },
  { name: 'test-deleted', steps: pre([{ op: 'rm', path: 'src/app.test.ts' }]) },
  { name: 'test-deleted-nonascii', steps: pre([{ op: 'rm', path: 'src/한글 테스트.test.ts' }]) },
  { name: 'test-renamed-to-non-test-unstaged', steps: pre([{ op: 'rename', from: 'src/app.test.ts', to: 'src/app.moved.ts' }]) },
  { name: 'test-renamed-to-test-unstaged', steps: pre([{ op: 'rename', from: 'src/app.test.ts', to: 'src/app2.test.ts' }]) },
  { name: 'test-renamed-staged', steps: pre([sh('mv', 'src/app.test.ts', 'src/moved.ts'), sh('mv', 'src/한글 테스트.test.ts', 'src/한글 이동.test.ts')]) },
  { name: 'test-renamed-with-skip', steps: pre([{ op: 'rename', from: 'src/app.test.ts', to: 'src/app3.test.ts' }, w('src/app3.test.ts', `${TEST_BODY}it.skip('z', () => {});\n`)]) },
  { name: 'non-test-changes', steps: pre([w('src/util.ts', 'export const u = 2;\n'), w('README.md', '# changed\n'), w('src/extra.ts', 'x\n'), { op: 'rm', path: 'keep.txt' }]) },
  { name: 'rust-ignore-added', steps: pre([w('src/lib.rs', 'pub fn a() {}\n\n#[test]\n#[ignore]\nfn t() {}\n')]) },
  { name: 'python-test-skip', steps: pre([w('tests/helper_test.py', 'import pytest\n\n@pytest.mark.skip\ndef test_a():\n    pass\n')]) },
  { name: 'odd-names', steps: pre([w('src/새 테스트.test.ts', "it('a', () => { expect(1).toBe(1); });\n"), w('quote"name.test.ts', 'it.skip("q", () => {});\n'), w("it's.test.ts", 'x\n'), w('back\\slash.test.ts', 'y\n'), w('-dash.test.ts', 'z\n'), w('한글/폴더/깊은 파일.test.ts', 'it.skip("k", () => {});\n')]) },
  { name: 'odd-name-newline', steps: pre([w('line\nbreak.test.ts', 'it.skip("l", () => {});\n')]) },
  { name: 'executable-and-mode', steps: pre([w('run.sh', '#!/bin/sh\necho changed\n', '755'), { op: 'chmod', path: 'keep.txt', mode: '755' }]) },
  { name: 'binary-content', steps: pre([{ op: 'write', path: 'bin.dat', base64: Buffer.from([0, 1, 2, 255, 254]).toString('base64') }]) },
  {
    name: 'test-became-link',
    steps: pre([{ op: 'rm', path: 'src/app.test.ts' }, { op: 'link', path: 'src/app.test.ts', target: 'main.ts' }]),
  },
  { name: 'new-links', steps: pre([{ op: 'link', path: 'src/linked.test.ts', target: 'main.ts' }, { op: 'link', path: 'dangling.test.ts', target: 'no-such-file' }, { op: 'link', path: 'outside.test.ts', target: '../outside-the-project.txt' }]) },
  {
    // 추적하는 링크가 바뀐다: 변경 전 기준은 링크라서 만들 수 없다
    name: 'tracked-link-changed',
    steps: [...prelude(), ...base, { op: 'link', path: 'tracked-link', target: 'README.md' }, { op: 'init' }, { op: 'rm', path: 'tracked-link' }, { op: 'link', path: 'tracked-link', target: 'keep.txt' }],
  },
  { name: 'tracked-link-untouched', steps: [...prelude(), ...base, { op: 'link', path: 'tracked-link', target: 'README.md' }, { op: 'init' }, w('src/util.ts', 'export const u = 3;\n')] },
  { name: 'parent-became-link', steps: [...prelude(), ...base, w('lib/a.test.ts', TEST_BODY), { op: 'init' }, { op: 'rm', path: 'lib' }, { op: 'link', path: 'lib', target: 'src' }] },
  { name: 'nested-repo', messageHas: '저장소', steps: pre([w('inner/a.txt', 'a\n'), w('inner/.git/HEAD', 'ref: refs/heads/main\n')]) },
  // 숨은 인덱스 표시: 표시 뒤의 변경을 Node의 시험 변경 읽기는 새 인덱스로 읽는다(보고), 목록·변경 전 기준은 오류다
  { name: 'hidden-skip-worktree-test-deleted', messageHas: '인덱스 표시', steps: pre([sh('update-index', '--skip-worktree', 'src/app.test.ts'), { op: 'rm', path: 'src/app.test.ts' }]) },
  { name: 'hidden-skip-worktree-test-skip-added', messageHas: '인덱스 표시', steps: pre([sh('update-index', '--skip-worktree', 'src/app.test.ts'), w('src/app.test.ts', `${TEST_BODY}it.skip('s', () => {});\n`)]) },
  { name: 'hidden-assume-unchanged-test-edited', messageHas: '인덱스 표시', steps: pre([sh('update-index', '--assume-unchanged', 'src/app.test.ts'), w('src/app.test.ts', "it.skip('only', () => {});\n")]) },
  { name: 'hidden-flag-clean', steps: pre([sh('update-index', '--skip-worktree', 'src/app.test.ts'), w('src/new.test.ts', "it('n', () => { expect(1).toBe(1); });\n")]) },
  { name: 'hidden-stat-cache-restored', steps: pre([w('keep.txt', 'kEEp\n'), w('keep.txt', 'keep\n'), w('src/new.test.ts', "it.skip('n', () => {});\n")]) },
  {
    // 진짜 인덱스에는 있고 HEAD에는 없는 경로(`git add -f`로 올린 무시 대상 파일)
    name: 'staged-ignored-test-file',
    steps: pre([w('.gitignore', 'ignored.test.ts\n'), w('ignored.test.ts', "it.skip('i', () => {});\n"), sh('add', '-f', 'ignored.test.ts')]),
  },
  { name: 'staged-ignored-then-deleted', steps: pre([w('.gitignore', 'ignored.test.ts\n'), w('ignored.test.ts', "it.skip('i', () => {});\n"), sh('add', '-f', 'ignored.test.ts'), { op: 'rm', path: 'ignored.test.ts' }]) },
  { name: 'staged-only-and-worktree-edit', steps: pre([w('added.test.ts', "it('a', () => { expect(1).toBe(1); });\n"), sh('add', 'added.test.ts'), w('added.test.ts', "it.skip('a', () => {});\n")]) },
  { name: 'staged-delete-test', steps: pre([sh('rm', '-q', 'src/app.test.ts')]) },
  { name: 'ignored-untracked-test-file', steps: pre([w('.gitignore', 'ignored.test.ts\n'), w('ignored.test.ts', "it.skip('i', () => {});\n")]) },
  {
    name: 'config-js-array-line-added',
    steps: pre([w('vitest.config.ts', "export default {\n  test: {\n    include: [\n      'src/**/*.test.ts',\n    ],\n    exclude: [\n      'src/legacy/**',\n    ],\n  },\n};\n")]),
  },
  { name: 'config-package-script-weakened', steps: pre([w('package.json', '{\n  "scripts": {\n    "test": "echo skipped"\n  }\n}\n')]) },
  { name: 'config-package-new', steps: [...prelude(), w('README.md', '# demo\n'), { op: 'init' }, w('package.json', '{\n  "scripts": {\n    "test": "vitest --passWithNoTests"\n  }\n}\n')] },
  { name: 'config-python', steps: pre([w('pytest.ini', '[pytest]\naddopts = --deselect tests/helper_test.py\n'), w('conftest.py', 'import pytest\n\n@pytest.mark.skip\ndef test_x():\n    pass\n')]) },
  {
    name: 'monorepo-subdir',
    subdir: 'apps/web',
    steps: [
      ...prelude('apps/web'),
      w('apps/web/index.ts', 'w\n'),
      w('apps/web/index.test.ts', TEST_BODY),
      w('apps/web/한글 폴더/a.test.ts', TEST_BODY),
      w('apps/web/package.json', '{"scripts":{"test":"vitest run"}}\n'),
      w('apps/api/main.ts', 'api\n'),
      w('apps/api/main.test.ts', TEST_BODY),
      w('shared/lib.ts', 'lib\n'),
      { op: 'init' },
      w('apps/web/index.ts', 'w2\n'),
      w('apps/web/new.test.ts', "it.skip('n', () => {});\n"),
      w('apps/web/package.json', '{"scripts":{"test":"echo no"}}\n'),
      w('apps/api/main.test.ts', "it.skip('api', () => {});\n"),
      w('shared/new.ts', 's\n'),
      { op: 'rm', path: 'apps/web/한글 폴더/a.test.ts' },
      { op: 'rm', path: 'apps/web/index.test.ts' },
    ],
  },
  { name: 'monorepo-subdir-rename', subdir: 'apps/web', steps: [...prelude('apps/web'), w('apps/web/a.test.ts', TEST_BODY), w('apps/web/keep.ts', 'k\n'), { op: 'init' }, sh('mv', 'apps/web/a.test.ts', 'apps/web/b.ts')] },
  {
    name: 'excluded-changed',
    excluded: ['studio.yaml', 'compose.b-studio.yaml'],
    steps: [...prelude(), ...base, w('studio.yaml', 'name: demo\n'), w('compose.b-studio.yaml', 'services: {}\n'), w('.git/info/exclude', '/studio.yaml\n/compose.b-studio.yaml\n'), { op: 'init' }, w('studio.yaml', 'name: changed\n'), w('src/util.ts', 'export const u = 4;\n')],
  },
  { name: 'excluded-unchanged', excluded: ['studio.yaml'], steps: [...prelude(), ...base, w('studio.yaml', 'name: demo\n'), w('.git/info/exclude', '/studio.yaml\n'), { op: 'init' }, w('src/util.ts', 'export const u = 5;\n')] },
  { name: 'excluded-changed-without-provider', steps: [...prelude(), ...base, w('studio.yaml', 'name: demo\n'), w('.git/info/exclude', '/studio.yaml\n'), { op: 'init' }, w('studio.yaml', 'name: changed\n')] },
  // 체크포인트 여럿과 없음
  { name: 'two-commits-head', baselineRef: 'head', steps: pre([w('src/util.ts', 'export const u = 6;\n'), ...commitAll('두 번째'), w('src/util.ts', 'export const u = 7;\n'), w('src/second.test.ts', "it.skip('s', () => {});\n")]) },
  { name: 'two-commits-first', baselineRef: 'first', steps: pre([w('src/util.ts', 'export const u = 6;\n'), ...commitAll('두 번째'), w('src/util.ts', 'export const u = 7;\n')]) },
  { name: 'two-commits-test-deleted-in-second', baselineRef: 'head', steps: pre([{ op: 'rm', path: 'src/app.test.ts' }, ...commitAll('시험을 지움'), { op: 'rm', path: 'src/한글 테스트.test.ts' }]) },
  { name: 'baseline-none', baselineRef: 'none', steps: pre([w('src/util.ts', 'export const u = 8;\n')]) },
  { name: 'baseline-bogus-sha', baselineRef: 'bogus', steps: pre([w('src/util.ts', 'export const u = 9;\n')]) },
  { name: 'baseline-bogus-sha-clean', baselineRef: 'bogus', steps: pre() },
  { name: 'no-commit-yet', steps: [...prelude(), w('README.md', '# demo\n')], baselineRef: 'bogus' },
  // 개수 상한
  { name: 'many-tests-300', steps: pre(many(300, 'bulk', '.test.ts')) },
  { name: 'many-tests-301', messageHas: '너무 많습니다', steps: pre(many(301, 'bulk', '.test.ts')) },
  { name: 'many-changes-200', steps: pre(many(200, 'bulk', '.txt')) },
  { name: 'many-changes-201', steps: pre(many(201, 'bulk', '.txt')) },
  { name: 'unreadable-test-file', steps: pre([w('secret.test.ts', 'it.skip("s", () => {});\n'), { op: 'chmod', path: 'secret.test.ts', mode: '000' }]) },
  { name: 'dangerous-config', messageHas: 'Git 설정', steps: pre([w('src/util.ts', 'export const u = 10;\n'), sh('config', 'filter.evil.clean', 'sh -c "exit 0"')]) },
  { name: 'dangerous-info-attributes', messageHas: 'Git 설정', steps: pre([w('src/util.ts', 'export const u = 11;\n'), w('.git/info/attributes', '*.ts filter=evil\n')]) },
  { name: 'gitattributes-binary-test', steps: pre([w('.gitattributes', '*.test.ts -diff\n'), w('src/app.test.ts', "it.skip('hidden by -diff', () => {});\n")]) },
  { name: 'gitattributes-eol', steps: pre([w('.gitattributes', '*.crlf.txt text eol=lf\n'), { op: 'write', path: 'a.crlf.txt', base64: Buffer.from('a\r\nb\r\n').toString('base64') }, w('src/crlf.test.ts', "it.skip('crlf', () => {});\r\n")]) },
  { name: 'empty-file-test', steps: pre([w('src/empty.test.ts', ''), w('empty.txt', '')]) },
  { name: 'test-in-tests-dir', steps: pre([w('tests/helper.ts', "it.skip('h', () => {});\n"), w('test/unit/a.ts', 'x\n'), w('src/__tests__/b.js', "describe.skip('b', () => {});\n")]) },
];

// ── 세계 만들기 ──────────────────────────────────────────────────────
function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: homeDir, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function apply(root: string, store: CheckpointStore, step: Step): Promise<void> {
  const at = (relative: string): string => path.join(root, relative);
  switch (step.op) {
    case 'write': {
      mkdirSync(path.dirname(at(step.path)), { recursive: true });
      rmSync(at(step.path), { force: true });
      writeFileSync(at(step.path), step.base64 !== undefined ? Buffer.from(step.base64, 'base64') : (step.content ?? ''));
      if (step.mode) chmodSync(at(step.path), parseInt(step.mode, 8));
      break;
    }
    case 'link':
      mkdirSync(path.dirname(at(step.path)), { recursive: true });
      symlinkSync(step.target, at(step.path));
      break;
    case 'rm':
      rmSync(at(step.path), { recursive: true, force: true });
      break;
    case 'rename':
      renameSync(at(step.from), at(step.to));
      break;
    case 'chmod':
      chmodSync(at(step.path), parseInt(step.mode, 8));
      break;
    case 'git':
      git(root, step.args);
      break;
    case 'init':
      await store.init('세션 시작');
      break;
  }
}

type Outcome = { ok: true; value: unknown } | { ok: false; message: string };
async function outcome(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

const cases: unknown[] = [];
for (const fixture of fixtures) {
  const root = path.join(world, fixture.name);
  mkdirSync(root, { recursive: true });
  const excluded = fixture.excluded;
  const store = new CheckpointStore(root, excluded ? { excludedFiles: async () => new Set(excluded) } : {});
  for (const step of fixture.steps) await apply(root, store, step);
  const ref = fixture.baselineRef ?? 'head';
  let sha: string | undefined;
  try {
    if (ref === 'head') sha = git(root, ['rev-parse', 'HEAD']).trim();
    else if (ref === 'first') sha = git(root, ['rev-list', '--max-parents=0', 'HEAD']).trim().split('\n')[0];
    else if (ref === 'bogus') sha = '0123456789abcdef0123456789abcdef01234567';
  } catch {
    // 커밋이 없는 저장소: sha가 없다
  }
  const testChanges = await outcome(() => store.pendingTestChanges());
  const pendingChanges = await outcome(() => store.pendingChanges());
  const baseline = await baselineFromCheckpoints(store, () => sha).load();
  const baselineValue =
    baseline.kind === 'ok'
      ? { kind: 'ok', files: baseline.files.map((file) => ({ path: file.path, content: file.content === null ? null : file.content.toString('base64'), executable: file.executable })) }
      : baseline;
  cases.push({ name: fixture.name, hasExcluded: excluded !== undefined, excluded: excluded ?? [], baselineRef: ref, messageHas: fixture.messageHas ?? null, steps: fixture.steps, expected: { testChanges, pendingChanges, baseline: baselineValue } });
  try {
    execFileSync('chmod', ['-R', 'u+rwX', root]);
  } catch {
    // 정리는 최선
  }
}
rmSync(world, { recursive: true, force: true });
writeFileSync(OUT, `${JSON.stringify({ generator: 'gen-checkpoint-changes-vectors.ts', cases }, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${OUT}`);
