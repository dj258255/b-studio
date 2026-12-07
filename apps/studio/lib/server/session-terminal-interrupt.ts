/**
 * 사람이 터미널로 보낸 입력이 CLI의 턴을 끊는 키인가(ADR-304). 서버가 스스로 보내는 끊기(interruptSessionTerminal)는 여기를 거치지 않는다 —
 * 이 판정은 사람이 보낸 입력(desk·studio keys가 닿는 터미널 입력 라우트)에만 쓴다.
 *
 * 끊는 키는 Esc 하나(`\x1b`만)와 Ctrl-C(`\x03`)다. `\x1b[A`처럼 ESC로 시작하는 다른 키 열은 끊는 키가 아니다.
 * 붙여넣기 표지 안의 글은 키 입력이 아니라 글이라 건너뛴다(붙여 넣은 글 속의 제어 글자로 끊김을 꾸밀 수 없게). 끝맺지 않은 붙여넣기는 끝까지 글로 본다
 * 끊는 키로 잘못 본 것은 "끊긴 듯함(추정)" 표시가 잘못 걸리는 것뿐이고 다음 훅이 지운다. 놓친 것은 지금까지와 같다(작업 중으로 남는다)
 */
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

export function isInterruptInput(data: string): boolean {
  let rest = data;
  let keys = '';
  for (;;) {
    const start = rest.indexOf(PASTE_START);
    if (start < 0) {
      keys += rest;
      break;
    }
    keys += rest.slice(0, start);
    const end = rest.indexOf(PASTE_END, start + PASTE_START.length);
    if (end < 0) break;
    rest = rest.slice(end + PASTE_END.length);
  }
  return keys === '\x1b' || keys.includes('\x03');
}
