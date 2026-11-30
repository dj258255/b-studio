/**
 * 터미널 출력(화면 제어 문자 포함)을 글 줄로 되살리는 작은 해석기. 휴대폰 앱용이다 — 서식(색)은 버리고 글만 남긴다.
 * CLI의 desk가 쓰는 @xterm/headless(apps/cli/src/ctl/screen-read.ts)는 React Native에서 돌린다는 보장이 없어 쓰지 않았다.
 *
 * 하는 것: 줄바꿈·캐리지 리턴·백스페이스·탭, 커서 이동(A B C D E F G H f d), 지우기(J K X P), 줄 넣기·빼기(L M), 자동 줄바꿈, 한글·한자 같은 넓은 글자(2칸).
 * 하지 않는 것(한계): 대체 화면(전체 화면 프로그램은 같은 화면에 겹쳐 그려진다), 스크롤 영역, 글꼴 서식, 결합 문자, 이모지 폭 계산의 모든 경우
 */
const MAX_LINES = 2_000;
/** 크기와 숫자 인자의 상한. 화면 제어 문자는 믿을 수 없는 입력이라 큰 값으로 메모리나 시간을 쓰게 하지 못한다 */
const MAX_COLS = 1_000;
const MAX_ROWS = 500;
const MAX_PARAM = 1_000;

