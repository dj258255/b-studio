import path from 'node:path';

/**
 * 컨테이너 이미지에 넣는 번들의 "관리 모드". 번들을 만들 때 관리 폴더(`/etc/claude-code`, 읽기 전용 마운트)를 값으로 박는다(scripts/build-agent-bundle.mjs의 define).
 * 박힌 번들은 에이전트가 `--settings`·`--mcp-config`로 다른 설정을 주어도 따르지 않는다: 훅·b-studio 도구 설정은 늘 관리 폴더의 것이다 —
 * claude가 관리 설정(/etc/claude-code)을 사용자 설정보다 앞세우는 것과 같다. 저장소에서 tsx로 돌릴 때(이 컴퓨터 방식)는 박힌 값이 없어 옛 동작 그대로다
 */
declare const __B_STUDIO_MANAGED_DIR__: string | undefined;

export function managedDir(): string | undefined {
  return typeof __B_STUDIO_MANAGED_DIR__ === 'string' && __B_STUDIO_MANAGED_DIR__ ? __B_STUDIO_MANAGED_DIR__ : undefined;
}

export const MANAGED_SETTINGS_FILE = 'managed-settings.json';
export const MANAGED_MCP_FILE = 'managed-mcp.json';

/**
 * 받은 인자에서 `--settings`·`--mcp-config`(값 포함, `=` 꼴 포함)를 모두 빼고 관리 폴더의 것을 붙인다. 나머지(첫 요청, `--model` 등)는 그대로다.
 * 값을 받는 옵션을 읽는 규칙은 interactive/settings.ts의 parseArgs와 같다: `--settings`는 다음 낱말 하나, `--mcp-config`는 다음 옵션이 나올 때까지
 */
export function forceManagedArgs(args: readonly string[], dir: string): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (name === '--mcp-config') {
      if (eq < 0) while (index + 1 < args.length && !args[index + 1]!.startsWith('-')) index++;
      continue;
    }
    if (name === '--settings') {
      if (eq < 0) index++;
      continue;
    }
    kept.push(arg);
  }
  // 관리 옵션은 앞에 `=` 꼴로 둔다: 뒤에 두면 남은 인자의 끝에 값 없이 놓인 `--model`이 `--settings`를 값으로 먹어 설정이 빠진다
  return [`--settings=${path.join(dir, MANAGED_SETTINGS_FILE)}`, `--mcp-config=${path.join(dir, MANAGED_MCP_FILE)}`, ...kept];
}
