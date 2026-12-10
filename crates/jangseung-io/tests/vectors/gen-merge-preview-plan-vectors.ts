/**
 * 병합 미리보기 계획(짝 고르기·기억·상한·알림 글·문자 정리, H6d-3b, ADR-323) 벡터 생성기. 기대값은 진짜 TS(`previewAfterCheckpoint`·`MergePreviewBook`·`plainText`·`forgetPeer`)가 낸다. 손으로 쓰지 않는다.
 *
 * 묶음:
 * - `plainRanges`: `plainText`가 `?`로 바꾸는 코드 포인트 전체(서로게이트 제외)를 닫힌 구간 목록으로. 나머지 코드 포인트는 그대로임을 생성기가 확인한다. 규칙 목록을 Rust가 따로 베낀 것이 아니라 TS가 모든 코드 포인트에 돌려 본 결과와 견준다
 * - `plain`: 길이 자르기(200) 경계와 섞인 글
 * - `book`: `MergePreviewBook`의 기억·알림 기록·상한(1000, 4000) 동작
 * - `pairKeys`: 쌍 키
 * - `scenarios`: 가짜 세션 여럿과 가짜 재생으로 `previewAfterCheckpoint`·`forgetPeer`를 단계마다 돌린 뒤의 재생 호출·알림·항목
 *
 * 기계에 달린 값(경로·시각)은 없다: 시각은 단계가 정해 준 고정 글이다. 짝 없는 서로게이트가 나오는 사례는 JSON에 쓸 수 없어 넣지 않는다(Rust 시험이 따로 고정한다).
 * `localeCompare`는 소문자 영숫자 id에서만 쓴다(바이트 순서와 같다). 날짜가 잘못된 체크포인트 시각은 넣지 않는다(Rust는 가장 오래된 것으로 센다).
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-io/tests/vectors/gen-merge-preview-plan-vectors.ts
 * 임시 파일을 만들지 않는다. 진짜 git·docker·모델·GitHub를 쓰지 않는다(재생은 가짜다).
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { forgetPeer, MergePreviewBook, plainText, previewAfterCheckpoint, setAlternativeLookup, type PreviewParty, type ReplayResult } from '../../../../apps/studio/lib/server/merge-preview';
import type { MergePreviewEntry } from '../../../../apps/studio/lib/studio-events';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'merge-preview-plan-vectors.json');

// ── plainRanges ──────────────────────────────────────────────────────
const plainRanges: Array<[number, number]> = [];
{
  let start = -1;
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) {
      if (start >= 0) {
        plainRanges.push([start, cp - 1]);
        start = -1;
      }
      continue;
    }
    const char = String.fromCodePoint(cp);
    const out = plainText(char);
    const replaced = out === '?' && char !== '?';
    if (!replaced && out !== char) throw new Error(`U+${cp.toString(16)}: 바꾸지도 그대로 두지도 않았습니다: ${JSON.stringify(out)}`);
    if (replaced && start < 0) start = cp;
    if (!replaced && start >= 0) {
      plainRanges.push([start, cp - 1]);
      start = -1;
    }
  }
  if (start >= 0) plainRanges.push([start, 0x10ffff]);
}

// ── plain ────────────────────────────────────────────────────────────
const plainInputs: Array<[string, string]> = [
  ['empty', ''],
  ['ascii', 'src/app/page.tsx'],
  ['controls', 'a\u0000b\u0007c\nd\te\rf'],
  ['esc-keeps-tail', '\u001b[31mred'],
  ['del-c1', 'a\u007fb\u0085c\u009fd'],
  ['zero-width', 'a\u200bb\u200cc\u200dd\u200ee\u200ff'],
  ['bidi', 'evil\u202etxt.exe\u2066a\u2069'],
  ['line-sep', 'a b c'],
  ['bom-joiner', '\ufeffa\u2060b\u2064c'],
  ['soft-hyphen-kept', 'a­b'],
  ['alm-kept', 'a؜b᠎c'],
  ['nbsp-kept', 'a b　c'],
  ['korean', '가나다라마바사'],
  ['emoji', '😀😀'],
  ['exactly-200', 'x'.repeat(200)],
  ['201', 'y'.repeat(201)],
  ['199-controls-then-more', `${'\u0001'.repeat(199)}zzz`],
  ['200-korean', '가'.repeat(200)],
  ['201-korean', '가'.repeat(201)],
  ['emoji-100-fits', '😀'.repeat(100)],
  ['emoji-101-cut-clean', '😀'.repeat(101)],
  ['emoji-after-199-ascii-is-cut-mid-pair-skipped', `${'a'.repeat(198)}😀😀`],
  ['long-mixed', `${'a\u0000'.repeat(150)}end`],
  ['ellipsis-in-text', '…leading'],
];
const plain = plainInputs.map(([name, input]) => {
  const expected = plainText(input);
  if (!expected.isWellFormed()) return null;
  return { name, input, expected };
}).filter((entry): entry is { name: string; input: string; expected: string } => entry !== null);

// ── book ─────────────────────────────────────────────────────────────
type BookOp = { op: 'remember'; key: string; result: ReplayResult } | { op: 'result'; key: string } | { op: 'tell'; key: string };
const bookOps: BookOp[] = [];
const conflict = (n: number): ReplayResult => ({ kind: 'conflict', files: [`f${n}`], total: n });
bookOps.push({ op: 'result', key: 'k' });
bookOps.push({ op: 'remember', key: 'k', result: { kind: 'unknown', reason: 'x' } });
bookOps.push({ op: 'result', key: 'k' });
bookOps.push({ op: 'remember', key: 'k', result: { kind: 'clean' } });
bookOps.push({ op: 'result', key: 'k' });
bookOps.push({ op: 'remember', key: 'k', result: conflict(1) });
bookOps.push({ op: 'result', key: 'k' });
bookOps.push({ op: 'remember', key: 'k', result: { kind: 'unknown', reason: 'later' } });
bookOps.push({ op: 'result', key: 'k' });
bookOps.push({ op: 'tell', key: 'a' });
bookOps.push({ op: 'tell', key: 'a' });
bookOps.push({ op: 'tell', key: 'b' });
// 상한 1000: 오래된 것부터 버린다. 다시 기억하면 가장 새것이 된다
for (let n = 0; n < 1000; n++) bookOps.push({ op: 'remember', key: `r${n}`, result: conflict(n) });
bookOps.push({ op: 'result', key: 'k' });
bookOps.push({ op: 'result', key: 'r0' });
bookOps.push({ op: 'remember', key: 'r1', result: conflict(1001) });
bookOps.push({ op: 'remember', key: 'r1000', result: { kind: 'clean' } });
bookOps.push({ op: 'result', key: 'r1' });
bookOps.push({ op: 'result', key: 'r2' });
bookOps.push({ op: 'result', key: 'r3' });
bookOps.push({ op: 'remember', key: 'r1001', result: { kind: 'clean' } });
bookOps.push({ op: 'result', key: 'r3' });
bookOps.push({ op: 'result', key: 'r4' });
bookOps.push({ op: 'result', key: 'r1' });
// 알림 기록 상한 4000
for (let n = 0; n < 4000; n++) bookOps.push({ op: 'tell', key: `t${n}` });
bookOps.push({ op: 'tell', key: 't0' });
bookOps.push({ op: 'tell', key: 't1' });
bookOps.push({ op: 'tell', key: 't3999' });
bookOps.push({ op: 'tell', key: 'a' });
const book = new MergePreviewBook();
const bookOut = bookOps.map((step) => {
  if (step.op === 'remember') {
    book.remember(step.key, step.result);
    return null;
  }
  if (step.op === 'result') return book.result(step.key) ?? null;
  return book.tell(step.key);
});

// ── pairKeys ─────────────────────────────────────────────────────────
const pairInputs: Array<[string, string]> = [
  ['a', 'b'],
  ['b', 'a'],
  ['same', 'same'],
  ['abc', 'abd'],
  ['10', '9'],
  ['한', '가'],
  ['', 'x'],
  ['Z', 'a'],
  ['😀', '￿'],
];
const pairKeys = pairInputs.map(([a, b]) => ({ a, b, expected: MergePreviewBook.pairKey(a, b) }));

// ── scenarios ────────────────────────────────────────────────────────
interface PartySpec {
  id: string;
  projectId: string;
  owner?: string;
  label?: string;
  head?: { sha: string; at: string };
  alive?: boolean;
  entries?: MergePreviewEntry[];
}
type Effect = { op: 'kill'; id: string } | { op: 'head'; id: string; sha: string; at: string };
type Step =
  | { op: 'preview'; me: string; now?: string }
  | { op: 'head'; id: string; sha: string; at: string }
  | { op: 'noHead'; id: string }
  | { op: 'kill'; id: string }
  | { op: 'replay'; key: string; result: ReplayResult }
  | { op: 'forget'; id: string };
interface Scenario {
  name: string;
  limit?: number;
  alternatives?: string[][];
  alternativesThrow?: string[][];
  parties: PartySpec[];
  replays?: Record<string, ReplayResult>;
  effects?: Record<string, Effect[]>;
  steps: Step[];
}

const T = (n: number): string => `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`;
const NOW = '2026-02-02T00:00:00.000Z';
const sha = (n: string): string => `sha-${n}`;
const party = (id: string, n: string, at: number, extra: Partial<PartySpec> = {}): PartySpec => ({ id, projectId: 'proj', head: { sha: sha(n), at: T(at) }, ...extra });
const conflictOf = (...files: string[]): ReplayResult => ({ kind: 'conflict', files, total: files.length });

const scenarios: Scenario[] = [
  { name: 'alone', parties: [party('aaaa0001', 'a1', 1)], steps: [{ op: 'preview', me: 'aaaa0001' }] },
  {
    name: 'basic-conflict-both-notified',
    parties: [party('aaaa0001', 'a1', 1, { label: '로그인 작업' }), party('bbbb0002', 'b1', 2)],
    replays: { 'sha-a1|sha-b1': conflictOf('src/a.ts', 'src/b.ts') },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'conflict-not-renotified-and-cached',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2)],
    replays: { 'sha-a1|sha-b1': conflictOf('x.ts'), 'sha-b1|sha-a1': conflictOf('x.ts') },
    steps: [
      { op: 'preview', me: 'aaaa0001' },
      { op: 'preview', me: 'aaaa0001', now: '2026-03-03T00:00:00.000Z' },
      { op: 'preview', me: 'bbbb0002', now: '2026-04-04T00:00:00.000Z' },
    ],
  },
  {
    name: 'conflict-then-clean-notifies-both',
    parties: [party('aaaa0001', 'a1', 1, { label: 'A' }), party('bbbb0002', 'b1', 2, { label: 'B' })],
    replays: { 'sha-a1|sha-b1': conflictOf('x.ts'), 'sha-a2|sha-b1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'head', id: 'aaaa0001', sha: sha('a2'), at: T(3) }, { op: 'preview', me: 'aaaa0001', now: '2026-03-03T00:00:00.000Z' }],
  },
  {
    name: 'clean-without-previous-conflict-is-silent',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2)],
    replays: { 'sha-a1|sha-b1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'clean-after-conflict-told-only-once',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2)],
    replays: { 'sha-a1|sha-b1': conflictOf('x.ts'), 'sha-a2|sha-b1': { kind: 'clean' }, 'sha-a3|sha-b1': conflictOf('y.ts') },
    steps: [
      { op: 'preview', me: 'aaaa0001' },
      { op: 'head', id: 'aaaa0001', sha: sha('a2'), at: T(3) },
      { op: 'preview', me: 'aaaa0001', now: '2026-03-03T00:00:00.000Z' },
      { op: 'head', id: 'aaaa0001', sha: sha('a3'), at: T(4) },
      { op: 'preview', me: 'aaaa0001', now: '2026-04-04T00:00:00.000Z' },
      { op: 'head', id: 'aaaa0001', sha: sha('a2'), at: T(5) },
      { op: 'preview', me: 'aaaa0001', now: '2026-05-05T00:00:00.000Z' },
    ],
  },
  {
    name: 'selection-excludes-other-project-owner-dead-headless',
    parties: [
      party('aaaa0001', 'a1', 1, { owner: 'u1' }),
      party('bbbb0002', 'b1', 2, { owner: 'u1' }),
      party('cccc0003', 'c1', 3, { owner: 'u1', projectId: 'other' }),
      party('dddd0004', 'd1', 4, { owner: 'u2' }),
      party('eeee0005', 'e1', 5),
      party('ffff0006', 'f1', 6, { owner: 'u1', alive: false }),
      { id: 'gggg0007', projectId: 'proj', owner: 'u1' },
      party('hhhh0008', 'h1', 7, { owner: 'u1' }),
    ],
    replays: { 'sha-a1|sha-b1': { kind: 'clean' }, 'sha-a1|sha-h1': conflictOf('z.ts') },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'selection-no-owner-pairs-only-no-owner',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3, { owner: 'u1' })],
    replays: { 'sha-a1|sha-b1': conflictOf('q.ts') },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'alternatives-excluded',
    alternatives: [['aaaa0001', 'bbbb0002']],
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-c1': conflictOf('c.ts') },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'preview', me: 'bbbb0002', now: '2026-03-03T00:00:00.000Z' }],
  },
  {
    name: 'alternatives-lookup-throws-closes-pair',
    alternativesThrow: [['aaaa0001', 'bbbb0002']],
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-c1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'alternatives-lookup-skipped-when-earlier-filter-fails',
    alternativesThrow: [['aaaa0001', 'cccc0003']],
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3, { projectId: 'other' })],
    replays: { 'sha-a1|sha-b1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'order-newest-first-ties-by-id',
    parties: [party('aaaa0001', 'a1', 9), party('cccc0003', 'c1', 5), party('bbbb0002', 'b1', 5), party('dddd0004', 'd1', 7), party('eeee0005', 'e1', 1)],
    replays: { 'sha-a1|sha-d1': { kind: 'clean' }, 'sha-a1|sha-b1': { kind: 'clean' }, 'sha-a1|sha-c1': { kind: 'clean' }, 'sha-a1|sha-e1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'limit-overflow-marks-unknown',
    limit: 2,
    parties: [party('aaaa0001', 'a1', 0), ...['b', 'c', 'd', 'e', 'f'].map((letter, index) => party(`${letter.repeat(4)}000${index + 2}`, `${letter}1`, index + 1))],
    replays: { 'sha-a1|sha-f1': conflictOf('f.ts'), 'sha-a1|sha-e1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'preview', me: 'aaaa0001', now: '2026-03-03T00:00:00.000Z' }],
  },
  {
    name: 'default-limit-eight-of-ten',
    parties: [party('aaaa0001', 'a1', 0), ...Array.from({ length: 10 }, (_, index) => party(`p${String(index).padStart(3, '0')}`, `p${index}`, index + 1))],
    replays: Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`sha-a1|sha-p${index}`, { kind: 'clean' } as ReplayResult])),
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'unknown-not-remembered-notice-once-per-reason',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2)],
    replays: { 'sha-a1|sha-b1': { kind: 'unknown', reason: 'git 실패' } },
    steps: [
      { op: 'preview', me: 'aaaa0001' },
      { op: 'preview', me: 'aaaa0001', now: '2026-03-03T00:00:00.000Z' },
      { op: 'replay', key: 'sha-a1|sha-b1', result: { kind: 'unknown', reason: '다른 까닭' } },
      { op: 'preview', me: 'aaaa0001', now: '2026-04-04T00:00:00.000Z' },
      { op: 'preview', me: 'bbbb0002', now: '2026-05-05T00:00:00.000Z' },
    ],
  },
  {
    name: 'missing-replay-fixture-is-unknown',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2)],
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'late-result-me-killed',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-c1': conflictOf('x.ts'), 'sha-a1|sha-b1': conflictOf('y.ts') },
    effects: { 'sha-a1|sha-c1': [{ op: 'kill', id: 'aaaa0001' }] },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'late-result-me-new-head-drops-everything',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-c1': conflictOf('x.ts'), 'sha-a1|sha-b1': conflictOf('y.ts') },
    effects: { 'sha-a1|sha-c1': [{ op: 'head', id: 'aaaa0001', sha: sha('a2'), at: T(8) }] },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'late-result-peer-killed-skips-that-peer',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-c1': conflictOf('x.ts'), 'sha-a1|sha-b1': conflictOf('y.ts') },
    effects: { 'sha-a1|sha-c1': [{ op: 'kill', id: 'cccc0003' }] },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'late-result-peer-new-head-skips-that-peer',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-c1': conflictOf('x.ts'), 'sha-a1|sha-b1': conflictOf('y.ts') },
    effects: { 'sha-a1|sha-c1': [{ op: 'head', id: 'cccc0003', sha: sha('c2'), at: T(8) }] },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'peer-entries-replaced-not-appended',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-b1': conflictOf('x.ts'), 'sha-a1|sha-c1': { kind: 'clean' }, 'sha-b1|sha-c1': conflictOf('w.ts') },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'preview', me: 'bbbb0002', now: '2026-03-03T00:00:00.000Z' }],
  },
  {
    name: 'mine-entries-rebuilt-vanished-peer-dropped',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-b1': conflictOf('x.ts'), 'sha-a1|sha-c1': conflictOf('y.ts'), 'sha-a2|sha-c1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'kill', id: 'bbbb0002' }, { op: 'head', id: 'aaaa0001', sha: sha('a2'), at: T(5) }, { op: 'preview', me: 'aaaa0001', now: '2026-03-03T00:00:00.000Z' }],
  },
  {
    name: 'me-dead-or-headless-does-nothing',
    parties: [party('aaaa0001', 'a1', 1, { alive: false }), party('bbbb0002', 'b1', 2), { id: 'cccc0003', projectId: 'proj' }],
    replays: { 'sha-b1|sha-a1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'preview', me: 'cccc0003' }],
  },
  {
    name: 'plain-text-in-labels-files-reasons',
    parties: [
      party('aaaa0001', 'a1', 1, { label: '  \u0085앞\u001b[31m뒤  ' }),
      party('bbbb0002', 'b1', 2, { label: '\ufeff   \u2028' }),
      party('cccc0003', 'c1', 3, { label: `${'긴'.repeat(150)}\u202e${'이름'.repeat(40)}` }),
    ],
    replays: {
      'sha-a1|sha-b1': conflictOf('a\u0000b.ts', 'evil\u202etxt.exe', `${'d/'.repeat(120)}x.ts`),
      'sha-a1|sha-c1': { kind: 'unknown', reason: `실패\u0007\n${'원인'.repeat(150)}` },
    },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'conflict-files-over-five-and-total',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2)],
    replays: { 'sha-a1|sha-b1': { kind: 'conflict', files: ['1', '2', '3', '4', '5', '6', '7'], total: 120 } },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'conflict-exactly-five-no-more-text',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2)],
    replays: { 'sha-a1|sha-b1': { kind: 'conflict', files: ['1', '2', '3', '4', '5'], total: 5 } },
    steps: [{ op: 'preview', me: 'aaaa0001' }],
  },
  {
    name: 'unchanged-entries-not-rewritten-but-at-follows-set',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2)],
    replays: { 'sha-a1|sha-b1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'preview', me: 'aaaa0001', now: '2026-03-03T00:00:00.000Z' }],
  },
  {
    name: 'forget-peer-removes-from-others',
    parties: [party('aaaa0001', 'a1', 1), party('bbbb0002', 'b1', 2), party('cccc0003', 'c1', 3)],
    replays: { 'sha-a1|sha-b1': conflictOf('x.ts'), 'sha-a1|sha-c1': conflictOf('y.ts') },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'forget', id: 'aaaa0001' }, { op: 'forget', id: 'zzzz9999' }],
  },
  {
    name: 'preloaded-entries-kept-when-no-change',
    parties: [
      party('aaaa0001', 'a1', 1),
      party('bbbb0002', 'b1', 2, { entries: [{ peer: 'zzzz', mine: 'm', theirs: 't', at: T(1), state: 'clean' }, { peer: 'aaaa0001', mine: sha('b1'), theirs: sha('a0'), at: T(1), state: 'conflict', files: ['old.ts'], total: 1 }] }),
    ],
    replays: { 'sha-a1|sha-b1': { kind: 'clean' } },
    steps: [{ op: 'preview', me: 'aaaa0001' }, { op: 'forget', id: 'aaaa0001' }],
  },
];

interface ScenarioStep {
  replayCalls: string[][];
  notices: Array<{ party: string; text: string }>;
  entries: Record<string, MergePreviewEntry[]>;
  entriesWrites: Record<string, number>;
}

async function runScenario(scenario: Scenario): Promise<ScenarioStep[]> {
  const state = new Map<string, { spec: PartySpec; alive: boolean; head?: { sha: string; at: string }; entries: MergePreviewEntry[] }>();
  for (const spec of scenario.parties) state.set(spec.id, { spec, alive: spec.alive ?? true, ...(spec.head ? { head: { ...spec.head } } : {}), entries: (spec.entries ?? []).map((entry) => ({ ...entry })) });
  const replayTable = new Map(Object.entries(scenario.replays ?? {}));
  const pairIn = (list: string[][] | undefined, a: string, b: string): boolean => (list ?? []).some(([x, y]) => (x === a && y === b) || (x === b && y === a));
  setAlternativeLookup(
    scenario.alternatives || scenario.alternativesThrow
      ? (a, b) => {
          if (pairIn(scenario.alternativesThrow, a, b)) throw new Error('조회 실패');
          return pairIn(scenario.alternatives, a, b);
        }
      : undefined,
  );
  let notices: Array<{ party: string; text: string }> = [];
  let calls: string[][] = [];
  const writes: Record<string, number> = {};
  const parties = (): PreviewParty[] =>
    [...state.values()].map(({ spec }) => {
      const mine = state.get(spec.id)!;
      return {
        id: spec.id,
        projectId: spec.projectId,
        ...(spec.owner ? { owner: spec.owner } : {}),
        ...(spec.label ? { label: spec.label } : {}),
        head: () => (mine.head ? { ...mine.head } : undefined),
        gitDir: `/git/${spec.id}`,
        alive: () => mine.alive,
        entries: () => mine.entries,
        setEntries: (entries) => {
          writes[spec.id] = (writes[spec.id] ?? 0) + 1;
          mine.entries = entries;
        },
        notice: (text) => notices.push({ party: spec.id, text }),
      };
    });
  const book = new MergePreviewBook();
  const out: ScenarioStep[] = [];
  const snapshot = (): ScenarioStep => {
    const step: ScenarioStep = { replayCalls: calls, notices, entries: Object.fromEntries([...state.entries()].map(([id, value]) => [id, JSON.parse(JSON.stringify(value.entries)) as MergePreviewEntry[]])), entriesWrites: { ...writes } };
    calls = [];
    notices = [];
    for (const key of Object.keys(writes)) delete writes[key];
    return step;
  };
  for (const step of scenario.steps) {
    if (step.op === 'preview') {
      const all = parties();
      await previewAfterCheckpoint({
        me: all.find((candidate) => candidate.id === step.me)!,
        all,
        book,
        ...(scenario.limit !== undefined ? { limit: scenario.limit } : {}),
        now: () => step.now ?? NOW,
        replay: async (a, b) => {
          const key = `${a.head}|${b.head}`;
          calls.push([a.gitDir, a.head, b.gitDir, b.head]);
          for (const effect of scenario.effects?.[key] ?? []) {
            const target = state.get(effect.id)!;
            if (effect.op === 'kill') target.alive = false;
            else target.head = { sha: effect.sha, at: effect.at };
          }
          return replayTable.get(key) ?? { kind: 'unknown', reason: `시험 재생 결과가 없습니다: ${key}` };
        },
      });
    } else if (step.op === 'head') state.get(step.id)!.head = { sha: step.sha, at: step.at };
    else if (step.op === 'noHead') delete state.get(step.id)!.head;
    else if (step.op === 'kill') state.get(step.id)!.alive = false;
    else if (step.op === 'replay') replayTable.set(step.key, step.result);
    else forgetPeer(parties(), step.id);
    out.push(snapshot());
  }
  setAlternativeLookup(undefined);
  return out;
}

const originalError = console.error;
console.error = (): void => {};
const scenarioOut: unknown[] = [];
for (const scenario of scenarios) scenarioOut.push({ ...scenario, expected: await runScenario(scenario) });
console.error = originalError;

for (const item of scenarioOut as Array<{ name: string; expected: ScenarioStep[] }>) {
  if (!JSON.stringify(item.expected).isWellFormed()) throw new Error(`짝 없는 서로게이트: ${item.name}`);
}
const json = JSON.stringify({ generator: 'gen-merge-preview-plan-vectors.ts', plainRanges, plain, book: { ops: bookOps, expected: bookOut }, pairKeys, now: NOW, scenarios: scenarioOut }, null, 1);
if (/\\ud[89a-f][0-9a-f]{2}/i.test(json.replace(/\\ud[89ab][0-9a-f]{2}\\ud[c-f][0-9a-f]{2}/gi, ''))) throw new Error('짝 없는 서로게이트가 벡터에 들어갔습니다');
writeFileSync(OUT, `${json}\n`);
console.log(`wrote ${plainRanges.length} ranges, ${plain.length} plain, ${bookOps.length} book ops, ${pairKeys.length} pair keys, ${scenarioOut.length} scenarios to ${OUT}`);
