/**
 * 되돌리기 합성(`restore_remembered_head_with_sidecar`, H6a-1, ADR-297) 벡터 생성기. 기대값은 진짜 TS(`CheckpointStore.restoreRememberedHead`)가 낸다. 손으로 쓰지 않는다.
 *
 * 사례마다 임시 폴더에 저장소를 만들고 `steps`를 순서대로 돌린 뒤 `restoreRememberedHead`를 부르고, 결과 `{files, patch, backup}`와 그 뒤의 상태(백업 폴더의 파일 목록과 내용, 작업 폴더, 브랜치, HEAD)를 적는다.
 * 같은 `steps`를 Rust(tests/restore_sidecar_vectors.rs)가 같은 순서로 돌려 같은 값을 내는지 견준다. 상태를 만드는 것은 실제 git 명령과 파일 연산뿐이고(`init`만 각 쪽의 `CheckpointStore.init`/`init_checkpoint`),
 * 기억한 체크포인트는 사례의 `mark`(그때의 HEAD에 붙인 이름)로 가리킨다. sha 값은 벡터에 넣지 않는다.
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로·시각·sha·inode는 없고(백업 id와 만든 시각은 지운다), `core.ignorecase`·`core.precomposeunicode`는 사례마다 명시한다. 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다.
 * Node와 일부러 다른 것(Rust가 따로 시험한다): 위험한 저장소 설정에서 되돌리기가 멈추는 것(트러블슈팅 195), 백업이 실패하면 되돌리지 않는 것의 오류 글.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-restore-sidecar-vectors.ts
 * 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다. 원격 없음, 진짜 docker·모델·GitHub를 쓰지 않는다.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointStore } from '../../../../packages/agent/src/index';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'restore-sidecar-vectors.json');

const world = mkdtempSync(path.join(tmpdir(), 'rsvec-'));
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
  | { op: 'chmod'; path: string; mode: string }
  | { op: 'git'; args: string[] }
  | { op: 'init' }
  /** 지금 HEAD에 이름을 붙인다(sha는 기계에 달려 벡터에 넣지 않는다) */
  | { op: 'mark'; name: string };

interface Fixture {
  name: string;
  /** 생성 파일 제공자가 돌려주는 목록(저장소 안 상대 경로). 주면 제공자가 있는 저장소다 */
  excluded?: string[];
  steps: Step[];
  /** 기억한 상태: 브랜치와 체크포인트(`mark` 이름) */
  remember: { branch: string; mark: string };
}

const w = (p: string, content = '', mode?: string): Step => ({ op: 'write', path: p, content, ...(mode ? { mode } : {}) });
const sh = (...args: string[]): Step => ({ op: 'git', args });
const prelude = (subdir?: string): Step[] => [
  sh('init', '-q', '-b', 'main'),
  sh('config', 'core.ignorecase', 'false'),
  sh('config', 'core.precomposeunicode', 'false'),
  ...(subdir ? [sh('config', 'b-studio.subdir', subdir)] : []),
];
const base: Step[] = [
  w('README.md', '# demo\n'),
  w('src/main.ts', 'export const a = 1;\n'),
  w('src/한글 파일.ts', 'export const k = 1;\n'),
  w('run.sh', '#!/bin/sh\necho hi\n', '755'),
  { op: 'write', path: 'bin.dat', base64: Buffer.from([0, 1, 2, 255, 254]).toString('base64') },
];
const exclude = (...names: string[]): Step => w('.git/info/exclude', names.map((name) => `/${name}\n`).join(''));
const start = (extra: Step[] = []): Step[] => [...prelude(), ...base, ...extra, { op: 'init' }, { op: 'mark', name: 'cp' }];

