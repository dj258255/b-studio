/**
 * 작업 복사본 변경 읽기 벡터 생성기(H1, #1608, ADR-280). 기대값은 진짜 TS(`CheckpointStore.pendingFiles`·`pendingExcludedFiles`·`pendingFingerprint`·`stagedFingerprints`)가 낸다. 손으로 쓰지 않는다.
 *
 * 사례마다 임시 폴더에 저장소를 만들고 `steps`를 순서대로 돌린 뒤 네 읽기를 부른다. 같은 `steps`를 Rust(tests/engine_pending_files.rs)가 같은 순서로 돌려 같은 값을 내는지 견준다.
 * 상태를 만드는 것은 실제 git 명령과 파일 연산뿐이고(`init`만 각 쪽의 `CheckpointStore.init`/`init_checkpoint`), 사례의 상태는 이 파일의 `steps`에만 있다.
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로는 쓰지 않고(이름은 저장소 안 상대 경로뿐), 시각·inode가 없고, `core.ignorecase`·`core.precomposeunicode`는 사례마다 명시해
 * `git init`이 기계의 파일 시스템을 보고 정하게 두지 않는다. 절대 경로 링크 대상, 대소문자만 다른 이름은 쓰지 않는다. blob id는 내용이 정하는 값이다.
 *
 * Node와 일부러 다른 한 가지: 지문이 링크를 따라가는가. Node의 `pendingFingerprint`는 `readFile`이라 링크 너머의 내용을 읽는다. Rust는 링크를 따라가지 않고
 * `link:<가리키는 곳의 sha256>`으로 적는다(`linkEntries`가 그 파일과 대상). 그 줄만 다르고 나머지 줄은 같아야 한다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-pending-files-vectors.ts
 * 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다. 원격 없음, 진짜 docker·모델·GitHub를 쓰지 않는다. 권한 없는 사용자로 돌려야 한다(읽을 수 없는 파일 사례).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CheckpointStore } from '../../../../packages/agent/src/index';
import { generatedFilePaths } from '../../../../apps/studio/lib/server/project-registry';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'pending-files-vectors.json');

if (process.getuid?.() === 0) {
  console.error('권한 없는 사용자로 돌려야 합니다(읽을 수 없는 파일 사례가 root에서는 읽힙니다)');
  process.exit(1);
}

const world = mkdtempSync(path.join(tmpdir(), 'pfvec-'));
const homeDir = path.join(world, 'home');
mkdirSync(homeDir, { recursive: true });
process.env.HOME = homeDir;
process.env.XDG_CONFIG_HOME = path.join(homeDir, '.config');
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
writeFileSync(path.join(homeDir, '.gitconfig'), '[user]\n\tname = Fixture User\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n');

type Step =
  | { op: 'write'; path: string; content?: string; base64?: string; mode?: string }
  | { op: 'mkdir'; path: string }
  | { op: 'link'; path: string; target: string }
  | { op: 'rm'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'chmod'; path: string; mode: string }
  | { op: 'git'; args: string[] }
  | { op: 'init' };

interface Fixture {
  name: string;
  hasExcluded?: boolean;
  /** 모노레포 하위 폴더(저장소 루트 기준). `b-studio.subdir`로 남는다 */
  subdir?: string;
  steps: Step[];
  stagedFiles?: string[];
}

const w = (p: string, content = '', mode?: string): Step => ({ op: 'write', path: p, content, ...(mode ? { mode } : {}) });
const sh = (...args: string[]): Step => ({ op: 'git', args });

/** 저장소를 만들고 기계에 달린 설정을 고정한다 */
const prelude = (subdir?: string): Step[] => [
  sh('init', '-q', '-b', 'main'),
  sh('config', 'core.ignorecase', 'false'),
  sh('config', 'core.precomposeunicode', 'false'),
  ...(subdir ? [sh('config', 'b-studio.subdir', subdir)] : []),
];

const base: Step[] = [w('README.md', '# demo\n'), w('src/main.ts', 'export const a = 1;\n'), w('src/공백 있는 파일.txt', '한글 이름과 공백\n'), w('keep.txt', 'keep\n'), w('gone.txt', 'gone\n')];
const baseNames = ['README.md', 'src/main.ts', 'src/공백 있는 파일.txt', 'keep.txt', 'gone.txt', 'nope.txt', 'src'];

function many(count: number): Step[] {
  return Array.from({ length: count }, (_, i) => w(`bulk/f${String(i).padStart(3, '0')}.txt`, `file ${i}\n`));
}

