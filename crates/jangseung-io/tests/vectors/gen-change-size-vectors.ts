/**
 * 체크포인트 변경 크기 세기 벡터 생성기(H6d-3a, ADR-321). 기대값은 진짜 TS(`measureChangeSize`·`changeSizeView`·`changeSizeNotice`·`stripEscapes`·`cleanDraftText`·`CheckpointStore.changeNumstat`)가 낸다. 손으로 쓰지 않는다.
 *
 * 다섯 묶음:
 * - `measure`: `git diff --numstat -z -M` 글 → 크기(모르면 null). 입력은 이 파일에 적은 글이다
 * - `notice`: 알릴 크기의 보일 값과 알림 글. `describeFile`은 TS가 내보내지 않아 `changeSizeView`의 `top`과 `changeSizeNotice`의 `top`으로 견준다
 * - `strip`: `stripEscapes` 입력 → 출력
 * - `cleanRanges`: `cleanDraftText`가 지우는 코드 포인트 전체(서로게이트 제외)를 닫힌 구간 목록으로. 규칙 목록을 Rust가 따로 베낀 것이 아니라 TS가 모든 코드 포인트에 돌려 본 결과와 견준다
 * - `repo`: 진짜 git 저장소에 `steps`를 돌린 뒤 `CheckpointStore.changeNumstat(sha)`가 낸 글과 그 크기·보일 값·알림 글. Rust는 같은 `steps`로 같은 저장소를 만들어 `change_numstat`을 견준다
 *
 * 기계에 달린 값을 벡터에 넣지 않는다: 임시 경로·sha·시각이 없고, `core.ignorecase`·`core.precomposeunicode`는 사례마다 명시한다.
 * 짝 없는 서로게이트가 나오는 사례는 JSON에 쓸 수 없어 넣지 않는다(Rust 시험이 따로 고정한다).
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-change-size-vectors.ts
 * 임시 폴더만 쓴다. HOME·git 전역 설정은 임시 폴더로 바꾼다. 원격 없음, 진짜 docker·모델·GitHub를 쓰지 않는다.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CheckpointStore } from '../../../../packages/agent/src/index';
import { changeSizeNotice, changeSizeView, measureChangeSize } from '../../../../apps/studio/lib/server/session-change-size';
import { stripEscapes } from '../../../../apps/studio/lib/server/session-gate-repeat';
import { cleanDraftText } from '../../../../apps/studio/lib/server/session-terminal-draft';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'change-size-vectors.json');

const world = mkdtempSync(path.join(tmpdir(), 'csvec-'));
const homeDir = path.join(world, 'home');
mkdirSync(homeDir, { recursive: true });
process.env.HOME = homeDir;
process.env.XDG_CONFIG_HOME = path.join(homeDir, '.config');
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
writeFileSync(path.join(homeDir, '.gitconfig'), '[user]\n\tname = Fixture User\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n');

// ── measure ──────────────────────────────────────────────────────────
const row = (add: string | number, del: string | number, file: string): string => `${add}\t${del}\t${file}\0`;
const rename = (add: number, del: number, from: string, to: string): string => `${add}\t${del}\t\0${from}\0${to}\0`;

const measureInputs: Array<[string, string]> = [
  ['empty', ''],
  ['only-nul', '\0'],
  ['one-row', row(3, 4, 'src/a.ts')],
  ['two-rows', row(3, 4, 'src/a.ts') + row(10, 0, 'b.txt')],
  ['no-final-nul', '3\t4\tsrc/a.ts'],
  ['double-nul', row(1, 1, 'a') + '\0' + row(1, 1, 'b')],
  ['binary', row('-', '-', 'img.png') + row(2, 2, 'a.txt')],
  ['binary-half', row('-', 5, 'odd.bin')],
  ['rename', rename(5, 6, 'old/name.ts', 'new/name.ts')],
  ['rename-then-row', rename(5, 6, 'old.ts', 'new.ts') + row(1, 2, 'c.ts')],
  ['rename-missing-new', '5\t6\t\0old.ts\0'],
  ['rename-empty-new', '5\t6\t\0old.ts\0\0'],
  ['rename-missing-both', '5\t6\t\0'],
  ['rename-zero-lines', rename(0, 0, 'a.ts', 'b.ts') + row(1, 0, 'x')],
  ['malformed-no-tab', 'abc\0'],
  ['malformed-two-fields', '1\t2\0'],
  ['malformed-letters', row('a', 'b', 'c')],
  ['malformed-fullwidth-digit', row('１', 2, 'c')],
  ['malformed-sign', row('+1', 2, 'c')],
  ['malformed-after-good', row(1, 1, 'ok') + 'garbage\0'],
  ['malformed-after-rename', rename(1, 1, 'a', 'b') + 'x\0'],
  ['path-with-tab', row(1, 2, 'a\tb')],
  ['path-with-newline', row(1, 2, 'a\nb')],
  ['path-with-quote', row(1, 2, 'a"b c.txt')],
  ['path-unicode', row(7, 0, '한글/파일.ts')],
  ['path-whitespace-only', row(2, 0, '   ')],
  ['leading-zeros', row('007', '010', 'z')],
  ['huge-number', row('99999999999999999999', 1, 'huge')],
  ['max-safe-ok', row('9007199254740991', 0, 'edge')],
  ['max-safe-overflow', row('9007199254740991', 1, 'edge')],
  ['lines-sum-over-safe', row('9007199254740991', 0, 'a') + row(1, 0, 'b')],
  ['lock-only', row(900, 900, 'pnpm-lock.yaml') + row(5, 5, 'sub/Cargo.lock')],
  ['lock-case', row(10, 10, 'PACKAGE-LOCK.JSON') + row(10, 10, 'dir/YARN.LOCK') + row(10, 10, 'x.MIN.JS') + row(10, 10, 'x.MIN.CSS') + row(10, 10, 'app.js.MAP') + row(10, 10, 'GO.SUM')],
  ['lock-names', row(1, 1, 'bun.lockb') + row(1, 1, 'packages.lock.json') + row(1, 1, 'npm-shrinkwrap.json') + row(1, 1, 'gradle.lockfile') + row(1, 1, 'a/b/pnpm-lock.yaml')],
  ['not-lock-names', row(1, 1, 'lock.txt') + row(1, 1, 'pnpm-lock.yaml.bak') + row(1, 1, 'min.js') + row(1, 1, 'a.min.jsx') + row(1, 1, 'go.sum.txt')],
  ['lock-dir-not-name', row(1, 1, 'yarn.lock/readme.md')],
  ['lock-rename-new-counts', rename(3, 3, 'a.txt', 'a.lock') + row(1, 1, 'b.txt')],
  ['top-first-wins-tie', row(5, 5, 'first') + row(10, 0, 'second') + row(0, 10, 'third')],
  ['top-later-bigger', row(1, 1, 'a') + row(9, 9, 'b')],
  ['top-ignores-zero', row(0, 0, 'zero')],
  ['top-binary-never', row('-', '-', 'bin') + row(0, 0, 'z')],
  ['top-skips-lock', row(500, 500, 'pnpm-lock.yaml') + row(1, 0, 'real.ts')],
  ['top-rename-new-name', rename(9, 9, 'old', 'new')],
  ['twenty-files', Array.from({ length: 20 }, (_, i) => row(1, 0, `f${i}.ts`)).join('')],
  ['nineteen-files', Array.from({ length: 19 }, (_, i) => row(1, 0, `f${i}.ts`)).join('')],
  ['many-files-many-lines', Array.from({ length: 300 }, (_, i) => row(i + 1, i, `dir/f${i}.ts`)).join('')],
  ['crlf-in-path', row(1, 1, 'a\r\nb')],
  ['nul-trailing-pairs', rename(1, 1, 'a', 'b') + rename(2, 2, 'c', 'd')],
];

const measure = measureInputs.map(([name, numstat]) => ({ name, numstat, expected: measureChangeSize(numstat) ?? null }));

// ── notice(view) ─────────────────────────────────────────────────────
interface Size {
  files: number;
  lines: number;
  top?: string;
}
const topCases: Array<[string, string | undefined]> = [
  ['top-none', undefined],
  ['top-plain', 'src/app/page.tsx'],
  ['top-empty', ''],
  ['top-spaces-only', '  \t  '],
  ['top-esc-color', '\u001b[31mred.txt'],
  ['top-esc-color-tail', 'a\u001b[0m'],
  ['top-esc-lone', 'a\u001bb'],
  ['top-esc-unterminated-csi', 'a\u001b[31'],
  ['top-esc-csi-intermediate', 'a\u001b[1 qb'],
  ['top-esc-csi-question', 'a\u001b[?25lb'],
  ['top-esc-csi-bad-final', 'a\u001b[1\u0001b'],
  ['top-osc-bel', 'a\u001b]0;title\u0007b'],
  ['top-osc-st', 'a\u001b]0;title\u001b\\b'],
  ['top-osc-unterminated', 'a\u001b]0;title'],
  ['top-osc-nested-esc', 'a\u001b]0;ti\u001b[31mtle\u0007b'],
  ['top-two-esc', '\u001b[1m\u001b[2mx\u001b[0m'],
  ['top-bidi-rlo', 'evil‮txt.exe'],
  ['top-bidi-isolates', '⁦a⁧b⁨c⁩'],
  ['top-zero-width', 'a​b‌c‍d‎e‏f'],
  ['top-bom-word-joiner', '﻿a⁠b⁤c'],
  ['top-line-sep', 'a b c'],
  ['top-controls', 'a\u0000b\u0007c\u0008d\u000be\u001ff'],
  ['top-newline-tab', 'a\nb\tc\r\nd'],
  ['top-del-c1', 'a\u007fb\u0085c\u009fd'],
  ['top-alm-mongolian', 'a؜b᠎c'],
  ['top-interlinear', 'a￹b￺c￻d'],
  ['top-soft-hyphen-kept', 'a­b'],
  ['top-nbsp-spaces', 'a  b　c d'],
  ['top-private-use', 'abcd'],
  ['top-long-ascii', `${'d/'.repeat(40)}file.ts`],
  ['top-exactly-60', 'x'.repeat(60)],
  ['top-61', 'y'.repeat(61)],
  ['top-61-leading-space-after-cut', `${'a'.repeat(1)} ${'b'.repeat(59)}c`],
  ['top-long-with-spaces', `${'word '.repeat(30)}end`],
  ['top-long-korean', '가나다라마바사아자차카타파하'.repeat(6)],
  ['top-emoji-fits', `${'😀'.repeat(30)}`],
  ['top-emoji-pair-boundary', `x${'😀'.repeat(31)}`],
  ['top-esc-long', `\u001b[31m${'z'.repeat(80)}\u001b[0m`],
  ['top-ellipsis-in-name', '…leading-ellipsis.txt'],
];

const noLoneSurrogate = (text: string): boolean => text.isWellFormed();
const sizes: Array<[string, Size]> = [
  ['19-files', { files: 19, lines: 399 }],
  ['20-files', { files: 20, lines: 5 }],
  ['400-lines', { files: 1, lines: 400 }],
  ['399-lines', { files: 3, lines: 399 }],
  ['zero', { files: 0, lines: 0 }],
];
const notice: unknown[] = [];
for (const [sizeName, size] of sizes) {
  const view = changeSizeView(size, 'sha-x');
  notice.push({ name: `size-${sizeName}`, size, sha: 'sha-x', view: view ?? null, text: view ? changeSizeNotice(view) : null });
}
for (const [topName, top] of topCases) {
  const size: Size = { files: 25, lines: 700, ...(top !== undefined ? { top } : {}) };
  const view = changeSizeView(size, 'abc123');
  if (!view) throw new Error(`알릴 크기가 아닙니다: ${topName}`);
  const text = changeSizeNotice(view);
  // 알림은 view.top을 한 번 더 거른다. 원본 top을 그대로 알림에 넣은 값도 함께 견준다(describeFile을 두 번 건 꼴과 한 번 건 꼴이 같아야 한다)
  const rawText = changeSizeNotice({ files: size.files, lines: size.lines, ...(top !== undefined ? { top } : {}) });
  if (![view.top ?? '', text, rawText].every(noLoneSurrogate)) throw new Error(`짝 없는 서로게이트가 나온 사례는 넣을 수 없습니다: ${topName}`);
  notice.push({ name: topName, size, sha: 'abc123', view, text, rawText });
}

// ── strip ────────────────────────────────────────────────────────────
const stripInputs: string[] = [
  '',
  'plain',
  '\u001b[31mred\u001b[0m',
  '\u001b[1;31;42mx',
  '\u001b[?25l',
  '\u001b[ q',
  '\u001b[!p',
  '\u001b[',
  '\u001b[31',
  '\u001b[31\n',
  '\u001b[~x',
  '\u001b[@x',
  '\u001b[0;1;;2m',
  '\u001b]0;t\u0007',
  '\u001b]0;t\u001b\\',
  '\u001b]',
  '\u001b]\u0007',
  '\u001b]x',
  '\u001b]x\u001bx',
  '\u001b]x\u001b\\y\u001b]z\u0007',
  '\u001b\u001b[31m',
  '\u001b[31\u001b[32m',
  '\u001bc',
  'a\u001b',
  '\u001b[38;2;1;2;3mabc\u001b[K',
  '한글\u001b[31m가\u001b[0m나',
  '\u001b]8;;http://x\u0007link\u001b]8;;\u0007',
];
const strip = stripInputs.map((input) => ({ input, expected: stripEscapes(input) }));

// ── cleanRanges ──────────────────────────────────────────────────────
const cleanRanges: Array<[number, number]> = [];
{
  let start = -1;
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) {
      if (start >= 0) {
        cleanRanges.push([start, cp - 1]);
        start = -1;
      }
      continue;
    }
    const removed = cleanDraftText(String.fromCodePoint(cp)) === '';
    if (removed && start < 0) start = cp;
    if (!removed && start >= 0) {
      cleanRanges.push([start, cp - 1]);
      start = -1;
    }
  }
  if (start >= 0) cleanRanges.push([start, 0x10ffff]);
}
// 서로게이트 구간을 잇는 구간은 따로 다루지 않는다: 서로게이트는 Rust 문자열에 없다. 위 반복이 서로게이트에서 구간을 끊는다.

// ── repo ─────────────────────────────────────────────────────────────
type Step =
  | { op: 'write'; path: string; content?: string; base64?: string }
  | { op: 'rm'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'git'; args: string[] };
type Ref = 'head' | 'first' | 'bogus';
interface Fixture {
  name: string;
  ref?: Ref;
  steps: Step[];
}
const w = (p: string, content = ''): Step => ({ op: 'write', path: p, content });
const sh = (...args: string[]): Step => ({ op: 'git', args });
const commit = (message: string): Step[] => [sh('add', '-A'), sh('commit', '-q', '--allow-empty', '-m', message)];
const prelude: Step[] = [sh('init', '-q', '-b', 'main'), sh('config', 'core.ignorecase', 'false'), sh('config', 'core.precomposeunicode', 'false')];
const lines = (n: number, tag = 'l'): string => Array.from({ length: n }, (_, i) => `${tag}${i}\n`).join('');
const baseCommit: Step[] = [...prelude, w('README.md', '# demo\n'), w('src/a.ts', 'export const a = 1;\n'), ...commit('base')];

const fixtures: Fixture[] = [
  { name: 'first-commit', ref: 'first', steps: baseCommit },
  { name: 'first-commit-via-head-single', steps: baseCommit },
  { name: 'empty-diff', steps: [...baseCommit, ...commit('empty')] },
  { name: 'small-modify', steps: [...baseCommit, w('src/a.ts', 'export const a = 2;\n'), ...commit('small')] },
  { name: 'binary-add', steps: [...baseCommit, { op: 'write', path: 'img.bin', base64: Buffer.from([0, 1, 2, 3, 0, 255, 0, 7]).toString('base64') }, w('t.txt', 'x\ny\n'), ...commit('bin')] },
  { name: 'rename-similar', steps: [...baseCommit, { op: 'rename', from: 'src/a.ts', to: 'src/b.ts' }, ...commit('rename')] },
  { name: 'rename-with-edit', steps: [...baseCommit.slice(0, -2), w('big.ts', lines(30)), ...commit('base2'), { op: 'rename', from: 'big.ts', to: 'moved/big2.ts' }, w('moved/big2.ts', `${lines(30)}extra\n`), ...commit('mv')] },
  { name: 'rename-with-renames-config-off', steps: [...baseCommit, sh('config', 'diff.renames', 'false'), { op: 'rename', from: 'src/a.ts', to: 'src/b.ts' }, ...commit('rename')] },
  { name: 'delete-file', steps: [...baseCommit, { op: 'rm', path: 'README.md' }, ...commit('del')] },
  { name: 'odd-names', steps: [...baseCommit, w('a"b c.txt', 'x\n'), w('tab\there.txt', 'y\n'), w('한글/파일.txt', 'z\n'), w('new\nline.txt', 'q\n'), ...commit('names')] },
  { name: 'control-and-bidi-names', steps: [...baseCommit, w('\u001b[31mred.txt', lines(500)), w('evil‮txt.exe', 'x\n'), ...commit('ctl')] },
  { name: 'lock-only-big', steps: [...baseCommit, w('pnpm-lock.yaml', lines(900)), w('Cargo.lock', lines(50)), ...commit('lock')] },
  { name: 'twenty-files', steps: [...baseCommit, ...Array.from({ length: 20 }, (_, i) => w(`pkg/f${i}.ts`, `x${i}\n`)), ...commit('many')] },
  { name: 'four-hundred-lines', steps: [...baseCommit, w('src/a.ts', lines(400)), ...commit('big')] },
  { name: 'long-name-top', steps: [...baseCommit, w(`${'deep/'.repeat(20)}file-with-a-long-name.ts`, lines(450)), ...commit('long')] },
  {
    name: 'merge-commit-first-parent',
    steps: [
      ...baseCommit,
      sh('checkout', '-q', '-b', 'side'),
      w('side/s.ts', lines(10)),
      ...commit('side'),
      sh('checkout', '-q', 'main'),
      w('main.ts', 'm\n'),
      ...commit('main'),
      sh('merge', '-q', '--no-ff', '--no-edit', 'side'),
    ],
  },
  {
    name: 'subdir-scope',
    steps: [...prelude, sh('config', 'b-studio.subdir', 'pkg'), w('pkg/in.ts', 'a\n'), w('out.ts', 'o\n'), ...commit('base'), w('pkg/in.ts', lines(7)), w('out.ts', lines(100)), ...commit('both')],
  },
  { name: 'bogus-sha', ref: 'bogus', steps: baseCommit },
];

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: homeDir, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const repo: unknown[] = [];
for (const fixture of fixtures) {
  const root = path.join(world, fixture.name);
  mkdirSync(root, { recursive: true });
  for (const step of fixture.steps) {
    const at = (relative: string): string => path.join(root, relative);
    if (step.op === 'write') {
      mkdirSync(path.dirname(at(step.path)), { recursive: true });
      writeFileSync(at(step.path), step.base64 !== undefined ? Buffer.from(step.base64, 'base64') : (step.content ?? ''));
    } else if (step.op === 'rm') rmSync(at(step.path), { recursive: true, force: true });
    else if (step.op === 'rename') {
      mkdirSync(path.dirname(at(step.to)), { recursive: true });
      renameSync(at(step.from), at(step.to));
    } else git(root, step.args);
  }
  const ref = fixture.ref ?? 'head';
  const sha = ref === 'head' ? git(root, ['rev-parse', 'HEAD']).trim() : ref === 'first' ? git(root, ['rev-list', '--max-parents=0', 'HEAD']).trim().split('\n')[0]! : '0123456789abcdef0123456789abcdef01234567';
  const store = new CheckpointStore(root);
  let numstat: string | null;
  let failed: boolean;
  try {
    numstat = (await store.changeNumstat(sha)) ?? null;
    failed = false;
  } catch {
    numstat = null;
    failed = true;
  }
  const size = numstat === null ? null : (measureChangeSize(numstat) ?? null);
  const view = size ? (changeSizeView(size, 'sha-v') ?? null) : null;
  if (numstat !== null && !numstat.isWellFormed()) throw new Error(`짝 없는 서로게이트: ${fixture.name}`);
  repo.push({ name: fixture.name, ref, steps: fixture.steps, expected: { failed, numstat, size, view, text: view ? changeSizeNotice(view) : null } });
}

rmSync(world, { recursive: true, force: true });
const json = JSON.stringify({ generator: 'gen-change-size-vectors.ts', measure, notice, strip, cleanRanges, repo }, null, 1);
if (/\\ud[89a-f][0-9a-f]{2}/i.test(json.replace(/\\ud[89ab][0-9a-f]{2}\\ud[c-f][0-9a-f]{2}/gi, ''))) throw new Error('짝 없는 서로게이트가 벡터에 들어갔습니다');
writeFileSync(OUT, `${json}\n`);
console.log(`wrote ${measure.length} measure, ${notice.length} notice, ${strip.length} strip, ${cleanRanges.length} ranges, ${repo.length} repo cases to ${OUT}`);
