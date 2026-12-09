/**
 * 실행 닫기의 되돌리기 순서(`close_revert::revert_run`, H6a-2, ADR-298) 벡터 생성기.
 *
 * 기대값을 낸 것: 진짜 TS의 `CheckpointStore`(`headState`·`restoreRememberedHead`·`pendingFiles`·`commitPaths`·`discard`·`ignoredChangedSince`)와 진짜 판정 코어(`session-git-realign`: `decideRealign`·`planRevert`·
 * `rememberAfterRevert`·`revertTail`·`alignedAfterAction`)다. **한계**: `revertRunDetailed`는 sessions.ts가 내보내지 않고 세션 객체(샌드박스·DB·이벤트 기록)를 통째로 받아 단독으로 부를 수 없다.
 * 그래서 아래 `revertGit`이 `revertRunDetailed`·`realignGit`·`discardWorkingCopy`·`protectPendingDocsBeforeDiscard`·`noticeIgnoredChanges`의 Git 쪽 단계를 **같은 순서로 옮겨 적은 것**이다
 * (DB 복원·서비스 다시 띄우기·`reverted` 이벤트·`restoreForgedVerificationRecords`는 뺐다). 옮겨 적은 순서 자체는 이 생성기가 보증하지 못한다 — 순서는 Rust의 단계 순서 시험과 PR 본문의 줄 대조로 본다.
 *
 * 사례마다 임시 폴더에 세션과 같은 시작 상태(studio.yaml·compose.yaml·app/readme.txt. studio.yaml은 추적되면서 생성 파일 제공자의 후보이기도 하다)를 만들고 `steps`를 돌린 뒤 되돌리기를 부른다.
 * 같은 `steps`를 Rust(tests/close_revert_vectors.rs)가 진짜 세션의 작업 복사본에서 같은 순서로 돌려 같은 값을 내는지 견준다.
 * 상태를 만드는 것은 실제 git 명령과 파일 연산뿐이다. 브랜치 이름은 기계·세션마다 달라 `@BRANCH@`로 적는다.
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로·시각·sha·inode·백업 id는 없고, `core.ignorecase`·`core.precomposeunicode`는 사례마다 명시한다. 대소문자만 다른 이름과 NFC/NFD가 섞인 이름은 쓰지 않는다.
 * Node와 일부러 다른 것은 벡터에 넣지 않고 Rust가 따로 시험한다: 요구사항 문서(`docs/requirements.md`)를 문서 체크포인트에서 빼는 것, 기억한 Git이 없을 때 문서를 지키지 않는 것.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-close-revert-vectors.ts
 * 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다. 원격 없음, 진짜 docker·모델·GitHub를 쓰지 않는다.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, utimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointStore, formatVerifyTrailer, isDocCheckpointPath } from '../../../../packages/agent/src/index';
import {
  alignedAfterAction,
  dbRestoreBase,
  decideRealign,
  decideRemember,
  planRevert,
  rememberAfterRevert,
  revertNeedsRealign,
  revertTail,
  type Aligned,
  type RestoreReason,
} from '../../../../apps/studio/lib/server/session-git-realign';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'close-revert-vectors.json');

const world = mkdtempSync(path.join(tmpdir(), 'crvec-'));
const homeDir = path.join(world, 'home');
mkdirSync(homeDir, { recursive: true });
process.env.HOME = homeDir;
process.env.XDG_CONFIG_HOME = path.join(homeDir, '.config');
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
writeFileSync(path.join(homeDir, '.gitconfig'), '[user]\n\tname = Fixture User\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n');

/** Rust 시험의 세션 시작 상태와 같아야 한다(tests/engine_close_state.rs의 STUDIO_YAML·COMPOSE_YAML) */
const STUDIO_YAML =
  'version: 1\nname: demo\nworkflow:\n  required: [implement, checkpoint]\nservices:\n  app:\n    source: managed\n    template: nextjs\n    path: app\n    port: 3000\n    preview: browser\n    ready: { path: /, timeoutSeconds: 20 }\n';
const COMPOSE_YAML = 'services:\n  app:\n    image: busybox:1.37\n    command: ["sleep", "3600"]\n';

type Step =
  | { op: 'write'; path: string; content?: string; base64?: string; mode?: string }
  | { op: 'link'; path: string; target: string }
  | { op: 'rm'; path: string }
  | { op: 'chmod'; path: string; mode: string }
  /** 수정 시각을 한 시간 뒤로 옮긴다. 무시된 파일 알림은 체크포인트와 같은 초에 바뀐 파일을 빼므로(시각에 달린 값) 시험이 확정하게 한다 */
  | { op: 'future'; path: string }
  | { op: 'git'; args: string[] };