function clampSize(value: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function cellWidth(cp: number): 1 | 2 {
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2;
  return 1;
}

export class ScreenText {
  #cols: number;
  #rows: number;
  /** 칸 배열. 넓은 글자는 글자 칸 뒤에 ''를 둔다 */
  #lines: string[][] = [[]];
  /** 지금 화면이 시작하는 줄 */
  #top = 0;
  #row = 0;
  #col = 0;
  #saved: { row: number; col: number } | undefined;
  #carry = '';
  readonly #decoder = new TextDecoder('utf-8');

  constructor(cols = 120, rows = 32) {
    this.#cols = clampSize(cols, MAX_COLS, 120);
    this.#rows = clampSize(rows, MAX_ROWS, 32);
  }

  resize(cols: number, rows: number): void {
    this.#cols = clampSize(cols, MAX_COLS, this.#cols);
    this.#rows = clampSize(rows, MAX_ROWS, this.#rows);
    // 줄여도 커서와 화면 시작이 새 범위 안에 있게 한다
    this.#col = Math.min(this.#col, this.#cols - 1);
    if (this.#row - this.#top >= this.#rows) this.#top = this.#row - this.#rows + 1;
    for (const cells of this.#lines) if (cells.length > this.#cols) cells.length = this.#cols;
    if (this.#saved) this.#saved = { row: Math.min(this.#saved.row, this.#row), col: Math.min(this.#saved.col, this.#cols - 1) };
  }

  reset(): void {
    this.#lines = [[]];
    this.#top = 0;
    this.#row = 0;
    this.#col = 0;
    this.#carry = '';
    this.#saved = undefined;
  }

  write(bytes: Uint8Array): void {
    const text = this.#carry + this.#decoder.decode(bytes, { stream: true });
    this.#carry = '';
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === '\x1b') {
        const used = this.#escape(text, i);
        if (used < 0) {
          // 조각이 중간에서 끊겼다. 다음 조각과 이어서 해석한다(너무 길면 버린다)
          if (text.length - i < 512) this.#carry = text.slice(i);
          return;
        }
        i += used;
        continue;
      }
      const cp = text.codePointAt(i)!;
      i += cp > 0xffff ? 2 : 1;
      this.#put(cp);
    }
  }

  /** 지난 줄과 지금 화면의 글. 줄 끝의 공백과 끝의 빈 줄은 지운다 */
  lines(): string[] {
    const out = this.#lines.map((cells) => cells.join('').replace(/\s+$/, ''));
    while (out.length > 0 && out[out.length - 1] === '') out.pop();
    return out;
  }

  /** 마지막 count줄 */
  tail(count: number): string[] {
    return this.lines().slice(-count);
  }

  #ensure(row: number): void {
    while (this.#lines.length <= row) this.#lines.push([]);
  }

  #lineFeed(): void {
    this.#row += 1;
    this.#ensure(this.#row);
    if (this.#row - this.#top >= this.#rows) this.#top = this.#row - this.#rows + 1;
    this.#trim();
  }

  /** 줄을 늘리는 모든 동작 뒤에 부른다: 지난 줄이 상한을 넘으면 앞을 버리고 기억해 둔 줄 번호를 같이 당긴다 */
  #trim(): void {
    if (this.#lines.length <= MAX_LINES) return;
    const drop = this.#lines.length - MAX_LINES;
    this.#lines.splice(0, drop);
    this.#row = Math.max(0, this.#row - drop);
    this.#top = Math.max(0, this.#top - drop);
    if (this.#saved) this.#saved = { row: Math.max(0, this.#saved.row - drop), col: this.#saved.col };
  }

  #put(cp: number): void {
    switch (cp) {
      case 0x0a:
      case 0x0b:
      case 0x0c:
        this.#lineFeed();
        return;
      case 0x0d:
        this.#col = 0;
        return;
      case 0x08:
        this.#col = Math.max(0, this.#col - 1);
        return;
      case 0x09:
        this.#col = Math.min(this.#cols - 1, (Math.floor(this.#col / 8) + 1) * 8);
        return;
      default:
        break;
    }
    if (cp < 0x20 || cp === 0x7f) return;
    const width = cellWidth(cp);
    if (this.#col + width > this.#cols) {
      this.#col = 0;
      this.#lineFeed();
    }
    this.#ensure(this.#row);
    const cells = this.#lines[this.#row]!;
    while (cells.length < this.#col) cells.push(' ');
    // 넓은 글자의 반쪽을 덮어쓰면 남은 반쪽은 공백으로 둔다
    if (cells[this.#col] === '') cells[this.#col - 1] = ' ';
    if (width === 1 && cells[this.#col + 1] === '') cells[this.#col + 1] = ' ';
    cells[this.#col] = String.fromCodePoint(cp);
    if (width === 2) cells[this.#col + 1] = '';
    this.#col += width;
  }

  /** ESC로 시작하는 순서 하나를 해석한다. 쓴 길이를, 조각이 끊겼으면 -1을 돌려준다 */
  #escape(text: string, at: number): number {
    const next = text[at + 1];
    if (next === undefined) return -1;
    if (next === '[') {
      let end = at + 2;
      while (end < text.length && !/[\x40-\x7e]/.test(text[end]!)) end += 1;
      if (end >= text.length) return -1;
      this.#csi(text.slice(at + 2, end), text[end]!);
      return end + 1 - at;
    }
    if (next === ']' || next === 'P' || next === '_' || next === '^' || next === 'X') {
      // OSC·DCS 따위: BEL 또는 ESC \ 까지 건너뛴다
      for (let end = at + 2; end < text.length; end++) {
        if (text[end] === '\x07') return end + 1 - at;
        if (text[end] === '\x1b') {
          if (text[end + 1] === undefined) return -1;
          if (text[end + 1] === '\\') return end + 2 - at;
        }
      }
      return -1;
    }
    if (next === '(' || next === ')' || next === '*' || next === '+' || next === '#' || next === ' ') return text[at + 2] === undefined ? -1 : 3;
    if (next === '7') this.#saved = { row: this.#row, col: this.#col };
    else if (next === '8') {
      // 저장한 적이 없거나 크기를 줄인 뒤여도 화면 안으로 자른다(CSI u와 같은 길)
      const saved = this.#saved ?? { row: this.#top, col: 0 };
      this.#moveTo(saved.row, saved.col);
    } else if (next === 'M') this.#row = Math.max(this.#top, this.#row - 1);
    else if (next === 'D') this.#lineFeed();
    else if (next === 'E') {
      this.#col = 0;
      this.#lineFeed();
    } else if (next === 'c') this.reset();
    return 2;
  }

  /** 커서를 화면(top부터 rows줄, cols칸) 안으로 잘라 옮기고 줄을 만든다. 모든 커서 이동·복원이 이 길을 지난다 */
  #moveTo(row: number, col: number): void {
    const bottom = this.#top + this.#rows - 1;
    this.#row = Math.min(bottom, Math.max(this.#top, Number.isFinite(row) ? row : this.#top));
    this.#ensure(this.#row);
    this.#col = Math.min(this.#cols - 1, Math.max(0, Number.isFinite(col) ? col : 0));
    this.#trim();
  }

  #csi(body: string, final: string): void {
    const priv = /^[?<>=]/.test(body);
    if (priv) return; // 모드 설정(?25l, ?2004h, ?1049h 등)은 무시한다
    const params = body.split(';').map((p) => (p === '' ? undefined : Number.parseInt(p, 10)));
    const n = (index: number, fallback: number): number => {
      const value = params[index];
      return value === undefined || Number.isNaN(value) || value === 0 ? fallback : Math.min(value, MAX_PARAM);
    };
    const move = (row: number, col: number): void => this.#moveTo(row, col);
    const cells = (): string[] => this.#lines[this.#row]!;
    switch (final) {
      case 'A':
        return move(this.#row - n(0, 1), this.#col);
      case 'B':
        return move(this.#row + n(0, 1), this.#col);
      case 'C':
        return move(this.#row, this.#col + n(0, 1));
      case 'D':
        return move(this.#row, this.#col - n(0, 1));
      case 'E':
        return move(this.#row + n(0, 1), 0);
      case 'F':
        return move(this.#row - n(0, 1), 0);
      case 'G':
        return move(this.#row, n(0, 1) - 1);
      case 'd':
        return move(this.#top + n(0, 1) - 1, this.#col);
      case 'H':
      case 'f':
        return move(this.#top + n(0, 1) - 1, n(1, 1) - 1);
      case 'J': {
        const mode = params[0] ?? 0;
        if (mode === 0) {
          cells().length = Math.min(cells().length, this.#col);
          for (let r = this.#row + 1; r < this.#lines.length; r++) this.#lines[r] = [];
        } else if (mode === 1) {
          for (let r = this.#top; r < this.#row; r++) this.#lines[r] = [];
          const row = cells();
          for (let c = 0; c <= this.#col && c < row.length; c++) row[c] = ' ';
        } else if (mode === 2) {
          for (let r = this.#top; r < this.#lines.length; r++) this.#lines[r] = [];
        }
        return;
      }
      case 'K': {
        const mode = params[0] ?? 0;
        const row = cells();
        if (mode === 0) row.length = Math.min(row.length, this.#col);
        else if (mode === 1) for (let c = 0; c <= this.#col && c < row.length; c++) row[c] = ' ';
        else if (mode === 2) this.#lines[this.#row] = [];
        return;
      }
      case 'X': {
        const row = cells();
        for (let c = this.#col; c < this.#col + n(0, 1) && c < row.length; c++) row[c] = ' ';
        return;
      }
      case 'P':
        cells().splice(this.#col, n(0, 1));
        return;
      case '@': {
        const row = cells();
        while (row.length < this.#col) row.push(' ');
        row.splice(this.#col, 0, ...new Array<string>(Math.min(n(0, 1), this.#cols)).fill(' '));
        row.length = Math.min(row.length, this.#cols);
        return;
      }
      case 'L':
        this.#lines.splice(this.#row, 0, ...Array.from({ length: Math.min(n(0, 1), this.#rows) }, (): string[] => []));
        this.#trim();
        return;
      case 'M':
        this.#lines.splice(this.#row, Math.min(n(0, 1), this.#rows, this.#lines.length - this.#row));
        this.#ensure(this.#row);
        return;
      case 's':
        this.#saved = { row: this.#row, col: this.#col };
        return;
      case 'u':
        if (this.#saved) move(this.#saved.row, this.#saved.col);
        return;
      default:
        return; // m(서식) 등
    }
  }
}
