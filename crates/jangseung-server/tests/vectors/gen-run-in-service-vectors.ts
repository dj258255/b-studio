/**
 * `run_in_service` 출력 조립 벡터 생성기(H7b-3, ADR-293, #1638). 기대값은 진짜 TS(`packages/agent/src/tools.ts`의 `executeTool`의 `run_in_service` 갈래 +
 * `tool-output.ts`의 `clipCommandOutput`)가 만든다. 손으로 쓰지 않는다.
 *
 * 가짜 샌드박스의 `exec`가 정해 둔 종료 코드·stdout·stderr를 돌려주고(`redact`는 그대로 돌려준다: Rust 세션은 시크릿을 쥐지 않는다),
 * `selfCheck`를 lean/full로 바꿔 부른다. 낸 것은 `ok`·`content`·`rawChars`다. 기계에 달린 값은 없다. 진짜 docker·모델·네트워크를 쓰지 않는다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-run-in-service-vectors.ts
 * `pnpm build:native`가 먼저 필요하다.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { executeTool, type ToolContext } from '../../../../packages/agent/src/tools';
import { createToolResultCache } from '../../../../packages/agent/src/tool-output';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'run-in-service-vectors.json');

const service = { source: 'managed', template: 'nextjs', path: 'app', port: 3000 };
const project = { root: '/w', spec: {}, managed: [['app', service]], composeServices: ['app'], secrets: [] };

const lines = (count: number, tag: string) => Array.from({ length: count }, (_, i) => `${tag} 줄 ${i}`).join('\n');
const cases: { name: string; exitCode: number; stdout: string; stderr: string }[] = [
  { name: '빈 출력 성공', exitCode: 0, stdout: '', stderr: '' },
  { name: '짧은 성공', exitCode: 0, stdout: 'hello\n', stderr: '' },
  { name: '짧은 실패', exitCode: 2, stdout: '', stderr: 'boom\n' },
  { name: '800자 바로 아래 성공', exitCode: 0, stdout: 'a'.repeat(700), stderr: '' },
  { name: '800자를 넘는 성공(lean은 자른다)', exitCode: 0, stdout: lines(80, 'out'), stderr: 'warn\n' },
  { name: '6000자 안쪽의 긴 실패', exitCode: 1, stdout: lines(100, 'out'), stderr: lines(20, 'err') },
  { name: '6000자를 넘는 실패', exitCode: 1, stdout: lines(900, 'out'), stderr: lines(300, 'err') },
  { name: '6000자를 넘는 성공', exitCode: 0, stdout: lines(900, 'out'), stderr: lines(300, 'err') },
  { name: '비ASCII(한글)', exitCode: 0, stdout: '한글 출력 '.repeat(200), stderr: '' },
  { name: '서로게이트 쌍(이모지)이 경계에 걸린다', exitCode: 1, stdout: '😀'.repeat(4000), stderr: '😀' },
  { name: '서로게이트 쌍이 예산 경계에 걸린다(성공)', exitCode: 0, stdout: 'x' + '😀'.repeat(900), stderr: '' },
  { name: '종료 코드 127', exitCode: 127, stdout: '', stderr: 'sh: nope: not found\n' },
  { name: '종료 코드 137(죽임)', exitCode: 137, stdout: 'partial', stderr: '' },
  { name: '종료 코드 음수', exitCode: -1, stdout: '', stderr: 'x' },
  { name: 'CRLF와 NUL', exitCode: 0, stdout: 'a\r\nb\u0000c\r\n', stderr: '\u0000' },
  { name: '정확히 800자가 되는 성공 원문', exitCode: 0, stdout: 'z'.repeat(800 - 'exit code 0\n--- stdout\n'.length - '\n--- stderr\n'.length), stderr: '' },
  { name: '정확히 6000자가 되는 실패 원문', exitCode: 3, stdout: 'z'.repeat(6000 - 'exit code 3\n--- stdout\n'.length - '\n--- stderr\n'.length), stderr: '' },
  { name: '6001자가 되는 실패 원문', exitCode: 3, stdout: 'z'.repeat(6001 - 'exit code 3\n--- stdout\n'.length - '\n--- stderr\n'.length), stderr: '' },
];

const out = [];
for (const item of cases) {
  for (const selfCheck of ['lean', 'full'] as const) {
    const context = {
      project,
      selfCheck,
      workspace: {},
      sandbox: { exec: async () => ({ exitCode: item.exitCode, stdout: item.stdout, stderr: item.stderr }), redact: (text: string) => text },
      fetcher: () => { throw new Error('unused'); },
      toolResults: createToolResultCache(),
    } as unknown as ToolContext;
    const outcome = await executeTool('run_in_service', { service: 'app', command: ['x'] }, context);
    out.push({ name: item.name, selfCheck, exitCode: item.exitCode, stdout: item.stdout, stderr: item.stderr, ok: outcome.ok, content: outcome.content, rawChars: outcome.rawChars ?? null });
  }
}

writeFileSync(OUT, `${JSON.stringify({ cases: out }, null, 1)}\n`);
console.log(`${out.length}개를 ${OUT}에 썼습니다`);