interface Fixture {
  name: string;
  steps: Step[];
  readOnly?: boolean;
  /** 일부러 비운 기억(기억한 Git이 없는 세션)은 벡터로 만들지 않는다 */
}

const w = (p: string, content = '', mode?: string): Step => ({ op: 'write', path: p, content, ...(mode ? { mode } : {}) });
const sh = (...args: string[]): Step => ({ op: 'git', args });
const fut = (p: string): Step => ({ op: 'future', path: p });

const fixtures: Fixture[] = [
  { name: 'clean', steps: [] },
  { name: 'dirty-tracked-and-untracked', steps: [w('app/readme.txt', '바뀐 데모\n'), w('app/new.txt', '새 파일\n'), { op: 'rm', path: 'compose.yaml' }, w('deep/dir/x.ts', 'x\n')] },
  { name: 'docs-and-code', steps: [w('docs/a.md', '문서\n'), w('docs/sub/b.json', '{}\n'), w('app/readme.txt', '바뀐 데모\n'), w('src/new.ts', 'export {};\n')] },
  { name: 'docs-only', steps: [w('docs/a.md', '문서\n'), w('README.md', '# 루트 문서\n'), w('.github/pull_request_template.md', '## 무엇을\n')] },
  { name: 'not-docs', steps: [w('src/readme.md', '하위 폴더의 md는 문서가 아니다\n'), w('docs.md.txt', 'x\n'), w('notes.MD', '대문자 확장자\n')] },
  { name: 'read-only-with-docs', readOnly: true, steps: [w('docs/a.md', '문서\n'), w('app/readme.txt', '바뀐 데모\n')] },
  { name: 'docs-modified-tracked', steps: [w('docs/a.md', '첫 문서\n'), sh('add', '-A'), sh('commit', '-q', '-m', '터미널 커밋'), w('docs/a.md', '고친 문서\n')] },
  { name: 'terminal-committed-on-same-branch', steps: [w('app/injected.txt', '끼워 넣음\n'), sh('add', '-A'), sh('commit', '-q', '-m', '터미널이 만든 커밋'), w('app/readme.txt', '또 바뀜\n'), w('docs/a.md', '문서\n')] },
  { name: 'terminal-switched-branch', steps: [sh('checkout', '-q', '-b', 'other'), w('other.txt', 'o\n'), sh('add', '-A'), sh('commit', '-q', '-m', '다른 브랜치'), w('app/readme.txt', '다른 곳에서 바뀜\n')] },
  { name: 'detached-and-branch-deleted', steps: [sh('checkout', '-q', '--detach'), sh('branch', '-q', '-D', '@BRANCH@'), w('stray.txt', 's\n')] },
  { name: 'excluded-studio-yaml-changed', steps: [w('studio.yaml', 'version: 1\nname: changed\n'), w('app/readme.txt', '바뀐 데모\n')] },
  { name: 'excluded-studio-yaml-only', steps: [w('studio.yaml', 'version: 1\nname: only\n')] },
  { name: 'excluded-studio-yaml-deleted', steps: [{ op: 'rm', path: 'studio.yaml' }] },
  { name: 'folder-link-inside', steps: [{ op: 'link', path: 'app/linkdir', target: '../deep' }, w('deep/keep.txt', '링크 너머\n'), w('app/new.txt', '새 파일\n')] },
  { name: 'file-replaced-by-link', steps: [w('target.txt', '링크 대상\n'), { op: 'rm', path: 'app/readme.txt' }, { op: 'link', path: 'app/readme.txt', target: '../target.txt' }] },
  { name: 'folder-replaced-by-link', steps: [w('elsewhere/x.txt', '다른 곳\n'), { op: 'rm', path: 'app' }, { op: 'link', path: 'app', target: 'elsewhere' }] },
  { name: 'utf16-order-and-korean', steps: [w('～.txt', 'a\n'), w('😀.txt', 'b\n'), w('a.txt', 'c\n'), w('한글 파일.ts', 'd\n'), w('docs/가.md', '문서\n'), w('docs/😀.md', '문서\n')] },
  { name: 'binary-and-mode-change', steps: [{ op: 'write', path: 'bin.dat', base64: Buffer.from([9, 0, 255, 1]).toString('base64') }, w('run.sh', '#!/bin/sh\n', '755')] },
  { name: 'ignored-files-notice', steps: [w('.git/info/exclude', '*.log\n'), w('x.log', 'log\n'), fut('x.log'), w('app/new.txt', '새 파일\n')] },
  { name: 'ignored-files-over-twenty', steps: [w('.git/info/exclude', '*.tmp\n'), ...Array.from({ length: 21 }, (_, n) => [w(`t${String(n + 1).padStart(2, '0')}.tmp`, `${n}\n`), fut(`t${String(n + 1).padStart(2, '0')}.tmp`)]).flat()] },
  { name: 'ignored-and-docs-and-moved-head', steps: [w('.git/info/exclude', '*.log\n'), w('x.log', 'log\n'), fut('x.log'), w('app/injected.txt', 'i\n'), sh('add', '-A'), sh('commit', '-q', '-m', '끼어든 커밋'), w('docs/a.md', '문서\n')] },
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

interface Remembered {
  branch: string;
  lastCheckpoint: string;
}
type Realignment = { kind: 'same' } | { kind: 'restored'; files: string[]; patch: string; backup?: unknown } | { kind: 'unrestorable'; error: unknown };

const generated = async (root: string): Promise<string[]> => ['studio.yaml'].filter((file) => walk(root, ['.git'])[file] !== undefined);

/** `revertRunDetailed`의 Git 쪽(DB·서비스·`reverted` 이벤트 제외)을 같은 순서로 옮겨 적은 것. 이벤트는 글로 기록한다 */
async function revertGit(store: CheckpointStore, projectRoot: string, session: { git: Remembered; firstSha: string }, readOnly: boolean, events: string[]) {
  const untrusted = true;
  const state0 = session.firstSha;
  const dbRestorePoint = dbRestoreBase(state0, undefined);
  const realignGit = async (remembered: Remembered): Promise<Realignment> => {
    const state = await store.headState();
    const facts = { rememberedHead: remembered.lastCheckpoint, rememberedBranch: remembered.branch, head: state.head, branch: state.branch, allowUnwind: false };
    let step = decideRealign(facts);
    if (step.kind === 'need_ancestor') step = decideRealign({ ...facts, ancestor: await store.isAncestorOf(remembered.lastCheckpoint, state.head) });
    if (step.kind === 'same') return { kind: 'same' };
    if (step.kind === 'need_ancestor') step = { kind: 'restore', reason: 'rewound' };
    const reread = async () => store.headState().then((read) => read, () => undefined);
    if (step.kind === 'unwind') throw new Error('allowUnwind:false인데 풀기가 나왔다');
    void (step.reason as RestoreReason);
    try {
      const reverted = await store.restoreRememberedHead(remembered);
      if (!alignedAfterAction(remembered, await reread())) return { kind: 'unrestorable', error: new Error('되돌린 뒤에도 HEAD·브랜치가 jangseung이 기억한 것과 다릅니다') };
      return { kind: 'restored', ...reverted };
    } catch (error) {
      return { kind: 'unrestorable', error };
    }
  };
  const realigned: Realignment = revertNeedsRealign(untrusted, true) ? await realignGit(session.git) : { kind: 'same' };
  const plan = planRevert(realigned.kind as Aligned, readOnly);
  if (plan.kind === 'fail') throw realigned.kind === 'unrestorable' ? realigned.error : new Error('되돌리기의 순서를 알아보지 못해 되돌리지 못했습니다');
  let docsCheckpoint: Awaited<ReturnType<CheckpointStore['commitPaths']>> | undefined;
  let discarded: { files: string[]; patch: string; backup?: unknown };
  if (plan.kind === 'already_restored' && realigned.kind === 'restored') {
    discarded = { files: realigned.files, patch: realigned.patch, backup: realigned.backup };
  } else {
    if (plan.kind === 'discard' && plan.protectDocs) {
      const pending = (await store.pendingFiles()).filter((file) => isDocCheckpointPath(file));
      if (pending.length > 0) {
        docsCheckpoint = await store.commitPaths(pending, '지키기: 되돌리기 전에 문서를 체크포인트로 남긴다', undefined, { trailers: [formatVerifyTrailer('docs')], expectedHead: session.git.lastCheckpoint });
      }
    }
    discarded = await store.discard();
  }
  const ignored = await store.ignoredChangedSince(dbRestorePoint).catch(() => [] as string[]);
  if (ignored.length > 0) {
    const shown = ignored.slice(0, 20).join(', ');
    events.push(`notice:되돌렸지만 무시된(.gitignore) 파일은 지우지 않아 남아 있습니다. 다음 검사에 영향을 줄 수 있으니 필요 없으면 지우세요: ${shown}${ignored.length > 20 ? ` 외 ${ignored.length - 20}개` : ''}`);
  }
  if (docsCheckpoint) events.push(`docs_checkpoint:${docsCheckpoint.files.join(',')}`);
  const remember = rememberAfterRevert(docsCheckpoint !== undefined, untrusted);
  if (remember === 'docs_checkpoint' && docsCheckpoint) {
    const read = await store.headState().then((state) => state, () => undefined);
    const memory = decideRemember(read, docsCheckpoint.sha);
    if (memory) session.git = { branch: memory.branch, lastCheckpoint: memory.lastCheckpoint };
  }
  let again: Extract<Realignment, { kind: 'restored' }> | undefined;
  if (untrusted && realigned.kind !== 'restored') {
    const settled = await realignGit(session.git);
    if (settled.kind === 'unrestorable') throw settled.error;
    if (settled.kind === 'restored') again = settled;
  }
  const files = again ? [...new Set([...discarded.files, ...again.files])].sort() : discarded.files;
  const patch = again ? `${discarded.patch}${again.patch}` : discarded.patch;
  const backup = (again?.backup ?? discarded.backup) as { id: string } | undefined;
  const keptDocs = docsCheckpoint?.files ?? [];
  const next = revertTail(files.length === 0, false, true, false);
  const reload = next !== 'nothing' && files.includes('studio.yaml');
  void projectRoot;
  return { files, patch, backup, keptDocs, next, reload, docsCheckpoint };
}

const cases: unknown[] = [];
for (const fixture of fixtures) {
  const root = path.join(world, fixture.name);
  mkdirSync(path.join(root, 'app'), { recursive: true });
  writeFileSync(path.join(root, 'studio.yaml'), STUDIO_YAML);
  writeFileSync(path.join(root, 'compose.yaml'), COMPOSE_YAML);
  writeFileSync(path.join(root, 'app/readme.txt'), '데모\n');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'core.ignorecase', 'false']);
  git(root, ['config', 'core.precomposeunicode', 'false']);
  const store = new CheckpointStore(root, { excludedFiles: async () => new Set(await generated(root)) });
  await store.init('세션 시작');
  const firstSha = git(root, ['rev-parse', 'HEAD']).trim();
  const branch = git(root, ['symbolic-ref', '--short', 'HEAD']).trim();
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
      case 'future': {
        const later = Math.floor(Date.now() / 1000) + 3600;
        utimesSync(at(step.path), later, later);
        break;
      }
      case 'git':
        git(root, step.args.map((arg) => (arg === '@BRANCH@' ? branch : arg)));
        break;
    }
  }
  const events: string[] = [];
  const session = { git: { branch, lastCheckpoint: firstSha }, firstSha };
  const result = await revertGit(store, root, session, fixture.readOnly ?? false, events);
  let backupTree: Record<string, { content: string; exec: boolean }> | null = null;
  let backupMeta: unknown = null;
  if (result.backup) {
    const dir = path.join(root, '.git/b-studio/discarded', result.backup.id);
    backupTree = walk(dir, ['meta.json']);
    const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) as Record<string, unknown>;
    delete meta.id;
    delete meta.createdAt;
    backupMeta = meta;
  }
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  let headBranchIsSession = false;
  try {
    headBranchIsSession = git(root, ['symbolic-ref', '--short', 'HEAD']).trim() === branch;
  } catch {
    headBranchIsSession = false;
  }
  cases.push({
    name: fixture.name,
    readOnly: fixture.readOnly ?? false,
    steps: fixture.steps,
    expected: {
      files: result.files,
      patch: result.patch,
      keptDocs: result.keptDocs,
      hasBackup: result.backup !== undefined,
      backupMeta,
      backupTree,
      next: result.next,
      reload: result.reload,
      events,
      commitsAboveFirst: Number(git(root, ['rev-list', '--count', `${firstSha}..HEAD`]).trim()),
      docsCommitMessage: result.docsCheckpoint ? git(root, ['log', '-1', '--format=%B', head]) : null,
      docsCommitFiles: result.docsCheckpoint ? git(root, ['show', '--name-only', '--format=', head]).split('\n').filter(Boolean).sort() : null,
      memoryIsHead: session.git.lastCheckpoint === head,
      memoryIsFirst: session.git.lastCheckpoint === firstSha,
      headBranchIsSession,
      worktree: walk(root, ['.git']),
      status: git(root, ['status', '--porcelain=v1', '-uall']),
    },
  });
}
rmSync(world, { recursive: true, force: true });
writeFileSync(OUT, `${JSON.stringify({ generator: 'gen-close-revert-vectors.ts', cases }, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${OUT}`);
