/**
 * Pi bridge for jangseung.
 *
 * Load with: pi -e packages/agent/pi/jangseung-policy.ts
 * 환경 변수는 studio.yaml에서 만든다: `piPolicyEnvironment(project)` (packages/agent/src/workflow.ts)
 *
 * 옛 파일 이름 `bstudio-policy.ts`는 이 파일을 다시 내보내는 얇은 파일로 남겨 둔다(`pi -e` 경로로 옛 이름을 부르는 사용자용).
 *
 * 이 확장은 안내·조기 차단 계층이다. bash 명령은 셸 문법으로 얼마든지 숨길 수 있으므로 보안 경계가 아니다.
 * 보안 경계는 b-studio 도구 게이트와 샌드박스이고, 완료 판정은 검증 게이트가 한다.
 */
import path from 'node:path';
import { checkToolPolicy, DEFAULT_DENIED_COMMANDS, type ExecutionPolicy } from '../src/policy';
import { isSecretFile } from '../src/workspace';

/** Pi 확장 API 중 이 확장이 쓰는 부분만 적었다. API가 늘어나도 이 확장은 영향받지 않는다 */
export interface PiExtensionApi {
  on(event: 'before_agent_start', handler: (event: { systemPrompt: string }) => { systemPrompt: string } | undefined): void;
  on(event: 'tool_call', handler: (event: PiToolCall) => { block: true; reason: string } | undefined): void;
}

export interface PiToolCall {
  toolName: string;
  input: Record<string, unknown>;
}

export interface PiPolicyConfig {
  workflow: string;
  protectedPaths: string[];
  deniedCommands: string[];
  /** 프로젝트 루트. Pi 도구는 절대 경로도 받으므로 보호 경로와 비교하기 전에 상대 경로로 바꾼다 */
  cwd: string;
}

/**
 * 환경 변수 하나를 읽는다. 새 이름(`JANGSEUNG_X`)이 있으면 빈 문자열이어도 새 이름이 이기고, 없을 때만 옛 이름(`BSTUDIO_X`)을 읽는다.
 * 옛 이름은 `eval "$(... --pi-env)"`로 이미 셸에 넣어 둔 값을 위해 한동안 읽는다. 옛 접두사에 밑줄이 없어 `@jangseung/spec`의 `readEnv`(`B_STUDIO_`)와는 다르다.
 */
function readPolicyEnv(env: NodeJS.ProcessEnv, name: `JANGSEUNG_${string}`): string | undefined {
  return env[name] ?? env[`BSTUDIO_${name.slice('JANGSEUNG_'.length)}`];
}

export function configFromEnvironment(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): PiPolicyConfig {
  const list = (name: `JANGSEUNG_${string}`) =>
    (readPolicyEnv(env, name) ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
  const denied = list('JANGSEUNG_DENIED_COMMANDS');
  return {
    workflow: readPolicyEnv(env, 'JANGSEUNG_WORKFLOW') ?? 'plan → implement → run → contract_check → review → checkpoint',
    protectedPaths: list('JANGSEUNG_PROTECTED_PATHS'),
    // 환경 변수를 넘기지 않아도 기본 차단 목록은 빠지지 않게 한다
    deniedCommands: [...new Set([...DEFAULT_DENIED_COMMANDS, ...denied])],
    cwd,
  };
}

/**
 * Pi 내장 도구 호출을 b-studio 도구 정책의 같은 규칙으로 판정한다.
 * write·edit → write_file, bash → 셸 래퍼로 감싼 run_in_service (명령 문자열 전체에서 차단 규칙을 찾는다).
 * read·grep·find·ls·write·edit의 경로가 .env 파일이면 b-studio 작업 공간과 같이 막는다. 비밀 값이 모델 컨텍스트에 들어가지 않게 하기 위해서다
 */
export function evaluatePiToolCall(call: PiToolCall, config: PiPolicyConfig): { block: true; reason: string } | undefined {
  const policy: ExecutionPolicy = { protectedPaths: config.protectedPaths, deniedCommands: config.deniedCommands };

  const paths = [call.input.path, ...(Array.isArray(call.input.paths) ? call.input.paths : [])].filter((value): value is string => typeof value === 'string');
  const secret = paths.find((file) => isSecretFile(file));
  if (secret && ['read', 'write', 'edit', 'grep', 'find', 'ls'].includes(call.toolName)) {
    return block(`비밀 파일 '${secret}'은 읽거나 바꿀 수 없습니다`);
  }

  if (call.toolName === 'write' || call.toolName === 'edit') {
    const raw = typeof call.input.path === 'string' ? call.input.path : '';
    const relative = path.relative(config.cwd, path.resolve(config.cwd, raw)).replaceAll('\\', '/');
    if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
      return block(`프로젝트 밖 파일 '${raw}'은 수정할 수 없습니다`);
    }
    const decision = checkToolPolicy('write_file', { path: relative }, policy, undefined);
    return decision.decision === 'deny' ? block(decision.reason ?? '보호 경로') : undefined;
  }

  if (call.toolName === 'bash' || call.toolName === 'powershell') {
    const command = typeof call.input.command === 'string' ? call.input.command : '';
    const decision = checkToolPolicy('run_in_service', { command: ['bash', '-lc', command] }, policy, undefined);
    return decision.decision === 'deny' ? block(decision.reason ?? '차단된 명령') : undefined;
  }

  return undefined;
}

export function workflowGuidance(config: PiPolicyConfig): string {
  return `\n\n[jangseung] 이 작업은 플랫폼 검증 대상입니다.
워크플로: ${config.workflow}
완료 선언은 완료 판정이 아닙니다. 서비스 재시작·API 계약·테스트·리뷰는 jangseung이 직접 실행합니다.
보호 경로: ${config.protectedPaths.join(', ') || '없음'}
차단되면 우회하지 말고 사람 승인이 필요한 변경으로 보고하세요.\n`;
}

function block(reason: string): { block: true; reason: string } {
  return { block: true, reason: `jangseung policy: ${reason}` };
}

export default function jangseungPolicy(pi: PiExtensionApi, config: PiPolicyConfig = configFromEnvironment()): void {
  pi.on('before_agent_start', (event) => ({ systemPrompt: `${event.systemPrompt}${workflowGuidance(config)}` }));
  pi.on('tool_call', (event) => evaluatePiToolCall(event, config));
}
