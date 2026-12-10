/**
 * 체크포인트 저장의 커밋 입력 조립(H6d-2a, ADR-322)의 벡터 생성기. 기대값은 진짜 TS가 만든다. 손으로 쓰지 않는다.
 *
 * 한 파일(checkpoint-commit-vectors.json)에 두 묶음을 얼린다. Rust(tests/engine_checkpoint_commit.rs)가 같은 입력으로 같은 결과를 내는지 견준다.
 *  1. texts    `checkpointBody(passed, false, { unguardedWrites })`와 `checkpointTrailers(passed)`(session-text.ts)를 진짜로 불러 만든 본문과 트레일러.
 *              Rust의 `checkpoint_texts(facts)`는 입력을 TS의 `reportJsonOf`·`checksOf`와 같게 풀어 쓴다(보고서 JSON·검사 JSON). 그 접착이 같은지가 이 묶음이 보는 것이다.
 *  2. subject  `saveCheckpoint`(sessions.ts 2168)의 제목 줄: `conventionalCommits ? generateCommitSubject(request, changes, summary, { requestIsAnswer }) : `요청: ${request}``.
 *              그 줄을 그대로 옮겼고 시작할 때 `sessions.ts`에 글자 그대로 있는지 확인한다(`DRIFT_GUARD`).
 *
 * 기계마다 다른 값(시각·경로·sha)은 쓰지 않는다. 모델·docker·GitHub·네트워크를 부르지 않는다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-checkpoint-commit-vectors.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const HERE = import.meta.dirname;
const OUT = process.env.VECTOR_OUT ?? path.join(HERE, 'checkpoint-commit-vectors.json');
const SESSIONS_TS = path.join(HERE, '../../../../apps/studio/lib/server/sessions.ts');

const DRIFT_GUARD = [
  // saveCheckpoint의 제목 줄
  '  const subject = session.project.spec.checkpoints.conventionalCommits ? generateCommitSubject(request, changes, summary, { requestIsAnswer }) : `요청: ${request}`;',
];
const sessionsSource = readFileSync(SESSIONS_TS, 'utf8');
for (const line of DRIFT_GUARD) {
  if (!sessionsSource.includes(line)) {
    console.error(`sessions.ts에서 옮긴 줄을 찾지 못해 멈춥니다(생성기를 sessions.ts에 맞춰 고치세요): ${line}`);
    process.exit(1);
  }
}

const { checkpointBody, checkpointTrailers } = await import('../../../../apps/studio/lib/server/session-text');
const { generateCommitSubject } = await import('../../../../packages/agent/src/index');
const { encodeNative } = await import('../../../../packages/sandbox/src/index');

// ── 1. texts ──
const SYNC = { elapsedMs: 1250 };
// 보고서가 알아볼 수 있는 모양이 되도록 목록 필드를 모두 채운다(빠지면 본문은 "모양이 어긋남" 글 하나로 접힌다)
const FULL = { sync: SYNC, restarted: [], contracts: [], unverifiedFiles: [], skippedOff: [], addedAddons: [], secretLeaks: [] };
const REPORTS: { name: string; report: unknown }[] = [
  { name: '보고서 없음', report: undefined },
  { name: '통과 보고서', report: { ok: true, ...FULL } },
  { name: '실패 보고서', report: { ok: false, ...FULL, platformFailure: '도커가 멈췄습니다' } },
  { name: '모양이 어긋난 보고서(sync 없음)', report: { ok: true } },
  {
    name: '계약 차이가 있는 보고서',
    report: { ok: true, ...FULL, contracts: [{ service: 'api', changes: [{ kind: 'schema-added', target: 'User', breaking: false }] }] },
  },
  { name: '계약 검사가 실패한 보고서', report: { ok: false, ...FULL, contracts: [{ service: 'web', error: '읽지 못함' }] } },
  { name: '계약이 비어 있다', report: { ok: true, ...FULL } },
  {
    name: '깨는 계약 변경이 있는 보고서(allowBreaking=false여야 한다)',
    report: { ok: false, ...FULL, contracts: [{ service: 'api', changes: [{ kind: 'schema-removed', target: 'Order', breaking: true }] }] },
  },
];
const CHECKS: { name: string; checks: unknown }[] = [
  { name: '검사 없음', checks: undefined },
  { name: '빈 검사', checks: [] },
  { name: '실패한 검사', checks: [{ stage: 'test', name: 't1', ok: false, detail: '실패' }] },
];
const SUMMARIES = ['', '버튼을 고쳤습니다\n둘째 줄'];
const STAGES: string[][] = [[], ['implement', 'run']];
const VARIANTS: { verify?: string; incomplete?: string }[] = [{}, { verify: 'light', incomplete: 'max_turns' }, { verify: 'docs' }];

const texts: unknown[] = [];
for (const { report } of REPORTS) {
  for (const { checks } of CHECKS) {
    for (const summary of SUMMARIES) {
      for (const passedStages of STAGES) {
        for (const variant of VARIANTS) {
          for (const verifyAttempts of [0, 2]) {
            for (const unguardedWrites of [false, true]) {
              const result = { report, checks, summary, verifyAttempts, passedStages, ...variant } as never;
              texts.push({
                reportJson: report ? encodeNative(report) : null,
                checksJson: encodeNative(((checks as { stage?: string; name: string; ok: boolean; detail?: string }[] | undefined) ?? []).map((check) => ({ stage: check.stage, name: check.name, ok: check.ok, detail: check.detail }))),
                summary,
                passedStages,
                verify: variant.verify ?? null,
                incomplete: variant.incomplete ?? null,
                verifyAttempts,
                unguardedWrites,
                body: checkpointBody(result, false, { unguardedWrites }),
                trailers: checkpointTrailers(result),
              });
            }
          }
        }
      }
    }
  }
}

// ── 2. subject: saveCheckpoint의 제목 줄을 그대로 옮겼다 ──
const subjectOf = (conventionalCommits: boolean, request: string, changes: { file: string; change: 'added' | 'modified' | 'deleted' }[], summary: string, requestIsAnswer: boolean): string =>
  conventionalCommits ? generateCommitSubject(request, changes, summary, { requestIsAnswer }) : `요청: ${request}`;
const REQUESTS = ['버튼 색을 바꿔 줘', '로그인 오류를 고쳐 줘\n자세한 설명', '', 'Fix the login bug', 'README에 설치 방법을 적어 줘'];
const CHANGE_SETS: { file: string; change: 'added' | 'modified' | 'deleted' }[][] = [
  [],
  [{ file: 'src/login.ts', change: 'modified' }],
  [{ file: 'docs/guide.md', change: 'added' }],
  [{ file: 'src/a.test.ts', change: 'added' }, { file: 'src/a.ts', change: 'added' }],
  [{ file: 'old.ts', change: 'deleted' }],
];
const subject: unknown[] = [];
for (const conventionalCommits of [true, false]) {
  for (const request of REQUESTS) {
    for (const changes of CHANGE_SETS) {
      for (const summary of ['', '로그인 버튼을 고쳤습니다\n\n## 바뀐 점\n- 색']) {
        for (const requestIsAnswer of [false, true]) {
          subject.push({ conventionalCommits, request, changes, summary, requestIsAnswer, expected: subjectOf(conventionalCommits, request, changes, summary, requestIsAnswer) });
        }
      }
    }
  }
}

writeFileSync(OUT, `${JSON.stringify({ texts, subject }, null, 1)}\n`);
console.log(`checkpoint-commit 벡터: texts ${texts.length}, subject ${subject.length}`);
