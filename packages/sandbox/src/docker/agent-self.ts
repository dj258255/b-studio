import { shellQuote } from '../host-terminal';
import {
  AGENT_FIRST_PROMPT_ENV,
  AGENT_FIRST_PROMPT_VAR,
  AGENT_GATEWAY_TARGET,
  AGENT_NODE,
  SELF_AGENT_PROXY_FILE,
  SELF_AGENT_RC_FILE,
} from './agent-terminal';

/**
 * 컨테이너 방식의 b-studio 자체 CLI(API 모드, ADR-247). 이미지의 `/opt/b-studio/agent`(root 소유, 쓰기 불가)에 esbuild로 묶은 파일 하나가 있다.
 * 모델 키는 컨테이너 어디에도 없다 — 컨테이너가 가진 것은 서버 프록시 주소와 이 세션에서만 통하는 토큰뿐이다(관문 폴더의 `agent-proxy.json`, 읽기 전용 마운트).
 * 훅·b-studio 도구 설정은 번들이 늘 관문 폴더(`/etc/claude-code`)의 것을 쓴다(`--settings`를 줘도 따르지 않는다) — claude가 관리 설정을 따르는 것과 같다.
 */

/** 이미지 안 자체 CLI 번들. 읽기 전용 루트 파일 시스템 위의 root 소유 자리라 에이전트가 바꿀 수 없다 */
export const AGENT_SELF_DIR = '/opt/b-studio/agent';
export const AGENT_SELF_BUNDLE = `${AGENT_SELF_DIR}/dist/agent-tty.mjs`;
const RC_PATH = `${AGENT_GATEWAY_TARGET}/${SELF_AGENT_RC_FILE}`;

/** 프록시 설정에 쓸 모델·주소·토큰 */
export interface AgentSelfProxy {
  /** 세션이 고른 모델 설정. 직접 연결 필드(baseUrl, apiKeyEnv)는 파일에 싣지 않는다 */
  profile: Record<string, unknown>;
  /** 컨테이너가 서버 프록시를 부르는 기준 주소(SDK가 `/v1/messages`를 붙인다) */
  url: string;
  /** 이 세션에서만 통하는 토큰 */
  token: string;
}

/** `agent-proxy.json`의 내용. 키를 실을 자리가 없다: 모델 설정, 주소, 세션 토큰뿐이다 */
export function agentSelfProxyFile(proxy: AgentSelfProxy): string {
  const { baseUrl: _baseUrl, apiKeyEnv: _apiKeyEnv, ...profile } = proxy.profile;
  return `${JSON.stringify({ profile, proxy: { url: proxy.url, token: proxy.token } })}\n`;
}

/** 셸에서 `agent`를 치면 번들을 부르는 함수. 번들이 관문 폴더의 설정을 늘 쓰므로 인자 없이 불러도 훅이 붙는다 */
const AGENT_FUNCTION = `agent() { ${shellQuote(AGENT_NODE)} ${shellQuote(AGENT_SELF_BUNDLE)} "$@"; }`;

/** 관문 폴더에 더 쓸 자체 CLI 파일: 이름 → 내용 */
export function agentSelfFiles(proxy: AgentSelfProxy): Record<string, string> {
  return {
    [SELF_AGENT_PROXY_FILE]: agentSelfProxyFile(proxy),
    [SELF_AGENT_RC_FILE]: `${AGENT_FUNCTION}\n`,
  };
}

/**
 * 자체 CLI 세션의 터미널 명령. codex 명령과 같은 모양이다: 첫 요청은 환경 변수로만 받아 셸 변수로 옮기고 환경에서 지운 뒤 첫 실행에서만 인자로 쓴다.
 * 설치 단계가 없다(이미지에 있다). 번들에서 나오면 셸로 남고, 그 셸에서도 `agent`는 같은 번들을 부른다(rcfile)
 */
export const AGENT_SELF_TERMINAL_COMMAND = [
  'trap : INT',
  `if [ -n "\${${AGENT_FIRST_PROMPT_ENV}+x}" ]; then`,
  `  ${AGENT_FIRST_PROMPT_VAR}="\$${AGENT_FIRST_PROMPT_ENV}"`,
  `  unset ${AGENT_FIRST_PROMPT_ENV}`,
  'fi',
  AGENT_FUNCTION,
  `if [ -n "\${${AGENT_FIRST_PROMPT_VAR}+x}" ]; then agent "\$${AGENT_FIRST_PROMPT_VAR}"; else agent; fi`,
  `unset ${AGENT_FIRST_PROMPT_VAR}`,
  'printf "%s\\n" "[jangseung] 자체 CLI에서 나왔습니다. 다시 띄우려면 agent 를 입력하세요."',
  `exec bash --rcfile ${shellQuote(RC_PATH)}`,
].join('\n');
