/**
 * 세션 관문의 안내 글 벡터 생성기(ADR-279, #1606). 기대값은 진짜 TS(`packages/agent/src/gateway-tools.ts`의 `terminalGatewayNote`)가 만든다. 손으로 쓰지 않는다.
 *
 * 프로젝트 값(`managed`·`external`)과 방식(`container`·`host`)마다 안내 글을 적고, Node가 던지는 모양(managed 없음·서비스 없는 항목·배열이 아닌 external)은 `throws`로 적는다.
 * Rust(`tests/engine_terminal_hooks.rs`)가 같은 프로젝트 값으로 `terminal_gateway_note`를 불러 글자까지 견준다. Node가 던지는 모양은 Rust가 `Err`여야 한다
 * (Rust는 Node가 우연히 받아들이는 모양(글자를 구조 분해하는 항목 등)도 거절한다: 그런 모양은 이 벡터에 넣지 않는다).
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-terminal-hooks-vectors.ts
 * 진짜 docker·모델·claude·네트워크를 쓰지 않는다. 임시 폴더도 쓰지 않는다.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { terminalGatewayNote } from '../../../../packages/agent/src/gateway-tools';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'terminal-hooks-vectors.json');

interface Case {
  name: string;
  project: Record<string, unknown>;
}

const service = (extra: Record<string, unknown> = {}) => ({ source: 'managed', template: 'nextjs', path: 'app', port: 3000, ...extra });

const cases: Case[] = [
  { name: '서비스 하나', project: { managed: [['app', service()]], composeServices: ['app'] } },
  { name: '서비스 둘', project: { managed: [['api', service()], ['web', service()]], composeServices: ['api', 'web'] } },
  { name: '서비스 없음', project: { managed: [], composeServices: [] } },
  { name: '계약을 내는 서비스', project: { managed: [['api', service({ contract: { path: '/openapi.json' } })]], composeServices: ['api'] } },
  { name: '계약 값이 거짓', project: { managed: [['api', service({ contract: '' })]], composeServices: ['api'] } },
  { name: '외부 API', project: { managed: [['app', service()]], external: [['billing', { baseUrl: 'http://x' }]], composeServices: ['app'] } },
  { name: '외부 API가 빈 배열', project: { managed: [['app', service()]], external: [], composeServices: ['app'] } },
  { name: '외부 API와 계약', project: { managed: [['api', service({ contract: { path: '/o' } })]], external: [['a', {}], ['b', {}]], composeServices: ['api'] } },
  { name: '이름에 쉼표와 한글', project: { managed: [['앱,둘', service()]], composeServices: ['앱,둘'] } },
  { name: '빈 이름 하나', project: { managed: [['', service()]], composeServices: [''] } },
  { name: 'external이 null', project: { managed: [['app', service()]], external: null, composeServices: ['app'] } },
  // Node가 던지는 모양
  { name: 'managed 없음', project: { composeServices: [] } },
  { name: '서비스 값이 없는 항목', project: { managed: [['app']], composeServices: ['app'] } },
  { name: 'external이 객체', project: { managed: [['app', service()]], external: {}, composeServices: ['app'] } },
  { name: 'external 항목이 null', project: { managed: [['app', service()]], external: [null], composeServices: ['app'] } },
  { name: 'managed 항목이 null', project: { managed: [null], composeServices: [] } },
];

const out = [];
for (const item of cases) {
  for (const mode of ['container', 'host'] as const) {
    try {
      const note = terminalGatewayNote(item.project as never, mode);
      out.push({ name: item.name, mode, project: item.project, note });
    } catch (error) {
      out.push({ name: item.name, mode, project: item.project, throws: error instanceof Error ? error.message : String(error) });
    }
  }
}
writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);
console.log(`${out.length}개 사례를 ${OUT}에 썼습니다`);
