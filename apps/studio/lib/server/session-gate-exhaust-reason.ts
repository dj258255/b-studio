import { cleanDraftText } from './session-terminal-draft';
import { describeChecks, stripEscapes } from './session-gate-repeat';

/**
 * 시도 상한으로 실행을 닫을 때 요약에 덧붙일 "마지막으로 실패한 검사와 이유".
 * 표시만 더한다: 판정·되돌리기·시도 상한은 읽지도 바꾸지도 않는다. 틀리는 방향은 "붙이지 않는 쪽"이다(만들다 던지거나 믿을 수 없으면 빈 글).
 */

/** 게이트에서 읽는 사실. `VerificationGate`의 일부다 */
export interface ExhaustGateFacts {
  /** 마지막 검증에서 플랫폼이 실행한 검사 결과 */
  readonly checks: readonly { stage: string; name: string; ok: boolean; detail?: string }[];
  readonly platformFailure: string | undefined;
}

const REASON_LINES = 3;
const REASON_LINE_CHARS = 100;
const REASON_CHARS = 280;
/** 모든 실패에 붙는 머리말이라 이유가 아니다 */
const BASELINE_NOTE = '변경 전 기준:';

function cleanLine(text: string): string {
  return cleanDraftText(stripEscapes(text)).replace(/\s+/g, ' ').trim();
}

/**
 * ` — 마지막 실패: test/app-test (종료 코드 1 / FAIL app-test)` 꼴의 한 줄. 붙일 것이 없으면 빈 글.
 * 검사 결과는 게이트가 가장 최근에 돌린 한 번의 것이다. 플랫폼 실패(검사 결과가 이번 시도의 것이 아닐 수 있다)면 붙이지 않는다.
 * 에이전트가 만든 글이 섞이므로 거르고 줄 수·글자 수를 제한한다
 */
export function exhaustReasonSuffix(gate: ExhaustGateFacts): string {
  try {
    if (gate.platformFailure) return '';
    const failed = gate.checks.filter((check) => !check.ok);
    if (failed.length === 0) return '';
    const names = describeChecks(failed.map((check) => `${check.stage}/${check.name}`));
    if (!names) return '';
    const lines = (failed[0]?.detail ?? '')
      .split('\n')
      .map(cleanLine)
      .filter((line) => line && !line.startsWith(BASELINE_NOTE))
      .slice(0, REASON_LINES)
      .map((line) => (line.length > REASON_LINE_CHARS ? `${line.slice(0, REASON_LINE_CHARS).trimEnd()}…` : line));
    let why = lines.join(' / ');
    if (why.length > REASON_CHARS) why = `${why.slice(0, REASON_CHARS).trimEnd()}…`;
    return ` — 마지막 실패: ${names}${why ? ` (${why})` : ''}`;
  } catch (error) {
    console.error('[b-studio] 마지막 실패 이유를 만들지 못했습니다', error instanceof Error ? error.message : error);
    return '';
  }
}
