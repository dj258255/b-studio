/**
 * 세션 관문의 도구 목록 벡터 생성기(H7b-1, ADR-291, #1634). 기대값은 진짜 TS(`packages/agent/src/gateway-tools.ts`의 `gatewayToolSpecs`)가 만든다. 손으로 쓰지 않는다.
 *
 * 프로젝트 값의 모양마다 `JSON.stringify(gatewayToolSpecs(project))`를 적는다(키 순서·설명 글·열거값·도구 순서까지 글자로 견준다).
 * 칸마다 두 번 부른다.
 *  - `specs`: 프로젝트 값 그대로. 부가 서비스(compose에만 있고 `managed`에 없는 서비스)가 있으면 `restart_service`·`service_logs`의 열거값에 들어간다.
 *  - `specsWithoutAddons`: `composeServices`를 managed 이름만으로 바꿔 부른 것. Rust는 부가 서비스를 열거값에 올리지 않으므로(결정 ②, ADR-291) 이 글과 같아야 하고,
 *    `hasAddons`인 칸에서는 `specs`와 다르다(그 칸만 다름으로 표시한다).
 * Node가 던지는 모양(managed 없음 등)은 `throws`로 적는다. Rust는 그 모양에서 `Err`여야 한다.
 *
 * 실행(저장소 루트): pnpm exec tsx --tsconfig apps/studio/tsconfig.json crates/jangseung-server/tests/vectors/gen-terminal-tools-vectors.ts
 * `pnpm build:native`가 먼저 필요하다(`composeServiceNames`가 네이티브를 쓴다). 진짜 docker·모델·네트워크·임시 폴더를 쓰지 않는다. 기계에 달린 값은 없다.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { gatewayToolSpecs } from '../../../../packages/agent/src/gateway-tools';

const OUT = process.env.VECTOR_OUT ?? path.join(import.meta.dirname, 'terminal-tools-vectors.json');

interface Case {
  name: string;
  project: Record<string, unknown>;
}

const service = (extra: Record<string, unknown> = {}) => ({ source: 'managed', template: 'nextjs', path: 'app', port: 3000, ...extra });

const cases: Case[] = [
  { name: '서비스 0', project: { managed: [], composeServices: [] } },
  { name: '서비스 1', project: { managed: [['app', service()]], composeServices: ['app'] } },
  { name: '서비스 여럿', project: { managed: [['api', service()], ['web', service()], ['worker', service()]], composeServices: ['api', 'web', 'worker'] } },
  { name: '부가 서비스 하나', project: { managed: [['app', service()]], composeServices: ['app', 'db'] } },
  { name: '부가 서비스 여럿과 서비스 여럿', project: { managed: [['api', service()], ['web', service()]], composeServices: ['db', 'api', 'cache', 'web', 'media'] } },
  { name: 'compose 목록이 없음', project: { managed: [['app', service()]] } },
  { name: '외부 API 하나', project: { managed: [['app', service()]], external: [['billing', { baseUrl: 'http://x' }]], composeServices: ['app'] } },
  { name: '외부 API 여럿', project: { managed: [['app', service()]], external: [['billing', {}], ['crm', {}]], composeServices: ['app'] } },
  { name: '외부 API가 빈 배열', project: { managed: [['app', service()]], external: [], composeServices: ['app'] } },
  { name: '계약을 내는 서비스 하나', project: { managed: [['api', service({ contract: { extract: '/openapi.json' } })]], composeServices: ['api'] } },
  { name: '계약을 내는 서비스와 아닌 서비스', project: { managed: [['api', service({ contract: { extract: '/o' } })], ['web', service()], ['rpc', service({ contract: { extract: '/r' } })]], composeServices: ['api', 'web', 'rpc'] } },
  { name: '계약 값이 거짓', project: { managed: [['api', service({ contract: '' })]], composeServices: ['api'] } },
  { name: '외부 API와 계약과 부가 서비스', project: { managed: [['api', service({ contract: { extract: '/o' } })]], external: [['a', {}]], composeServices: ['api', 'db'] } },
  { name: '이름에 쉼표와 한글과 따옴표', project: { managed: [['앱,둘', service()], ['q"x', service()]], composeServices: ['앱,둘', 'q"x'] } },
  // Node가 던지는 모양
  { name: 'managed 없음', project: { composeServices: [] } },
  { name: 'managed 항목이 null', project: { managed: [null], composeServices: [] } },
  { name: '서비스 값이 없는 항목', project: { managed: [['app']], composeServices: ['app'] } },
];

const out = [];
for (const item of cases) {
  try {
    const specs = JSON.stringify(gatewayToolSpecs(item.project as never));
    const managedNames = ((item.project.managed as Array<[string, unknown]> | undefined) ?? []).map(([name]) => name);
    const withoutAddons = { ...item.project, composeServices: managedNames };
    const specsWithoutAddons = JSON.stringify(gatewayToolSpecs(withoutAddons as never));
    out.push({ name: item.name, project: item.project, specs, specsWithoutAddons, hasAddons: specs !== specsWithoutAddons });
  } catch (error) {
    out.push({ name: item.name, project: item.project, throws: error instanceof Error ? error.message : String(error) });
  }
}
writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);
console.log(`${out.length}개 사례를 ${OUT}에 썼습니다`);