const fixtures: Fixture[] = [
  { name: 'clean', steps: [...prelude(), ...base, { op: 'init' }], stagedFiles: baseNames },
  {
    name: 'new-modified-deleted',
    steps: [...prelude(), ...base, { op: 'init' }, w('README.md', '# edited\n'), w('src/new.ts', 'n\n'), { op: 'rm', path: 'gone.txt' }, w('empty.txt', '')],
    stagedFiles: [...baseNames, 'src/new.ts', 'empty.txt'],
  },
  {
    name: 'odd-names',
    steps: [
      ...prelude(),
      ...base,
      { op: 'init' },
      w('src/새 파일 (1).ts', 'a\n'),
      w('quote"name.txt', 'q\n'),
      w("it's.txt", 's\n'),
      w('back\\slash.txt', 'b\n'),
      w('line\nbreak.txt', 'l\n'),
      w('-leading-dash.txt', 'd\n'),
      w('tab\tname.txt', 't\n'),
      w('한글/폴더/깊은 파일.md', 'k\n'),
    ],
    stagedFiles: ['src/새 파일 (1).ts', 'quote"name.txt', "it's.txt", 'back\\slash.txt', 'line\nbreak.txt', '-leading-dash.txt', 'tab\tname.txt', '한글/폴더/깊은 파일.md'],
  },
  {
    // 풀어 쓴(NFD) 한글 이름. 파일 시스템이 이름을 바꾸지 않는 곳(APFS·ext4)에서 git이 낸 바이트와 같은 이름으로 읽어야 한다
    name: 'nfd-name',
    steps: [...prelude(), ...base, { op: 'init' }, w('한글.txt', 'nfd\n'), w('café.txt', 'nfc\n')],
    stagedFiles: ['한글.txt', 'café.txt'],
  },
  {
    name: 'rename-unstaged',
    steps: [...prelude(), ...base, { op: 'init' }, { op: 'rename', from: 'keep.txt', to: 'kept.txt' }],
    stagedFiles: ['keep.txt', 'kept.txt'],
  },
  {
    name: 'rename-staged',
    steps: [...prelude(), ...base, { op: 'init' }, sh('mv', 'keep.txt', 'kept.txt'), sh('mv', 'src/main.ts', 'src/한글 이름.ts')],
    stagedFiles: ['keep.txt', 'kept.txt', 'src/main.ts', 'src/한글 이름.ts'],
  },
  {
    name: 'staged-only',
    steps: [...prelude(), ...base, { op: 'init' }, w('added.txt', 'a\n'), sh('add', 'added.txt'), w('README.md', '# staged\n'), sh('add', 'README.md'), sh('rm', '-q', 'gone.txt')],
    stagedFiles: ['added.txt', 'README.md', 'gone.txt'],
  },
  {
    name: 'staged-and-worktree',
    steps: [...prelude(), ...base, { op: 'init' }, w('README.md', '# staged\n'), sh('add', 'README.md'), w('README.md', '# staged and edited\n')],
    stagedFiles: ['README.md'],
  },
  {
    name: 'ignored-files',
    steps: [...prelude(), ...base, w('.gitignore', 'ignored.txt\ndist/\n*.log\n'), { op: 'init' }, w('ignored.txt', 'i\n'), w('dist/out.js', 'o\n'), w('x.log', 'l\n'), w('visible.txt', 'v\n')],
    stagedFiles: ['ignored.txt', 'dist/out.js', 'visible.txt'],
  },
  {
    name: 'links',
    steps: [
      ...prelude(),
      ...base,
      { op: 'link', path: 'tracked-link', target: 'README.md' },
      { op: 'init' },
      { op: 'link', path: 'link-rel', target: 'README.md' },
      { op: 'link', path: 'link-dangling', target: 'no-such-file' },
      { op: 'link', path: 'link-dir', target: 'src' },
      { op: 'link', path: 'link-up', target: '../outside-the-project.txt' },
      w('README.md', '# changed under the tracked link\n'),
      { op: 'rm', path: 'tracked-link' },
      { op: 'link', path: 'tracked-link', target: 'keep.txt' },
    ],
    stagedFiles: ['link-rel', 'link-dangling', 'link-dir', 'link-up', 'tracked-link', 'README.md', 'src'],
  },
  {
    // 부모 폴더가 링크로 바뀐 경우: git은 폴더를 링크로 바뀐 것으로 본다
    name: 'parent-became-link',
    steps: [...prelude(), ...base, w('lib/a.txt', 'a\n'), { op: 'init' }, { op: 'rm', path: 'lib' }, { op: 'link', path: 'lib', target: 'src' }],
    stagedFiles: ['lib/a.txt', 'lib'],
  },
  { name: 'nested-repo', steps: [...prelude(), ...base, { op: 'init' }, w('inner/a.txt', 'a\n'), w('inner/.git/HEAD', 'ref: refs/heads/main\n')], stagedFiles: ['README.md'] },
  {
    name: 'hidden-index-skip-worktree-modified',
    steps: [...prelude(), ...base, { op: 'init' }, sh('update-index', '--skip-worktree', 'README.md'), w('README.md', '# hidden edit\n')],
    stagedFiles: ['README.md'],
  },
  {
    name: 'hidden-index-skip-worktree-clean',
    steps: [...prelude(), ...base, { op: 'init' }, sh('update-index', '--skip-worktree', 'README.md'), w('other.txt', 'o\n')],
    stagedFiles: ['README.md', 'other.txt'],
  },
  {
    name: 'hidden-index-assume-unchanged-modified',
    steps: [...prelude(), ...base, { op: 'init' }, sh('update-index', '--assume-unchanged', 'keep.txt'), w('keep.txt', 'edited behind the flag\n')],
    stagedFiles: ['keep.txt'],
  },
  {
    name: 'hidden-index-deleted',
    steps: [...prelude(), ...base, { op: 'init' }, sh('update-index', '--skip-worktree', 'gone.txt'), { op: 'rm', path: 'gone.txt' }],
    stagedFiles: ['gone.txt'],
  },
  {
    name: 'hidden-index-staged-then-flagged',
    steps: [...prelude(), ...base, { op: 'init' }, w('keep.txt', 'staged\n'), sh('add', 'keep.txt'), sh('update-index', '--assume-unchanged', 'keep.txt'), w('keep.txt', 'keep\n')],
    stagedFiles: ['keep.txt'],
  },
  {
    name: 'monorepo-subdir',
    subdir: 'apps/web',
    steps: [
      ...prelude('apps/web'),
      w('apps/web/index.ts', 'w\n'),
      w('apps/web/한글 폴더/a.ts', 'a\n'),
      w('apps/api/main.ts', 'api\n'),
      w('shared/lib.ts', 'lib\n'),
      { op: 'init' },
      w('apps/web/index.ts', 'w2\n'),
      w('apps/web/new.ts', 'n\n'),
      w('apps/api/main.ts', 'api2\n'),
      w('shared/new.ts', 's\n'),
      { op: 'rm', path: 'apps/web/한글 폴더/a.ts' },
    ],
    stagedFiles: ['index.ts', 'new.ts', '한글 폴더/a.ts', 'nope.ts'],
  },
  {
    name: 'excluded-generated-files',
    hasExcluded: true,
    steps: [
      ...prelude(),
      ...base,
      w('studio.yaml', 'name: demo\n'),
      w('compose.b-studio.yaml', 'services: {}\n'),
      w('web/Dockerfile.b-studio', 'FROM busybox:1.37\n'),
      w('.git/info/exclude', '/studio.yaml\n/compose.b-studio.yaml\nDockerfile.b-studio\n'),
      { op: 'init' },
      w('studio.yaml', 'name: changed\n'),
      { op: 'rm', path: 'compose.b-studio.yaml' },
      w('web/Dockerfile.b-studio', 'FROM busybox:1.37\nRUN true\n'),
      w('README.md', '# edited\n'),
    ],
    stagedFiles: ['studio.yaml', 'compose.b-studio.yaml'],
  },
  {
    name: 'excluded-new-generated-file',
    hasExcluded: true,
    steps: [...prelude(), ...base, w('.git/info/exclude', '/studio.yaml\nDockerfile.b-studio\n'), { op: 'init' }, w('studio.yaml', 'name: new\n'), w('svc/Dockerfile.b-studio', 'FROM busybox:1.37\n')],
    stagedFiles: ['studio.yaml'],
  },
  {
    name: 'excluded-unchanged',
    hasExcluded: true,
    steps: [...prelude(), ...base, w('studio.yaml', 'name: demo\n'), w('.git/info/exclude', '/studio.yaml\n'), { op: 'init' }, w('README.md', '# edited\n')],
    stagedFiles: ['studio.yaml'],
  },
  {
    name: 'excluded-without-provider',
    hasExcluded: false,
    steps: [...prelude(), ...base, w('studio.yaml', 'name: demo\n'), w('.git/info/exclude', '/studio.yaml\n'), { op: 'init' }, w('studio.yaml', 'name: changed\n')],
    stagedFiles: ['studio.yaml'],
  },
  {
    // 기존 동작을 고정한다: HEAD의 생성 파일 스냅샷이 없으면 그 시점을 모르므로 견주지 않는다(체크포인트의 `excludedDiff`와 같은 규칙). 이번 조각이 바꾸지 않았다
    name: 'excluded-without-snapshot',
    hasExcluded: true,
    steps: [...prelude(), ...base, w('studio.yaml', 'name: demo\n'), w('.git/info/exclude', '/studio.yaml\n'), { op: 'init' }, { op: 'rm', path: '.git/b-studio/excluded' }, w('studio.yaml', 'name: changed\n')],
    stagedFiles: ['studio.yaml'],
  },
  {
    name: 'unreadable-file',
    steps: [...prelude(), ...base, { op: 'init' }, w('secret.txt', 's\n'), { op: 'chmod', path: 'secret.txt', mode: '000' }, w('README.md', '# edited\n')],
    stagedFiles: ['secret.txt', 'README.md'],
  },
  {
    name: 'unreadable-tracked-file',
    steps: [...prelude(), ...base, { op: 'init' }, { op: 'chmod', path: 'keep.txt', mode: '000' }],
    stagedFiles: ['keep.txt'],
  },
  {
    name: 'line-endings-attributes',
    steps: [...prelude(), ...base, w('.gitattributes', '*.crlf.txt text eol=lf\n*.bin binary\n'), { op: 'init' }, { op: 'write', path: 'a.crlf.txt', base64: Buffer.from('a\r\nb\r\n').toString('base64') }, { op: 'write', path: 'x.bin', base64: Buffer.from([0, 1, 2, 255, 254]).toString('base64') }],
    stagedFiles: ['a.crlf.txt', 'x.bin'],
  },
  {
    name: 'dangerous-config',
    steps: [...prelude(), ...base, { op: 'init' }, w('README.md', '# edited\n'), sh('config', 'filter.evil.clean', 'sh -c "exit 0"')],
    stagedFiles: ['README.md'],
  },
  {
    name: 'dangerous-info-attributes',
    steps: [...prelude(), ...base, { op: 'init' }, w('README.md', '# edited\n'), w('.git/info/attributes', '*.md filter=evil\n')],
    stagedFiles: ['README.md'],
  },
  { name: 'many-files', steps: [...prelude(), ...base, { op: 'init' }, ...many(205)], stagedFiles: Array.from({ length: 205 }, (_, i) => `bulk/f${String(i).padStart(3, '0')}.txt`) },
  { name: 'duplicate-staged-names', steps: [...prelude(), ...base, { op: 'init' }, w('README.md', '# edited\n')], stagedFiles: ['README.md', 'README.md', 'keep.txt', 'keep.txt', 'nope.txt', 'nope.txt'] },
  { name: 'empty-staged-list', steps: [...prelude(), ...base, { op: 'init' }], stagedFiles: [] },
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
      // 쓰기 권한이 없어진 파일을 다시 쓰는 사례가 없도록 먼저 지운다
      rmSync(at(step.path), { force: true });
      writeFileSync(at(step.path), step.base64 !== undefined ? Buffer.from(step.base64, 'base64') : (step.content ?? ''));
      if (step.mode) chmodSync(at(step.path), parseInt(step.mode, 8));
      break;
    }
    case 'mkdir':
      mkdirSync(at(step.path), { recursive: true });
      break;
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
  const store = new CheckpointStore(root, fixture.hasExcluded ? { excludedFiles: (projectRoot) => generatedFilePaths(projectRoot) } : {});
  for (const step of fixture.steps) await apply(root, store, step);
  const files = await outcome(() => store.pendingFiles());
  const excluded = await outcome(() => store.pendingExcludedFiles());
  const fingerprint = await outcome(() => store.pendingFingerprint());
  const staged = await outcome(async () => [...(await store.stagedFingerprints(fixture.stagedFiles ?? [])).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  // Node가 링크를 따라가 읽은 줄: Rust는 링크를 따라가지 않으므로 이 줄만 다르다
  const linkEntries: { file: string; target: string; sha256: string }[] = [];
  if (fingerprint.ok) {
    const projectRoot = path.join(root, fixture.subdir ?? '');
    for (const line of String(fingerprint.value).split('\n')) {
      const file = line.slice(0, line.lastIndexOf(' '));
      const info = file ? (() => { try { return lstatSync(path.join(projectRoot, file)); } catch { return undefined; } })() : undefined;
      if (info?.isSymbolicLink()) {
        const target = readlinkSync(path.join(projectRoot, file));
        linkEntries.push({ file, target, sha256: createHash('sha256').update(target).digest('hex') });
      }
    }
  }
  cases.push({ name: fixture.name, hasExcluded: fixture.hasExcluded ?? false, steps: fixture.steps, stagedFiles: fixture.stagedFiles ?? [], expected: { files, excluded, fingerprint, staged }, linkEntries });
  // 읽을 수 없는 파일을 지울 수 있게
  try {
    execFileSync('chmod', ['-R', 'u+rwX', root]);
  } catch {
    // 정리는 최선
  }
}
rmSync(world, { recursive: true, force: true });
writeFileSync(OUT, `${JSON.stringify({ generator: 'gen-pending-files-vectors.ts', cases }, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${OUT}`);
