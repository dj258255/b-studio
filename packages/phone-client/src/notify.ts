import { gateOf, GATE_LABEL, phaseOf, type GateState, type Phase, type PhaseItem } from './phase';

export type WaitEventKind = 'permission' | 'question' | 'input' | 'turn-ended' | 'done' | 'error';

export interface WaitEvent {
  id: string;
  kind: WaitEventKind;
  title: string;
  body: string;
}

export type WaitMemory = ReadonlyMap<string, { phase: Phase; gate: GateState }>;

/**
 * 목록이 바뀔 때 사람이 알아야 할 변화(권한·질문·입력 대기, 요청이 끝남, 세션 끝남·오류)를 가른다. 로컬 알림용이다.
 * 처음 받은 목록(prev가 없음)은 알리지 않는다: 이미 그 상태였던 것을 지금 일어난 일처럼 울리지 않는다.
 * 같은 상태가 이어지는 동안은 다시 알리지 않는다(상태가 바뀔 때만)
 */
export function diffWaits(prev: WaitMemory | undefined, items: readonly (PhaseItem & { title?: string })[]): { events: WaitEvent[]; next: Map<string, { phase: Phase; gate: GateState }> } {
  const next = new Map<string, { phase: Phase; gate: GateState }>();
  const events: WaitEvent[] = [];
  for (const item of items) {
    if (item.id.startsWith('plan:')) continue;
    const phase = phaseOf(item);
    const gate = gateOf(item);
    next.set(item.id, { phase, gate });
    const before = prev?.get(item.id);
    if (!prev || (before && before.phase === phase && before.gate === gate)) continue;
    const title = item.title || item.id;
    const phaseChanged = before?.phase !== phase;
    if (phaseChanged && phase === 'permission') events.push({ id: item.id, kind: 'permission', title, body: '권한 확인을 기다립니다' });
    else if (phaseChanged && phase === 'question') events.push({ id: item.id, kind: 'question', title, body: '질문에서 기다립니다' });
    else if (phaseChanged && phase === 'input') events.push({ id: item.id, kind: 'input', title, body: '입력을 기다립니다' });
    else if (phaseChanged && phase === 'done') events.push({ id: item.id, kind: 'done', title, body: '세션이 끝났습니다' });
    else if (phaseChanged && phase === 'error') events.push({ id: item.id, kind: 'error', title, body: item.reason ? `오류: ${item.reason}` : '세션이 오류로 끝났습니다' });
    else if (phase === 'idle' && gate !== 'verifying' && ((phaseChanged && before?.phase === 'working') || (!phaseChanged && before?.gate === 'verifying'))) {
      events.push({ id: item.id, kind: 'turn-ended', title, body: `요청이 끝났습니다 · 게이트 ${GATE_LABEL[gate]}${gate === 'failed' && item.reason ? `: ${item.reason}` : ''}` });
    }
  }
  return { events, next };
}
