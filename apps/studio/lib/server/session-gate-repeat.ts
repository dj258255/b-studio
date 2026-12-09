import { native } from '@jangseung/sandbox';
import { cleanDraftText } from './session-terminal-draft';

/**
 * 같은 게이트 실패가 이어지는지 세어 사람에게 알린다(#1568). 지문은 Rust `jangseung-guard`의 `gate_repeat`가 만든다.
 * 여기는 그 지문을 이어 받아 "연속 횟수"를 세는 순수 함수와 보일 글을 거르는 함수뿐이다. 기억(한 실행당 하나)·알림 내기는 `sessions.ts`가 한다.
 *
 * **알림만 한다.** 이 모듈은 게이트 판정·돌려보내기·시도 상한을 읽지도 바꾸지도 않는다(결과로 돌려주는 것은 알릴지 말지뿐이다).
 * 틀리는 방향은 "알리지 않는 쪽"이다: 지문을 만들 수 없거나(글이 게이트 실패가 아님, 네이티브가 던짐) 문턱이 잘못이면 세지 않는다.
 */

/**
 * 같은 지문이 이만큼 연속으로 나오면 알린다. 설정으로 열지 않았다(ADR-268): 시도 상한이 3이라 2보다 크면 알림이 상한과 겹치고,
 * 1이면 모든 실패가 알림이 된다. 2는 "한 번 더 시도한 것이 같은 실패였다"는 첫 신호다
 */
export const GATE_REPEAT_THRESHOLD = 2;

/** 한 연속의 기억 */
export interface GateRepeatState {
  /** 지문. 같으면 같은 실패다 */
  key: string;
  /** 이 지문이 연속으로 나온 횟수 */
  count: number;
  /** 실패한 검사(`단계/이름`). 아직 거르지 않은 글이다: 보이기 전에 `gateRepeatView`로 거른다 */
  checks: string[];
  /** 이 연속에서 이미 알렸다 */
  notified: boolean;
}

export interface GateRepeatStep {
  state: GateRepeatState | undefined;
  /** 이번에 처음 문턱에 닿았다: 알린다 */
  notify?: { count: number; checks: string };
}

/** 지문을 만든다. 만들 수 없거나 네이티브가 던지면 undefined(세지 않는다) */
function fingerprintOf(feedback: string): { key: string; checks: string[] } | undefined {
  try {
    return native.gateFailureFingerprint(feedback) ?? undefined;
  } catch (error) {
    console.error('[b-studio] 게이트 실패 지문을 만들지 못했습니다', error instanceof Error ? error.message : error);
    return undefined;
  }
}

/**
 * 게이트가 돌려보낸 글 하나를 넣어 기억을 한 걸음 나아가게 한다.
 * - 지문이 없으면 기억은 그대로다(세지도 끊지도 않는다: 게이트 밖 사유로 돌려보낸 글이 낀 연속을 끊지 않는다)
 * - 지문이 같으면 횟수를 더하고, 문턱에 처음 닿을 때만 알린다. 문턱이 1 이상의 정수가 아니면 알리지 않는다
 * - 지문이 다르면 그 지문부터 다시 센다(알림 표시도 새로 시작한다)
 */
export function stepGateRepeat(state: GateRepeatState | undefined, feedback: string, threshold: number = GATE_REPEAT_THRESHOLD): GateRepeatStep {
  const fingerprint = fingerprintOf(feedback);
  if (!fingerprint) return { state };
  const same = state !== undefined && state.key === fingerprint.key;
  const count = same ? state.count + 1 : 1;
  const armed = Number.isInteger(threshold) && threshold >= 1;
  const reached = armed && count >= threshold;
  const alreadyNotified = same && state.notified;
  const next: GateRepeatState = { key: fingerprint.key, count, checks: fingerprint.checks, notified: alreadyNotified || reached };
  if (reached && !alreadyNotified) return { state: next, notify: { count, checks: describeChecks(fingerprint.checks) } };
  return { state: next };
}

const CHECK_CHARS = 60;
const CHECKS_SHOWN = 3;

/** 화면·알림에 낼 검사 이름. 에이전트가 만든 글이 섞일 수 있어 제어 문자·이스케이프를 거르고 줄이며 셋까지만 적는다 */
export function describeChecks(checks: readonly string[]): string {
  const clean = checks
    .map((check) => cleanDraftText(stripEscapes(check)).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((check) => (check.length > CHECK_CHARS ? `${check.slice(0, CHECK_CHARS).trimEnd()}…` : check));
  const shown = clean.slice(0, CHECKS_SHOWN).join(', ');
  return clean.length > CHECKS_SHOWN ? `${shown} 외 ${clean.length - CHECKS_SHOWN}개` : shown;
}

/** CSI·OSC 이스케이프 시퀀스를 통째로 지운다(ESC 한 글자만 지우면 `[31m` 같은 꼬리가 남는다) */
export function stripEscapes(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
}

export interface GateRepeatView {
  count: number;
  checks: string;
}

/** desk·상태에 보일 값. 알린 연속만 보인다(문턱 아래의 연속은 아직 알릴 일이 아니다) */
export function gateRepeatView(state: GateRepeatState | undefined): GateRepeatView | undefined {
  if (!state || !state.notified) return undefined;
  return { count: state.count, checks: describeChecks(state.checks) };
}

/** 세션 알림 글. 화면 문구라 내부 문서 번호를 쓰지 않는다 */
export function gateRepeatNotice(view: GateRepeatView): string {
  const where = view.checks ? `(${view.checks})` : '';
  return `같은 게이트 실패가 ${view.count}번 연속으로 되풀이되고 있습니다${where}. 에이전트가 고칠 수 없는 환경·설정 문제일 수 있으니 확인해 보세요. 게이트와 돌려보내기는 그대로 계속되고, 시도 상한에 닿으면 멈춥니다`;
}
