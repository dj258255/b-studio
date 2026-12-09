/**
 * 세션 이벤트 기록에서 레인 하나가 "얼마나 탐색했고 무엇이 실패했는지"를 뽑는다(순수 함수).
 *
 * "공유가 실패는 줄이고 탐색은 줄이지 않는가"를 나중에 재려면 E1 기준선부터 같은 값을 남겨야 한다.
 * 운영 코드를 바꾸지 않고 세션 이벤트 기록만으로 계산한다. 실패 서명은 **검증기가 낸 실패만** 쓴다 —
 * 모델 텍스트는 실패의 근거가 아니다(모델은 실패를 다르게 서술할 뿐이다).
 *
 * 서명 정규화와 보고서→서명 변환은 조율 런타임과 같은 규칙을 쓰도록 @jangseung/agent의
 * coordination/signature.ts로 옮겼다. 여기서는 그 함수를 그대로 쓴다(동작 동일).
 */
import { normalizeMessage, signatureKey, signaturesFromReport } from '@jangseung/agent';
import type { AgentUsage, FailureSignature } from '@jangseung/agent';
import type { StudioEvent } from '../../lib/studio-events';
import { turnsFromEvents, type TurnRecord } from './turns';

export { normalizeMessage, signatureKey };
export type { FailureSignature };

/** 계획-실행 분리(ADR-075)의 계획 호출 한 건. E8이 계획 원문을 남기지 못해 도구 호출 수로만 추론했던 것을 벤치 결과에 직접 남긴다 */
export interface PlanBriefRecord {
  sessionId: string;
  runId: string;
  model: string;
  text: string;
  usage: AgentUsage;
  durationMs: number;
}

/** 세션 이벤트 기록에서 plan_brief 이벤트만 뽑는다(순수 함수, traceFromEvents와 같은 결) */
export function planBriefsFromEvents(sessionId: string, events: StudioEvent[]): PlanBriefRecord[] {
  const records: PlanBriefRecord[] = [];
  for (const event of events) {
    if (event.type !== 'plan_brief') continue;
    records.push({ sessionId, runId: event.runId, model: event.model, text: event.text, usage: event.usage, durationMs: event.durationMs });
  }
  return records;
}

export interface LaneTrace {
  sessionId: string;
  /** 도구 이름별 호출 수 */
  toolCalls: Record<string, number>;
  /** read_file 입력 path, 정규화·중복 제거·정렬 */
  filesRead: string[];
  /** list_files 입력 path(없으면 '.') */
  dirsListed: string[];
  /** 발생 순서대로, 중복 포함 */
  failureSignatures: FailureSignature[];
  /** 같은 서명이 두 번째 이상 나온 횟수 합 */
  repeatedFailures: number;
  /** 모델 호출마다 문맥 크기·출력·부른 도구. 토큰이 어디서 나왔는지 나눌 때 쓴다(turns.ts) */
  turns: TurnRecord[];
}

export function traceFromEvents(sessionId: string, events: StudioEvent[]): LaneTrace {
  // 도구 이름이 '__proto__'·'constructor'여도 안전하도록 Map으로 센다
  const toolCalls = new Map<string, number>();
  const filesRead = new Set<string>();
  const dirsListed = new Set<string>();
  const failureSignatures: FailureSignature[] = [];

  for (const event of events) {
    if (event.type !== 'agent') continue;
    const agent = event.event;

    if (agent.type === 'tool_call') {
      toolCalls.set(agent.name, (toolCalls.get(agent.name) ?? 0) + 1);
      const path = inputPath(agent.input);
      if (agent.name === 'read_file' && path !== undefined) filesRead.add(normalizePath(path));
      if (agent.name === 'list_files') dirsListed.add(path === undefined ? '.' : normalizePath(path));
      continue;
    }
    if (agent.type === 'verify_result') {
      failureSignatures.push(...signaturesFromReport(agent.report));
      continue;
    }
    if (agent.type === 'workflow_check' && !agent.check.ok) {
      failureSignatures.push({ stage: agent.check.stage, message: normalizeMessage(agent.check.detail ?? agent.check.name) });
    }
  }

  const counts = new Map<string, number>();
  for (const signature of failureSignatures) {
    const key = signatureKey(signature);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const repeatedFailures = [...counts.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);

  return {
    sessionId,
    toolCalls: Object.fromEntries(toolCalls),
    filesRead: [...filesRead].sort(),
    dirsListed: [...dirsListed].sort(),
    failureSignatures,
    repeatedFailures,
    turns: turnsFromEvents(events),
  };
}

function inputPath(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const path = (input as { path?: unknown }).path;
  return typeof path === 'string' ? path : undefined;
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').trim();
}
