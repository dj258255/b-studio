/**
 * 모델 승격 규칙. 검토 문서(docs/research/2026-09-25-knowledge-sharing-and-model-handoff.md 3절)가
 * 이 저장소에 맞는 교체 방식으로 고른 "실패 시 승격(cascade)"을 구현한다.
 *
 * 원칙:
 * - 승격 여부는 모델의 자기 평가가 아니라 게이트의 실패 서명이 정한다.
 * - 기본값은 지금 동작(승격 없음)이다. 옵션을 줄 때만 승격한다.
 * - 효과는 벤치로 잰 뒤에만 주장한다. 여기서는 규칙만 정하고 수치를 말하지 않는다.
 *
 * 판정은 Rust(crates/bstudio-guard/src/escalation.rs, ADR-191 3단계)가 한다. 이 파일은 타입·기본값과
 * 같은 이름·시그니처의 껍데기다(기본값은 여기서 정해 Rust에 넘긴다).
 */
import { native } from '@b-studio/sandbox';

export interface EscalationPolicy {
  /** 승격할 모델 이름. 로컬 Claude Agent 러너는 SDK 모델 이름, API 루프는 사람이 읽는 이름을 쓴다 */
  to: string;
  /** 같은 실패 서명 집합이 연속 몇 번 나오면 올릴지. 기본 2 */
  sameSignatureTimes?: number;
  /**
   * 서명과 무관하게 게이트 실패가 이만큼이면 승격한다(같은 서명 규칙과 OR).
   * E4에서 5회는 실패 서명이 매번 달라 승격 계기가 아예 없었던 것을 겨냥한 선택 규칙이다
   */
  afterFailures?: number;
  /**
   * 승격한 뒤 게이트 재시도를 **새로** 주는 횟수. 기존 남은 횟수에 더하지 않고 "지금까지 시도한 수 + 이 값"으로
   * 상한을 다시 잡는다(E4에서 2번째 실패 뒤 승격하고도 비싼 모델에게 한 번밖에 남지 않았던 것을 겨냥).
   * 기본값은 2. 승격을 설정하지 않은 실행에는 아무 영향이 없다
   */
  retryBudget?: number;
}

/**
 * 승격을 알린 뒤 모델에게 다시 보낼 말.
 * 상한을 새로 받은 경우(게이트가 이미 exhausted였을 수도 있다)에는 마지막 실패 안내를 함께 보낸다 —
 * 그래야 올라간 모델이 무엇을 고쳐야 하는지 안다
 */
export function escalationPrompt(summary: string, lastFeedback: string | undefined): string {
  return native.escalationPrompt(summary, lastFeedback);
}