const fixtures: Fixture[] = [
  { name: 'clean-head', steps: start(), remember: { branch: 'main', mark: 'cp' } },
  {
    name: 'dirty-tracked-and-untracked',
    steps: [...start(), w('src/main.ts', 'export const a = 2;\n'), w('new.txt', 'new\n'), { op: 'rm', path: 'README.md' }, w('deep/dir/x.ts', 'x\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'terminal-committed-on-same-branch',
    steps: [...start(), w('src/main.ts', 'export const a = 3;\n'), w('added.txt', 'added\n'), sh('add', '-A'), sh('commit', '-q', '-m', '터미널이 만든 커밋'), w('src/main.ts', 'export const a = 4;\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'terminal-switched-branch',
    steps: [...start(), sh('checkout', '-q', '-b', 'other'), w('other.txt', 'o\n'), sh('add', '-A'), sh('commit', '-q', '-m', '다른 브랜치'), w('src/main.ts', 'export const a = 5;\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'branch-deleted-detached',
    steps: [...start(), sh('checkout', '-q', '--detach'), sh('branch', '-q', '-D', 'main'), w('stray.txt', 's\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'second-checkpoint',
    steps: [...start(), w('src/main.ts', 'export const a = 6;\n'), sh('add', '-A'), sh('commit', '-q', '-m', '두 번째'), { op: 'mark', name: 'cp2' }, w('src/main.ts', 'export const a = 7;\n'), w('late.txt', 'l\n')],
    remember: { branch: 'main', mark: 'cp2' },
  },
  {
    name: 'binary-and-mode-change',
    steps: [...start(), { op: 'write', path: 'bin.dat', base64: Buffer.from([9, 0, 255, 1]).toString('base64') }, { op: 'chmod', path: 'run.sh', mode: '644' }],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'excluded-and-tracked-changed',
    excluded: ['studio.yaml', 'compose.b-studio.yaml'],
    steps: [...start([w('studio.yaml', 'name: demo\n'), w('compose.b-studio.yaml', 'services: {}\n'), exclude('studio.yaml', 'compose.b-studio.yaml')]), w('studio.yaml', 'name: changed\n'), w('src/main.ts', 'export const a = 8;\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'excluded-only-changed',
    excluded: ['studio.yaml'],
    steps: [...start([w('studio.yaml', 'name: demo\n'), exclude('studio.yaml')]), w('studio.yaml', 'name: only\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'excluded-deleted-and-created',
    excluded: ['studio.yaml', 'compose.b-studio.yaml'],
    steps: [...start([w('studio.yaml', 'name: demo\n'), exclude('studio.yaml', 'compose.b-studio.yaml')]), { op: 'rm', path: 'studio.yaml' }, w('compose.b-studio.yaml', 'services: {}\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'excluded-in-subdir-removed',
    excluded: ['gen/studio.yaml'],
    steps: [...start([w('gen/studio.yaml', 'name: demo\n'), exclude('gen/studio.yaml')]), { op: 'rm', path: 'gen' }],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'excluded-link-replaced-by-file',
    excluded: ['studio.yaml'],
    steps: [...start([w('spec/real.yaml', 'inside\n'), { op: 'link', path: 'studio.yaml', target: 'spec/real.yaml' }, exclude('studio.yaml')]), { op: 'rm', path: 'studio.yaml' }, w('studio.yaml', 'now a file\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'excluded-file-replaced-by-link',
    excluded: ['studio.yaml'],
    steps: [...start([w('studio.yaml', 'name: demo\n'), w('spec/other.yaml', 'other\n'), exclude('studio.yaml')]), { op: 'rm', path: 'studio.yaml' }, { op: 'link', path: 'studio.yaml', target: 'spec/other.yaml' }],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'excluded-unchanged-tracked-changed',
    excluded: ['studio.yaml'],
    steps: [...start([w('studio.yaml', 'name: demo\n'), exclude('studio.yaml')]), w('src/main.ts', 'export const a = 9;\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    // 제공자가 없으면 무시 대상 파일은 건드리지 않는다
    name: 'ignored-change-without-provider',
    steps: [...start([w('studio.yaml', 'name: demo\n'), exclude('studio.yaml')]), w('studio.yaml', 'name: changed\n'), w('src/main.ts', 'export const a = 10;\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
  {
    name: 'excluded-with-moved-head',
    excluded: ['studio.yaml'],
    steps: [...start([w('studio.yaml', 'name: demo\n'), exclude('studio.yaml')]), w('src/main.ts', 'export const a = 11;\n'), sh('add', '-A'), sh('commit', '-q', '-m', '터미널 커밋'), w('studio.yaml', 'name: moved\n')],
    remember: { branch: 'main', mark: 'cp' },
  },
];

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: homeDir, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 폴더 안의 모든 항목(상대 경로 → 내용 base64 | `link:<대상>`, 실행 비트). `skip`은 건너뛸 최상위 이름 */
function walk(root: string, skip: string[] = []): Record<string, { content: string; exec: boolean }> {
  const out: Record<string, { content: string; exec: boolean }> = {};
  const visit = (relative: string): void => {
    for (const name of readdirSync(path.join(root, relative)).sort()) {
      const child = relative === '' ? name : `${relative}/${name}`;
      if (relative === '' && skip.includes(name)) continue;
      const full = path.join(root, child);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) out[child] = { content: `link:${readlinkSync(full)}`, exec: false };
      else if (stat.isDirectory()) visit(child);
      else out[child] = { content: readFileSync(full).toString('base64'), exec: (stat.mode & 0o111) !== 0 };
    }
  };
  visit('');
  return out;
}

const cases: unknown[] = [];
for (const fixture of fixtures) {
  const root = path.join(world, fixture.name);
  mkdirSync(root, { recursive: true });
  const store = new CheckpointStore(root, fixture.excluded ? { excludedFiles: async () => new Set(fixture.excluded) } : {});
  const marks: Record<string, string> = {};
  for (const step of fixture.steps) {
    const at = (relative: string): string => path.join(root, relative);
    switch (step.op) {
      case 'write':
        mkdirSync(path.dirname(at(step.path)), { recursive: true });
        rmSync(at(step.path), { force: true });
        writeFileSync(at(step.path), step.base64 !== undefined ? Buffer.from(step.base64, 'base64') : (step.content ?? ''));
        if (step.mode) chmodSync(at(step.path), parseInt(step.mode, 8));
        break;
      case 'link':
        mkdirSync(path.dirname(at(step.path)), { recursive: true });
        symlinkSync(step.target, at(step.path));
        break;
      case 'rm':
        rmSync(at(step.path), { recursive: true, force: true });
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
      case 'mark':
        marks[step.name] = git(root, ['rev-parse', 'HEAD']).trim();
        break;
    }
  }
  const result = await store.restoreRememberedHead({ branch: fixture.remember.branch, lastCheckpoint: marks[fixture.remember.mark] });
  const backup = result.backup;
  let backupTree: Record<string, { content: string; exec: boolean }> | null = null;
  let backupMeta: unknown = null;
  if (backup) {
    const dir = path.join(root, '.git/b-studio/discarded', backup.id);
    backupTree = walk(dir, ['meta.json']);
    const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) as Record<string, unknown>;
    delete meta.id;
    delete meta.createdAt;
    backupMeta = meta;
  }
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  let branch: string | null = null;
  try {
    branch = git(root, ['symbolic-ref', '--short', 'HEAD']).trim();
  } catch {
    branch = null;
  }
  cases.push({
    name: fixture.name,
    excluded: fixture.excluded ?? null,
    remember: fixture.remember,
    steps: fixture.steps,
    expected: {
      files: result.files,
      patch: result.patch,
      hasBackup: backup !== undefined,
      backupMeta,
      backupTree,
      worktree: walk(root, ['.git']),
      branch,
      branches: git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean).sort(),
      headIsMark: head === marks[fixture.remember.mark],
      status: git(root, ['status', '--porcelain=v1', '-uall']),
      excludedDirExists: existsSync(path.join(root, '.git/b-studio/excluded')),
    },
  });
}
rmSync(world, { recursive: true, force: true });
writeFileSync(OUT, `${JSON.stringify({ generator: 'gen-restore-sidecar-vectors.ts', cases }, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${OUT}`);
