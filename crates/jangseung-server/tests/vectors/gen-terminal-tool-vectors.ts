/**
 * 터미널 도구 호출 공통 처리 벡터 생성기(H7b-2, ADR-292, #1636). 기대값은 진짜 TS(`packages/agent/src/tools.ts`의 `executeTool`, `tool-output.ts`의 `dedupeResult`)가 만든다. 손으로 쓰지 않는다.
 *
 * - `calls`: 호출마다 `executeTool(name, input, context)`를 **가짜 샌드박스**로 부른다. 가짜 샌드박스의 메서드는 불리면 `reached`를 세우고 던진다(진짜 실행은 하지 않는다).
 *   정책 거절·입력 검사·서비스 이름 허용은 본체 앞에서 끝나므로 `reached: false`이고 `content`가 Rust의 글과 같아야 한다. 본체까지 닿은 칸(`reached: true`)은 Rust가 통과(`Verdict::Run`)로 판정해야 한다.
 *   `policy`는 `onPolicyDecision`으로 받은 결정 목록(Rust가 내는 `policy` 이벤트와 견준다).
 * - `dedupe`: `dedupeResult` 호출 열(도구 이름·입력·본문)마다 TS가 돌려준 본문. Rust의 `ToolResultCache::dedupe`와 견준다.
 * 기계에 달린 값은 없다. 진짜 docker·모델·네트워크·임시 폴더를 쓰지 않는다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-terminal-tool-vectors.ts
 * `pnpm build:native`가 먼저 필요하다.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { executeTool, type ToolContext } from '../../../../packages/agent/src/tools';
import { scopedExecutionPolicy } from '../../../../packages/agent/src/workflow';
import { createToolResultCache, dedupeResult } from '../../../../packages/agent/src/tool-output';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'terminal-tool-vectors.json');

const service = { source: 'managed', template: 'nextjs', path: 'app', port: 3000 };
const baseProject = (workflow?: Record<string, unknown>) => ({
  root: '/w',
  spec: workflow ? { workflow } : {},
  managed: [['app', service], ['web', service]],
  composeServices: ['app', 'web', 'db'],
  secrets: [],
});

interface Call {
  name: string;
  tool: string;
  input: unknown;
  workflow?: Record<string, unknown>;
}

const calls: Call[] = [
  { name: '통과: run_in_service', tool: 'run_in_service', input: { service: 'app', command: ['ls', '-la'] } },
  { name: '기본 금지 명령 docker', tool: 'run_in_service', input: { service: 'app', command: ['docker', 'ps'] } },
  { name: '기본 금지 명령 git push', tool: 'run_in_service', input: { service: 'app', command: ['git', 'push'] } },
  { name: '셸 감싸개 안의 금지 명령', tool: 'run_in_service', input: { service: 'app', command: ['sh', '-c', 'psql -c 1'] } },
  { name: '선언한 금지 명령', tool: 'run_in_service', input: { service: 'app', command: ['make', 'release'] }, workflow: { deniedCommands: ['make release'] } },
  { name: 'gradle --stop', tool: 'run_in_service', input: { service: 'app', command: ['./gradlew', '--stop'] } },
  { name: '허용 도구 목록 밖', tool: 'service_stats', input: {}, workflow: { allowedTools: ['service_logs'] } },
  { name: '허용 도구 목록 안', tool: 'service_logs', input: { service: 'app', lines: 5 }, workflow: { allowedTools: ['service_logs'] } },
  { name: '승인이 필요한 도구', tool: 'service_stats', input: {}, workflow: { requireApprovalFor: ['service_stats'] } },
  { name: '입력이 객체가 아님(배열)', tool: 'service_stats', input: [] },
  { name: '입력이 객체가 아님(글)', tool: 'service_stats', input: 'x' },
  { name: 'service가 글이 아님', tool: 'run_in_service', input: { service: 1, command: ['a'] } },
  { name: 'service가 없음', tool: 'run_in_service', input: { command: ['a'] } },
  { name: '모르는 서비스', tool: 'run_in_service', input: { service: 'db', command: ['a'] } },
  { name: '서비스 이름 대소문자', tool: 'run_in_service', input: { service: 'APP', command: ['a'] } },
  { name: '서비스 이름 끝 공백', tool: 'run_in_service', input: { service: 'app ', command: ['a'] } },
  { name: 'command가 빈 배열', tool: 'run_in_service', input: { service: 'app', command: [] } },
  { name: 'command에 글이 아닌 항목', tool: 'run_in_service', input: { service: 'app', command: ['a', 1] } },
  { name: 'command가 없음', tool: 'run_in_service', input: { service: 'app' } },
  { name: 'restart: 서비스', tool: 'restart_service', input: { service: 'web' } },
  { name: 'restart: 부가 서비스는 입력 검사를 통과', tool: 'restart_service', input: { service: 'db' } },
  { name: 'restart: 모르는 서비스', tool: 'restart_service', input: { service: 'zzz' } },
  { name: 'logs: lines가 정수 아님', tool: 'service_logs', input: { service: 'app', lines: 1.5 } },
  { name: 'logs: lines가 글', tool: 'service_logs', input: { service: 'app', lines: '5' } },
  { name: 'logs: 부가 서비스', tool: 'service_logs', input: { service: 'db', lines: 10 } },
  { name: 'stats: 빈 입력', tool: 'service_stats', input: {} },
  { name: 'http: 통과', tool: 'http_request', input: { service: 'app', method: 'GET', path: '/api', body: '' } },
  { name: 'http: 경로가 /로 시작하지 않음', tool: 'http_request', input: { service: 'app', method: 'GET', path: 'api', body: '' } },
  { name: 'http: 부가 서비스는 거절', tool: 'http_request', input: { service: 'db', method: 'GET', path: '/', body: '' } },
  { name: 'http: method 없음', tool: 'http_request', input: { service: 'app', path: '/', body: '' } },
  { name: 'http: body가 글이 아님', tool: 'http_request', input: { service: 'app', method: 'GET', path: '/', body: 3 } },
  { name: 'http: 경로가 .git이어도 파일 규칙에 들지 않음', tool: 'http_request', input: { service: 'app', method: 'GET', path: '/.git/config', body: '' }, workflow: { protectedPaths: ['.git', 'api'] } },
  { name: '모르는 도구', tool: 'no_such_tool', input: {} },
];

class Reached extends Error {}

function fakeContext(project: unknown, decisions: unknown[], state: { reached: boolean }): ToolContext {
  const touch = () => {
    state.reached = true;
    throw new Reached('reached');
  };
  const sandbox = new Proxy({}, { get: () => touch });
  return {
    project,
    workspace: new Proxy({}, { get: () => touch }),
    sandbox,
    fetcher: touch,
    policy: scopedExecutionPolicy(project as never, undefined),
    onPolicyDecision: (decision: unknown) => decisions.push(decision),
    toolResults: createToolResultCache(),
  } as unknown as ToolContext;
}

const callOut = [];
for (const item of calls) {
  const project = baseProject(item.workflow);
  const decisions: unknown[] = [];
  const state = { reached: false };
  const outcome = await executeTool(item.tool, item.input, fakeContext(project, decisions, state));
  callOut.push({ name: item.name, tool: item.tool, input: item.input, project, reached: state.reached, ok: outcome.ok, content: state.reached ? null : outcome.content, policy: decisions });
}

// stableKey·dedupeResult: 열마다 새 캐시로 호출한다
interface Step {
  tool: string;
  input: unknown;
  content: string;
}
const sequences: { name: string; steps: Step[] }[] = [
  { name: '같은 입력 같은 결과', steps: [{ tool: 'a', input: { x: 1 }, content: 'R' }, { tool: 'a', input: { x: 1 }, content: 'R' }, { tool: 'a', input: { x: 1 }, content: 'R' }] },
  { name: '키 순서가 달라도 같은 입력', steps: [{ tool: 'a', input: { x: 1, y: [1, { b: 2, a: 1 }] }, content: 'R' }, { tool: 'a', input: { y: [1, { a: 1, b: 2 }], x: 1 }, content: 'R' }] },
  { name: '결과가 달라지면 본문과 새 기준', steps: [{ tool: 'a', input: {}, content: 'R' }, { tool: 'a', input: {}, content: 'S' }, { tool: 'a', input: {}, content: 'S' }, { tool: 'a', input: {}, content: 'R' }] },
  { name: '도구가 다르면 다른 키', steps: [{ tool: 'a', input: {}, content: 'R' }, { tool: 'b', input: {}, content: 'R' }, { tool: 'b', input: {}, content: 'R' }] },
  { name: '입력이 다르면 다른 키', steps: [{ tool: 'a', input: { n: 1 }, content: 'R' }, { tool: 'a', input: { n: '1' }, content: 'R' }, { tool: 'a', input: { n: 1.0 }, content: 'R' }] },
  { name: '배열 순서는 의미가 있다', steps: [{ tool: 'a', input: { c: ['x', 'y'] }, content: 'R' }, { tool: 'a', input: { c: ['y', 'x'] }, content: 'R' }] },
  { name: '키 정렬은 UTF-16 순서', steps: [{ tool: 'a', input: { '￿': 1, '😀': 2, b: 3 }, content: 'R' }, { tool: 'a', input: { b: 3, '😀': 2, '￿': 1 }, content: 'R' }] },
  { name: '글 안의 따옴표와 NUL', steps: [{ tool: 'a', input: { 'k"': 'v\u0000"' }, content: 'R' }, { tool: 'a', input: { 'k"': 'v\u0000"' }, content: 'R' }] },
  { name: '본문이 비어 있어도 같으면 대체', steps: [{ tool: 'a', input: null, content: '' }, { tool: 'a', input: null, content: '' }] },
  { name: '글이 아닌 입력', steps: [{ tool: 'a', input: [1, null, true, 'x'], content: 'R' }, { tool: 'a', input: [1, null, true, 'x'], content: 'R' }] },
];
const dedupeOut = sequences.map((sequence) => {
  const cache = createToolResultCache();
  return { name: sequence.name, steps: sequence.steps, out: sequence.steps.map((step) => dedupeResult(cache, step.tool, step.input, step.content)), calls: cache.calls };
});

writeFileSync(OUT, `${JSON.stringify({ calls: callOut, dedupe: dedupeOut }, null, 1)}\n`);
console.log(`호출 ${callOut.length}개, 반복 대체 열 ${dedupeOut.length}개를 ${OUT}에 썼습니다`);
