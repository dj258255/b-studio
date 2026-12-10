/**
 * 체크포인트 저장 상태 부품(H6d-1, ADR-320)의 벡터 생성기. 기대값은 진짜 TS가 만든다. 손으로 쓰지 않는다.
 *
 * 한 파일(checkpoint-state-vectors.json)에 네 묶음을 얼린다. Rust(tests/engine_checkpoint_state.rs)가 같은 입력으로 같은 결과를 내는지 견준다.
 *  1. evidenceBase     `evidenceBaseCheckpoint`(sessions.ts)를 진짜로 불러 체크포인트 목록마다 고른 sha(없으면 null)
 *  2. evidenceNeutral  `isEvidenceNeutralCheckpoint`(내보내지 않는다): `evidenceBaseCheckpoint([후보, 표지])`가 후보를 돌려주면 후보는 중립이 아니다(표지는 늘 중립이 아니다)
 *  3. gatedTrailer     `saveCheckpoint`(sessions.ts)가 `gatedCheckpoints`에 sha를 더하는 조건. 줄을 그대로 옮겼고 시작할 때 `sessions.ts`에 글자 그대로 있는지 확인한다(`DRIFT_GUARD`)
 *  4. gatedRead        저장 파일을 읽을 때의 `data.gatedCheckpoints` 처리(`Array.isArray` + 글자만 거름). 같은 이유로 줄을 옮겼다
 *
 * `sessions.ts`를 진짜로 가져온다(`evidenceBaseCheckpoint`만 내보낸다). 가져오기만 하고 세션을 만들거나 모델·docker·GitHub·네트워크를 부르지 않는다.
 * 기계마다 다른 값(시각·경로·sha)은 쓰지 않는다: 체크포인트의 sha는 사례 안에서 `c0`, `c1`처럼 이름이고, 읽기 사례의 sha는 글자 고정 값이다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-checkpoint-state-vectors.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const HERE = import.meta.dirname;
const OUT = process.env.VECTOR_OUT ?? path.join(HERE, 'checkpoint-state-vectors.json');
const SESSIONS_TS = path.join(HERE, '../../../../apps/studio/lib/server/sessions.ts');

const DRIFT_GUARD = [
  // saveCheckpoint
  '  if (trailers.some((trailer) => trailer.startsWith(`${WORKFLOW_TRAILER}:`))) session.gatedCheckpoints = [...(session.gatedCheckpoints ?? []), checkpoint.sha];',
  // 저장 파일을 읽는 자리
  '    if (Array.isArray(data.gatedCheckpoints)) session.gatedCheckpoints = data.gatedCheckpoints.filter((sha): sha is string => typeof sha === \'string\');',
  // evidenceBaseCheckpoint
  '  return checkpoints.find((checkpoint) => !isEvidenceNeutralCheckpoint(checkpoint)) ?? checkpoints[checkpoints.length - 1];',
  // isEvidenceNeutralCheckpoint
  "    checkpoint.verify === 'docs' &&",
  '    (checkpoint.outsideFiles ?? 0) === 0 &&',
  '    checkpoint.files !== undefined &&',
  '    checkpoint.files.length > 0 &&',
  '    checkpoint.files.every((file) => EVIDENCE_NEUTRAL_FILES.has(file))',
  'const EVIDENCE_NEUTRAL_FILES: ReadonlySet<string> = new Set([REQUIREMENTS_FILE, REQUIREMENT_ISSUES_FILE]);',
];
const sessionsSource = readFileSync(SESSIONS_TS, 'utf8');
for (const line of DRIFT_GUARD) {
  if (!sessionsSource.includes(line)) {
    console.error(`sessions.ts에서 옮긴 줄을 찾지 못해 멈춥니다(생성기를 sessions.ts에 맞춰 고치세요): ${line}`);
    process.exit(1);
  }
}

const { evidenceBaseCheckpoint } = await import('../../../../apps/studio/lib/server/sessions');
const { WORKFLOW_TRAILER } = await import('../../../../packages/agent/src/index');

interface Cp {
  sha: string;
  verify?: string;
  files?: string[];
  outsideFiles?: number | null | string;
}
const cp = (sha: string, rest: Omit<Cp, 'sha'> = {}): Cp => ({ sha, ...rest });
const REQ = 'docs/requirements.md';
const ISSUES = 'docs/requirements.issues.json';

// ── 1. evidenceBase ──
const baseCases: { name: string; checkpoints: Cp[] }[] = [
  { name: '빈 목록', checkpoints: [] },
  { name: '코드 체크포인트 하나', checkpoints: [cp('c0', { files: ['app/a.ts'] })] },
  { name: '맨 앞이 요구사항 문서 체크포인트면 건너뛴다', checkpoints: [cp('c0', { verify: 'docs', files: [REQ] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '이슈 발행 기록도 건너뛴다', checkpoints: [cp('c0', { verify: 'docs', files: [ISSUES] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '둘을 함께 바꾼 것도 건너뛴다', checkpoints: [cp('c0', { verify: 'docs', files: [REQ, ISSUES] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '문서 체크포인트가 여럿 쌓여도 첫 코드 체크포인트', checkpoints: [cp('c0', { verify: 'docs', files: [REQ] }), cp('c1', { verify: 'docs', files: [ISSUES] }), cp('c2', { files: ['app/a.ts'] }), cp('c3', { files: ['app/b.ts'] })] },
  { name: '전부 문서면 가장 오래된 것', checkpoints: [cp('c0', { verify: 'docs', files: [REQ] }), cp('c1', { verify: 'docs', files: [ISSUES] }), cp('c2', { verify: 'docs', files: [REQ] })] },
  { name: '문서 표시가 있어도 다른 문서를 바꿨으면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs', files: ['docs/api.md'] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '요구사항 문서와 다른 문서를 함께 바꾸면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs', files: [REQ, 'docs/api.md'] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '문서 표시가 없으면 요구사항 문서만 바꿔도 건너뛰지 않는다', checkpoints: [cp('c0', { files: [REQ] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: 'light 표시는 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'light', files: [REQ] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '표시 글자가 다르면(대문자) 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'Docs', files: [REQ] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '파일 목록을 모르면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs' }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '파일 목록이 비었으면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs', files: [] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '폴더 밖도 바꿨으면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs', files: [REQ], outsideFiles: 2 }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '폴더 밖 변경 수가 0이면 건너뛴다', checkpoints: [cp('c0', { verify: 'docs', files: [REQ], outsideFiles: 0 }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '폴더 밖 변경 수가 null이면 0으로 읽어 건너뛴다', checkpoints: [cp('c0', { verify: 'docs', files: [REQ], outsideFiles: null }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '폴더 밖 변경 수가 글자 0이면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs', files: [REQ], outsideFiles: '0' }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '파일 이름 대소문자가 다르면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs', files: ['Docs/Requirements.md'] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '앞뒤 공백이 붙은 이름이면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs', files: [`${REQ} `] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: './를 붙인 이름이면 건너뛰지 않는다', checkpoints: [cp('c0', { verify: 'docs', files: [`./${REQ}`] }), cp('c1', { files: ['app/a.ts'] })] },
  { name: '코드 체크포인트 뒤의 문서 체크포인트는 기준이 아니다', checkpoints: [cp('c0', { files: ['app/a.ts'] }), cp('c1', { verify: 'docs', files: [REQ] })] },
];
const evidenceBase = baseCases.map((testCase) => ({ ...testCase, expected: evidenceBaseCheckpoint(testCase.checkpoints)?.sha ?? null }));

// ── 2. evidenceNeutral ──
const SENTINEL: Cp = { sha: 'sentinel' };
const neutralCases = baseCases.flatMap((testCase) => testCase.checkpoints.map((checkpoint, index) => ({ name: `${testCase.name} #${index}`, checkpoint })));
const evidenceNeutral = neutralCases.map((testCase) => ({ ...testCase, expected: evidenceBaseCheckpoint([testCase.checkpoint, SENTINEL])?.sha !== testCase.checkpoint.sha }));

// ── 3. gatedTrailer: saveCheckpoint의 조건을 그대로 옮겼다 ──
const gatedByTrailers = (trailers: string[]): boolean => trailers.some((trailer) => trailer.startsWith(`${WORKFLOW_TRAILER}:`));
const trailerCases: { name: string; trailers: string[] }[] = [
  { name: '통과한 단계가 있다', trailers: ['Workflow-Passed: implement, run'] },
  { name: '통과한 단계가 없다(none)', trailers: ['Workflow-Passed: none'] },
  { name: '값이 빈 트레일러', trailers: ['Workflow-Passed:'] },
  { name: '트레일러가 없다', trailers: [] },
  { name: '다른 트레일러만 있다', trailers: ['Workflow-Verify: docs', 'Workflow-Incomplete: max_turns'] },
  { name: '여러 줄 가운데 하나', trailers: ['Workflow-Verify: light', 'Workflow-Passed: run', 'Workflow-Impact: {}'] },
  { name: '키 대소문자가 다르다', trailers: ['workflow-passed: run'] },
  { name: '앞에 공백이 있다', trailers: [' Workflow-Passed: run'] },
  { name: '콜론이 없다', trailers: ['Workflow-Passed run'] },
  { name: '콜론 앞에 공백이 있다', trailers: ['Workflow-Passed : run'] },
  { name: '키 뒤에 글자가 더 붙었다', trailers: ['Workflow-Passed-Extra: run'] },
  { name: '값 안에 키가 들어 있다', trailers: ['Note: Workflow-Passed: run'] },
  { name: '전각 콜론', trailers: ['Workflow-Passed： run'] },
];
const gatedTrailer = trailerCases.map((testCase) => ({ ...testCase, expected: gatedByTrailers(testCase.trailers) }));

// ── 4. gatedRead: 저장 파일을 읽는 자리의 줄을 그대로 옮겼다 ──
const readGated = (data: { gatedCheckpoints?: unknown }): string[] | undefined => (Array.isArray(data.gatedCheckpoints) ? data.gatedCheckpoints.filter((sha): sha is string => typeof sha === 'string') : undefined);
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const readCases: { name: string; value?: unknown; hasKey: boolean }[] = [
  { name: '키가 없다', hasKey: false },
  { name: '글자 둘', value: [A, B], hasKey: true },
  { name: '빈 배열', value: [], hasKey: true },
  { name: '글자가 아닌 것이 섞였다', value: [A, 1, null, { sha: B }, true, [B], B], hasKey: true },
  { name: '배열이 아니라 글자', value: A, hasKey: true },
  { name: '배열이 아니라 객체', value: { [A]: true }, hasKey: true },
  { name: 'null', value: null, hasKey: true },
  { name: '숫자', value: 1, hasKey: true },
  { name: 'true', value: true, hasKey: true },
  { name: '같은 sha가 두 번', value: [A, A], hasKey: true },
];
const gatedRead = readCases.map((testCase) => ({ ...testCase, expected: readGated(testCase.hasKey ? { gatedCheckpoints: testCase.value } : {}) ?? null }));

writeFileSync(OUT, `${JSON.stringify({ evidenceBase, evidenceNeutral, gatedTrailer, gatedRead }, null, 1)}\n`);
console.log(`checkpoint-state 벡터: evidenceBase ${evidenceBase.length}, evidenceNeutral ${evidenceNeutral.length}, gatedTrailer ${gatedTrailer.length}, gatedRead ${gatedRead.length}`);
