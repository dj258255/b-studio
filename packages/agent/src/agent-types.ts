import type Anthropic from '@anthropic-ai/sdk';
import type { Effort } from './anthropic-client';
import type { VerifyMode } from './gate';
import type { RequestMismatch } from './tools';
import type { VerificationReport } from './verify';
import type { WorkflowCheck } from './workflow';

type BetaMessage = Anthropic.Beta.BetaMessage;
type BetaMessageParam = Anthropic.Beta.BetaMessageParam;
type BetaTool = Anthropic.Beta.BetaTool;

export interface AgentRequest {
  system: string;
  tools: BetaTool[];
  messages: BetaMessageParam[];
}

export interface ModelClientInfo {
  provider: 'anthropic' | 'openai' | 'google' | 'scripted';
  backend: string;
  model: string;
  auth?: string;
  /** 이 호출에 실제로 적용한 노력 단계. 클라이언트가 노력 단계를 지원하지 않으면(openai·google 호환 클라이언트) 없다 */
  effort?: Effort;
}

export type ModelPreflight = { ok: true } | { ok: false; reason: string };

/** 모델 호출을 추상화한다. 실제 Claude 클라이언트와 오프라인 검증용 스크립트 모델이 같은 루프를 쓴다 */
export interface ModelClient {
  readonly info?: ModelClientInfo;
  preflight?(): Promise<ModelPreflight>;
  createMessage(request: AgentRequest, signal?: AbortSignal): Promise<BetaMessage>;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** 요청 하나를 처리하며 관찰한 실행 지표. 토큰 합계(usage)와 달리 호출 횟수·입력 크기·단계별 시간을 남긴다 */
export interface RunMetrics {
  /** client.createMessage 호출 횟수 */
  modelCalls: number;
  /** 호출 한 번의 입력 크기(input+cache_read+cache_creation) 중 최댓값 */
  maxContextTokens: number;
  /**
   * 모델 호출에 걸린 시간 합. **없으면 "재지 않음"이다(0초와 다르다).**
   * api 백엔드는 createMessage 호출을 직접 잰다. 로컬 Claude Code 러너는 SDK가 결과에 실어 주는 API 호출 시간 합(duration_api_ms)을 쓴다 —
   * 부가 호출까지 더한 값이라 벽시계 시간보다 클 수 있다. 호출 경계가 보이지 않는 러너(Codex·Gemini CLI)는 비워 둔다
   */
  modelMs?: number;
  /** executeTool 실행 시간 합 */
  toolMs: number;
  /** gate.check() 실행 시간 합 */
  gateMs: number;
  /** 승격이 일어났다면 몇 번째 게이트 시도(실패) 뒤였는지. 승격이 없으면 없다 */
  escalatedAt?: number;
  /**
   * 모델 이름(또는 id)별 사용량. 승격 등으로 실행 중 모델이 바뀌면 모델별 비용을 나누어 계산할 수 있게 한다.
   * 모델을 구분할 수 없는 러너는 채우지 않는다
   */
  usageByModel?: Record<string, AgentUsage>;
  /** 프로젝트 지침(AGENTS.md, ADR-077)이 시스템 프롬프트에 더한 글자 수. 파일이 없거나 꺼져 있으면 없다(고정 문맥 비용을 눈에 보이게 한다) */
  guideChars?: number;
}

export interface AgentResult {
  /** awaiting_input: 에이전트가 질문을 남기고 멈춰, 사용자 답을 다음 요청으로 기다린다 */
  status: 'done' | 'failed' | 'awaiting_input';
  /**
   * 가장 최근 게이트 검증의 결과(게이트가 한 번도 돌지 않았으면 없다). 질문을 남기고 멈춘 실행(awaiting_input)은 직전에
   * 게이트를 한 번 돌리지만 그 결과와 무관하게 멈춘다. 호출자는 이 값이 'pass'일 때만 그 변경을 체크포인트로 남겨야 한다 —
   * report.ok(재시작·계약 검증)는 선언한 체크(테스트·화면 확인·리뷰)의 실패를 담지 않는다
   */
  gateOutcome?: 'pass' | 'retry' | 'exhausted';
  summary: string;
  changedFiles: string[];
  /** 마지막 검증 게이트 결과 */
  report?: VerificationReport;
  /** 마지막 검증에서 플랫폼이 실행한 화면 확인·테스트·리뷰 */
  checks?: WorkflowCheck[];
  /** 마지막 검증에서 통과한 워크플로 검증 단계 */
  passedStages?: import('@b-studio/spec').WorkflowStage[];
  /**
   * 게이트가 검증한, 도구를 거치지 않고 바뀐 파일의 지문(프로젝트 기준 경로 → 지문). 게이트를 통과한 결과에만 싣는다.
   * 세션이 체크포인트를 남기기 전에 스테이징될 내용이 검증한 내용과 같은지 견주는 데 쓴다(StagedMismatchError).
   * 도구 밖 변경을 게이트에 넘긴 러너만 채운다
   */
  verifiedFingerprints?: Record<string, string>;
  /** 'light'(가볍게 확인)면 테스트·화면 확인·동시 요청·리뷰를 건너뛰었다. full이면 없다 */
  verify?: VerifyMode;
  /** light에서 건너뛴 검증 단계(workflow.required 대조에서 실패로 보지 않음) */
  skippedStages?: import('@b-studio/spec').WorkflowStage[];
  verifyAttempts: number;
  turns: number;
  usage: AgentUsage;
  /** 실행 지표. 로컬 Claude Code 러너는 모델 호출을 직접 보지 못해 채우지 않는다 */
  metrics?: RunMetrics;
  /**
   * status가 'failed'일 때만 뜻이 있다. 'max_turns'면 턴 상한에 걸려 끝났다는 뜻이다(ADR-131).
   * 되돌리기 자체(보관 뒤 삭제)는 다른 실패 사유와 같지만, 턴 상한은 되돌리기 전에 게이트를 한 번 더 돌려
   * 지금까지의 변경이 통과하면 실패 대신 체크포인트로 남긴다(recheckGateOnMaxTurns). 그래도 통과하지 못하면
   * 이 표시를 달고 실패로 끝나, 다른 실패 사유와 똑같이 보관·되돌리기 경로를 탄다.
   * 'network'면 일시적 네트워크 오류(ENOTFOUND 등)로 재시도했지만 상한(횟수·총 대기 시간) 안에 복구되지 않아 끝났다는
   * 뜻이다(ADR-142). 로컬 Claude Code 러너만 채운다(이어받기가 가능한 세션 id가 있어야 재시도할 수 있다).
   */
  failureReason?: 'max_turns' | 'network';
  /**
   * status가 'done'일 때만 뜻이 있다. 'max_turns'면 턴 상한에 닿았지만 그때의 변경이 게이트를 통과해 체크포인트로 남긴
   * 실행이다(ADR-131). 턴 상한은 모델이 다음 도구를 부르려는 순간에 걸리므로, 게이트가 통과했어도 요청은 끝나지 않았을 수
   * 있다 — 세션이 체크포인트에 표시를 남기고(Workflow-Incomplete), 올리기 전 미리보기가 그것을 알린다
   */
  incomplete?: 'max_turns';
  /**
   * 옛 기록의 요청과 확인의 어긋남(#666, ADR-182). 알리는 도구는 지웠으므로 새로 남지 않는다. 있으면 호출자는 done이어도 "확인 필요"로 보인다.
   * 게이트 판정과 체크포인트는 바꾸지 않는다(상태를 낮추기만 한다)
   */
  mismatches?: RequestMismatch[];
}

export type AgentEvent =
  /** 실제로 요청을 처리하는 실행 환경. 로컬 Claude Code처럼 모델과 인증을 밖에서 정할 때 알린다 */
  | { type: 'session'; backend: string; model: string; auth?: string; effort?: Effort }
  | {
      type: 'route';
      selectedId: string;
      reason: string;
      complexity: 'simple' | 'normal' | 'complex';
      risk: 'normal' | 'high';
      candidates: Array<{ id: string; label: string; eligible: boolean; score: number; estimatedCostUsd?: number }>;
      /** claude-code 'auto' 선택(ADR-091)이 낸 결정이면 true. api 라우터(ADR-047)의 점수 비교와 화면 표현이 다르다(한 줄 안내) */
      auto?: boolean;
    }
  | { type: 'turn'; turn: number }
  /** 이번 실행에서 지금까지 쓴 토큰 누적값. 직접 만든 루프는 모델 응답마다, 로컬 Claude Code는 턴을 끝낼 때마다 온다 */
  | { type: 'tokens'; usage: AgentUsage }
  /**
   * 턴 하나의 모델 요청 사용량. 실행 누적값(tokens)과 달리 그 턴 한 번의 값이라 "어느 턴에서 컨텍스트가 커졌는지" 볼 수 있다.
   * contextTokens = input + cacheRead + cacheWrite (한 요청이 모델에 보낸 입력 크기).
   */
  | { type: 'turn_usage'; turn: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; contextTokens: number }
  /**
   * 직전 턴의 컨텍스트가 임계치를 넘어 오래된 도구 결과를 묶어서 비웠다.
   * clearedCount: 표시 문구로 바꾼 도구 결과 수, clearedChars: 그때 줄어든 글자 수
   */
  | { type: 'context_cleared'; turn: number; clearedCount: number; clearedChars: number }
  /**
   * 로컬 CLI 러너가 이어받은 대화가 길어져 앞부분을 요약으로 바꿨다(SDK의 compact_boundary).
   * trigger: auto는 자동 압축, manual은 사용자가 보낸 압축. preTokens는 압축 직전, postTokens는 압축 직후 크기(모르면 없다)
   */
  | { type: 'context_compacted'; trigger: 'auto' | 'manual'; preTokens: number; postTokens?: number; durationMs?: number }
  /**
   * 로컬 CLI 러너가 대화 앞부분을 요약하기 시작했다(SDK의 status: 'compacting'). 큰 대화는 몇 분이 걸리고 그동안 턴이 없으므로,
   * 화면이 멈춘 것처럼 보이지 않게 알린다. 끝나면 context_compacted가 온다
   */
  | { type: 'context_compacting' }
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; input: unknown }
  /** chars: 모델에 간 글자 수(자르기·반복 대체 뒤). rawChars: 자르기 전 원래 글자 수. 토큰 탭이 이 둘로 낭비를 찾는다 */
  | { type: 'tool_result'; name: string; ok: boolean; content: string; chars?: number; rawChars?: number }
  | { type: 'policy'; tool: string; decision: 'allow' | 'deny'; reason?: string }
  | { type: 'stage'; stage: import('@b-studio/spec').WorkflowStage; source: 'platform' | 'agent' }
  /** 게이트의 실패 서명이 같은 값으로 반복돼 더 비싼 모델로 올렸다 */
  | { type: 'model_escalated'; from: string; to: string; attempt: number; signature: string; sameSignatureTimes: number }
  /**
   * 실행은 이어가지만 사람이 알면 좋은 사실. 지금은 두 가지다.
   *  - 이어받기를 요청했는데 상태 폴더가 없어 새 대화로 시작한다(구독 CLI 러너)
   *  - 이 러너가 모델 승격을 지원하지 않아 옵션을 무시했다
   */
  | { type: 'warning'; message: string }
  | { type: 'workflow_check'; check: WorkflowCheck }
  | { type: 'verify_start'; files: string[] }
  /**
   * 서비스 재시작·준비 판정·계약까지의 결과다. moreChecks면 이 뒤에 선언 검사·리뷰(workflow_check)가 더 돌고 끝에 gate_done이 온다.
   * moreChecks가 없는 기록(서비스 확인 실패, 이 필드가 생기기 전의 옛 기록)은 이 결과가 곧 게이트의 끝이다
   */
  | { type: 'verify_result'; report: VerificationReport; text: string; moreChecks?: boolean }
  /** moreChecks인 verify_result 뒤의 선언 검사·리뷰까지 끝났다. ok는 게이트 전체의 통과 여부(#1155) */
  | { type: 'gate_done'; ok: boolean }
  | { type: 'done'; result: AgentResult }
  | { type: 'failed'; result: AgentResult };
