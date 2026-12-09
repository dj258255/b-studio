/**
 * 셸 통합 표지(OSC 133) 해석기. 셸이 프롬프트마다 내보내는 표지로 "지금 프롬프트인가·명령이 도는가·언제 끝났고 종료 코드가 얼마인가"를 읽는다.
 *   ESC ] 133 ; A ; aid=<표식> BEL        프롬프트 시작
 *   ESC ] 133 ; B ; aid=<표식> BEL        입력 시작(프롬프트가 끝났다)
 *   ESC ] 133 ; C ; aid=<표식> BEL        출력 시작(명령이 돌기 시작했다)
 *   ESC ] 133 ; E ; aid=<표식> BEL        출력 끝(zsh만: 프롬프트 줄맞춤 글자가 나오기 직전. 없으면 D까지가 출력이다)
 *   ESC ] 133 ; D ; <종료 코드> ; aid=<표식> BEL   명령이 끝났다
 * 끝은 BEL이나 ST(ESC \). 순수 함수 꼴이다(입력 조각을 받아 조각과 표지를 낸다).
 *
 * 표식(aid): 명령이 찍는 출력에도 이 표지가 들어 있을 수 있다(파일·네트워크에서 온 글을 그대로 찍는 경우). 셸을 띄울 때 정한 무작위 표식이
 * 맞는 표지만 표지로 읽고, 틀리거나 없는 것은 그냥 글로 돌려준다. 그래야 출력이 가짜 "끝났다 · 종료 코드 0"을 만들 수 없다.
 * 이 해석기는 믿을 표식이 없으면(nonce 없음) 표지를 하나도 읽지 않는다
 */

export type MarkKind = 'A' | 'B' | 'C' | 'D' | 'E';

export type Chunk = { type: 'text'; text: string } | { type: 'mark'; kind: MarkKind; /** D에서만. 읽지 못했으면 undefined */ exit?: number };

/** 끝나지 않은 OSC를 붙잡아 두는 상한(글자). 넘으면 표지가 아닌 글로 흘려보낸다(끝 없는 출력이 메모리를 먹지 않게) */
export const MAX_PENDING_OSC = 512;

const ESC = '\x1b';
const BEL = '\x07';

function parseMark(body: string, nonce: string): Chunk | undefined {
  // body: "133;A;aid=..." 꼴(앞의 ESC ]와 끝의 BEL/ST는 뗐다)
  const parts = body.split(';');
  if (parts[0] !== '133' || parts.length < 2) return undefined;
  const kind = parts[1];
  if (kind !== 'A' && kind !== 'B' && kind !== 'C' && kind !== 'D' && kind !== 'E') return undefined;
  const rest = parts.slice(2);
  const aids = rest.filter((part) => part.startsWith('aid='));
  // 표식이 정확히 하나, 그리고 우리 것이어야 한다
  if (aids.length !== 1 || aids[0] !== `aid=${nonce}`) return undefined;
  if (kind !== 'D') return { type: 'mark', kind };
  const first = rest.find((part) => !part.startsWith('aid='));
  const exit = first !== undefined && /^\d{1,3}$/.test(first) && Number(first) <= 255 ? Number(first) : undefined;
  return { type: 'mark', kind, ...(exit === undefined ? {} : { exit }) };
}

export class Osc133Parser {
  readonly #nonce: string | undefined;
  #pending = '';

  constructor(nonce: string | undefined) {
    this.#nonce = nonce && nonce.length >= 8 ? nonce : undefined;
  }

  /** 조각 하나를 먹고 글과 표지를 순서대로 돌려준다. 끝나지 않은 표지 앞부분은 다음 조각까지 들고 있는다 */
  feed(data: string): Chunk[] {
    const out: Chunk[] = [];
    let text = '';
    const flush = (): void => {
      if (text) out.push({ type: 'text', text });
      text = '';
    };
    const s = this.#pending + data;
    this.#pending = '';
    let at = 0;
    while (at < s.length) {
      const esc = s.indexOf(ESC, at);
      if (esc < 0) {
        text += s.slice(at);
        break;
      }
      text += s.slice(at, esc);
      // ESC 하나로 조각이 끝났거나 "ESC ]"가 끝나지 않았다
      if (esc === s.length - 1) {
        this.#pending = ESC;
        break;
      }
      if (s[esc + 1] !== ']') {
        text += ESC;
        at = esc + 1;
        continue;
      }
      // OSC: 끝(BEL 또는 ESC \)을 찾는다. 다른 ESC가 먼저 오면 OSC가 중단된 것이라 글로 둔다
      let end = -1;
      let endLength = 0;
      let aborted = false;
      for (let i = esc + 2; i < s.length; i += 1) {
        const char = s[i];
        if (char === BEL) {
          end = i;
          endLength = 1;
          break;
        }
        if (char === ESC) {
          if (i + 1 >= s.length) break; // 다음 조각이 와야 안다
          if (s[i + 1] === '\\') {
            end = i;
            endLength = 2;
          } else {
            aborted = true;
          }
          break;
        }
      }
      if (end < 0) {
        if (aborted || s.length - esc > MAX_PENDING_OSC) {
          // 중단되었거나 너무 길다: "ESC ]"만 글로 내보내고 그 뒤부터 다시 읽는다
          text += s.slice(esc, esc + 2);
          at = esc + 2;
          continue;
        }
        this.#pending = s.slice(esc);
        break;
      }
      const whole = s.slice(esc, end + endLength);
      const mark = this.#nonce ? parseMark(s.slice(esc + 2, end), this.#nonce) : undefined;
      if (mark) {
        flush();
        out.push(mark);
      } else {
        text += whole;
      }
      at = end + endLength;
    }
    flush();
    return out;
  }

  /** 들고 있는 끝나지 않은 조각의 길이(시험용) */
  get pendingLength(): number {
    return this.#pending.length;
  }
}
