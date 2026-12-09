/**
 * `service_logs`·`service_stats` 출력 조립 벡터 생성기(H7b-4, ADR-294, #1644). 기대값은 진짜 TS(`packages/agent/src/tools.ts`의 `executeTool`의 두 갈래 +
 * `tool-output.ts`의 `clipText` + `describeUsage`)가 만든다. 손으로 쓰지 않는다.
 *
 * 가짜 샌드박스의 `logs`가 정해 둔 줄을 흘리고(받은 `tail`·`services`·`follow`를 적는다), `stats`가 정해 둔 사용량을 돌려준다.
 * 낸 것은 `ok`·`content`·`rawChars`와 `logs`가 받은 `tail`이다. 기계에 달린 값은 없다. 진짜 docker·모델·네트워크를 쓰지 않는다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-service-logs-stats-vectors.ts
 * `pnpm build:native`가 먼저 필요하다.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { executeTool, type ToolContext } from '../../../../packages/agent/src/tools';
import { createToolResultCache } from '../../../../packages/agent/src/tool-output';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'service-logs-stats-vectors.json');

const service = { source: 'managed', template: 'nextjs', path: 'app', port: 3000 };
const project = { root: '/w', spec: {}, managed: [['app', service]], composeServices: ['app', 'db'], secrets: [] };

function context(sandbox: object): ToolContext {
  return { project, selfCheck: 'full', workspace: {}, sandbox: { redact: (text: string) => text, ...sandbox }, fetcher: () => { throw new Error('unused'); }, toolResults: createToolResultCache() } as unknown as ToolContext;
}

const many = (count: number, width = 20) => Array.from({ length: count }, (_, i) => `줄 ${i} ${'x'.repeat(width)}`);
const logCases: { name: string; lines: string[] }[] = [
  { name: '줄이 없다', lines: [] },
  { name: '한 줄', lines: ['listening on 3000'] },
  { name: '빈 줄도 한 줄이다', lines: [''] },
  { name: '여러 줄', lines: ['a', 'b', '', 'c'] },
  { name: '한글', lines: ['서버가 떴습니다', '요청 200'] },
  { name: '30000자 안쪽', lines: many(100) },
  { name: '정확히 30000자', lines: ['z'.repeat(30000)] },
  { name: '30001자', lines: ['z'.repeat(30001)] },
  { name: '30000자를 넘는 여러 줄', lines: many(2000) },
  { name: '서로게이트 쌍이 경계에 걸린다', lines: ['😀'.repeat(20000)] },
  { name: '서로게이트 쌍이 경계에 걸린다 둘', lines: ['x' + '😀'.repeat(20000)] },
  { name: 'CRLF와 NUL', lines: ['a\r', 'b\u0000c'] },
];
const tails = [0, 1, 2, 50, 399, 400, 401, 999999, -1, -400, 1e30, -0];

const logs = [];
for (const item of logCases) {
  let tail: unknown;
  const sandbox = {
    logs: async function* (options: { tail?: number; services?: string[]; follow?: boolean }) {
      tail = options.tail;
      for (const text of item.lines) yield { text };
    },
  };
  const outcome = await executeTool('service_logs', { service: 'app', lines: 50 }, context(sandbox));
  logs.push({ name: item.name, lines: item.lines, ok: outcome.ok, content: outcome.content, rawChars: outcome.rawChars ?? null, tail });
}
const clamps = [];
for (const lines of tails) {
  let received: unknown;
  const sandbox = { logs: async function* (options: { tail?: number }) { received = options.tail; } };
  await executeTool('service_logs', { service: 'app', lines }, context(sandbox));
  clamps.push({ lines: Object.is(lines, -0) ? '-0' : lines, tail: received });
}

const usageCases: { name: string; usage: object[] }[] = [
  { name: '컨테이너 없음', usage: [] },
  { name: '실행 중 하나', usage: [{ service: 'app', state: 'running', cpuPercent: 0.5, memoryBytes: 10485760 }] },
  { name: '한도가 있다', usage: [{ service: 'app', state: 'running', cpuPercent: 12.345, memoryBytes: 536870912, memoryLimitBytes: 1073741824, cpuLimit: 0.5 }] },
  { name: '여러 개', usage: [{ service: 'app', state: 'running', cpuPercent: 0, memoryBytes: 1024 }, { service: 'db', state: 'running', cpuPercent: 99.99, memoryBytes: 2147483648 }] },
  { name: '종료됨', usage: [{ service: 'app', state: 'exited', exitCode: 1 }] },
  { name: '137로 종료', usage: [{ service: 'app', state: 'exited', exitCode: 137 }] },
  { name: '메모리 한도로 종료', usage: [{ service: 'app', state: 'exited', exitCode: 137, oomKilled: true }] },
  { name: '재시작과 헬스', usage: [{ service: 'app', state: 'running', health: 'unhealthy', cpuPercent: 1, memoryBytes: 5, restartCount: 3 }] },
  { name: '값이 없다', usage: [{ service: 'app', state: 'created' }] },
  { name: '한글 서비스 이름', usage: [{ service: '서비스', state: 'running', cpuPercent: 3.14159, memoryBytes: 1048575 }] },
];
const stats = [];
for (const item of usageCases) {
  const outcome = await executeTool('service_stats', {}, context({ stats: async () => item.usage }));
  stats.push({ name: item.name, usage: item.usage, ok: outcome.ok, content: outcome.content, rawChars: outcome.rawChars ?? null });
}

writeFileSync(OUT, `${JSON.stringify({ logs, clamps, stats }, null, 1)}\n`);
console.log(`logs ${logs.length}개, clamp ${clamps.length}개, stats ${stats.length}개를 ${OUT}에 썼습니다`);
