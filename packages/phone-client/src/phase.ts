/**
 * 세션 상태 판정. 스크립트 제어 CLI(apps/cli/src/ctl)와 휴대폰 앱이 같은 규칙을 쓰도록 여기 한 곳에 둔다.
 * 새 판정은 만들지 않는다: 스튜디오가 /api/agents에 준 state·terminal.waiting·gate를 이름만 붙여 가른다
 */

/** 판정에 쓰는 항목의 최소 모양(desk의 DeskItem이 이 모양을 만족한다) */
export interface PhaseItem {
  id: string;
  title?: string;
  projectName?: string;
  state: 'working' | 'idle' | 'booting' | 'dormant' | 'stopped' | 'done' | 'error';
  reason?: string;
  backend?: string;
  lastActivityAt: string;
  workingSince?: string;
  terminal?: { cli: 'up' | 'down'; waiting?: 'permission' | 'question' | 'input' | 'idle'; message?: string; inferred?: 'interrupted' };
  gate?: { state: 'verifying' | 'passed' | 'failed' | 'none'; checkpoints: number };
}

/** interrupted: 사람이 끊은 턴으로 **추정**한 상태(ADR-304). 끝났다는 증거가 아니다 */
export type Phase = 'working' | 'interrupted' | 'idle' | 'input' | 'permission' | 'question' | 'done' | 'error' | 'booting' | 'dormant';

/** 사람을 기다리는 것(권한·질문·입력)이 작업 중보다 앞선다: 기다리는 동안에도 state는 working일 수 있다 */
export function phaseOf(item: PhaseItem): Phase {
  const waiting = item.terminal?.waiting;
  if (item.state === 'error') return 'error';
  if (item.state === 'done' || item.state === 'stopped') return 'done';
  if (waiting === 'permission') return 'permission';
  if (waiting === 'question') return 'question';
  if (waiting === 'input') return 'input';
  if (item.state === 'booting') return 'booting';
  if (item.state === 'dormant') return 'dormant';
  // 사람이 끊어 Stop 훅이 오지 않은 것으로 추정한 턴(ADR-304). 작업 중으로 남은 세션에만 쓴다: 서버가 끊는 키 뒤 훅이 없을 때만 싣고 다음 훅이 지운다
  if (item.state === 'working' && item.terminal?.inferred === 'interrupted') return 'interrupted';
  if (item.state === 'working') return 'working';
  return 'idle';
}

export const PHASE_LABEL: Readonly<Record<Phase, string>> = {
  working: '작업 중',
  interrupted: '끊긴 듯함(추정)',
  idle: '쉼(다음 요청 대기)',
  input: '입력 필요',
  permission: '권한 대기',
  question: '질문',
  done: '끝남',
  error: '오류',
  booting: '켜는 중',
  dormant: '잠듦',
};

export type GateState = 'verifying' | 'passed' | 'failed' | 'none';

export function gateOf(item: PhaseItem): GateState {
  return item.gate?.state ?? 'none';
}

export const GATE_LABEL: Readonly<Record<GateState, string>> = {
  verifying: '검증 중',
  passed: '통과',
  failed: '실패',
  none: '판정 없음',
};

export type TypeBlock = 'ended' | 'no-cli' | 'permission' | 'input';

/**
 * 터미널에 글(text)이나 키(keys)를 보내도 되는 세션인가. 안 되면 까닭 종류를 돌려준다.
 * - 끝난 세션, CLI가 떠 있지 않은 터미널(셸에 들어가 명령으로 실행될 수 있다)에는 둘 다 보내지 않는다
 * - 권한·질문 창에서 글 뒤의 Enter는 그 창의 기본 선택이 되므로 글은 거절하고 키로만 답하게 한다
 */
export function typeBlock(item: PhaseItem, what: 'text' | 'keys'): TypeBlock | undefined {
  const phase = phaseOf(item);
  if (phase === 'done') return 'ended';
  if (item.terminal?.cli !== 'up') return 'no-cli';
  if (what === 'text') {
    if (phase === 'permission') return 'permission';
    if (phase === 'question' || phase === 'input') return 'input';
  }
  return undefined;
}

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';

/** 붙여 넣을 글. 붙여넣기 표지와 제어 글자(ESC 등)는 지운다 — 글 안의 표지가 붙여넣기를 일찍 끝내거나 키 입력이 되지 못하게 */
export function pasteText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(PASTE_END)
    .join('')
    .split(PASTE_START)
    .join('')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export interface Mark {
  phase: Phase;
  workingSince?: string;
  lastActivityAt: string;
}

export function markOf(item: PhaseItem): Mark {
  return { phase: phaseOf(item), ...(item.workingSince ? { workingSince: item.workingSince } : {}), lastActivityAt: item.lastActivityAt };
}

/**
 * 보낸 글을 CLI가 받았는가(Enter가 먹었는가). 받았다면 스튜디오의 상태에 흔적이 남는다: 작업이 시작되거나(workingSince가 새로 찍힘),
 * 마지막 활동 시각이 앞서거나, 권한·질문 창으로 넘어갔다. 이미 작업 중이었다면 "작업 중"은 증거가 아니라서 앞의 두 가지만 본다
 */
export function reacted(before: Mark, now: PhaseItem): boolean {
  const phase = phaseOf(now);
  if (phase === 'done' || phase === 'error') return true;
  // 권한·질문·입력 창으로 넘어간 것은 이미 작업 중이었어도 반응이다(CLI가 입력을 받고 사람을 기다린다)
  if (phase !== before.phase && (phase === 'permission' || phase === 'question' || phase === 'input')) return true;
  if (before.phase !== 'working' && phase === 'working') return true;
  if (now.workingSince && now.workingSince !== before.workingSince) return true;
  return Date.parse(now.lastActivityAt) > Date.parse(before.lastActivityAt);
}
