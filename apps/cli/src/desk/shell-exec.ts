/**
 * 셸 칸에 명령을 한 줄 넣고, 그 명령의 출력과 종료 코드를 셸 통합 표지(OSC 133)로 잘라 돌려준다(jangseung exec).
 *
 * 막는 쪽/여는 쪽: 이 모듈의 거절은 모두 "넣지 않는" 쪽이다. 프롬프트에서 입력을 기다리는 것이 표지로 확인될 때만 넣는다.
 * 모르는 상태(표지가 안 왔다, 표지 순서가 어긋났다, 입력줄에 글이 있다)는 전부 거절이다.
 */
import { Osc133Parser, type Chunk } from './osc133';

export type ShellPhase =
  /** 표지를 한 번도 못 받았다: 셸 통합이 없거나(다른 셸·중첩 셸·rc가 덮어씀) 첫 프롬프트가 아직 안 떴다 */
  | 'unknown'
  /** 프롬프트를 그리는 중(A를 받았고 B는 아직) */
  | 'prompt'
  /** 입력을 기다린다(B를 받았다) */
  | 'input'
  /** 명령이 돈다(C를 받았다). D를 받기 전까지 */
  | 'busy';

export type RefuseReason = 'closed' | 'no-integration' | 'busy' | 'dirty-line' | 'invalid' | 'too-long' | 'in-flight';

export type ExecOutcome =
  | { status: 'done'; exitCode: number; output: string; truncated: boolean; outputBytes: number }
  /** 시간 안에 끝나지 않았다. 명령은 셸에서 계속 돈다(끄지 않았다) */
  | { status: 'timeout'; output: string; truncated: boolean; outputBytes: number }
  /** 넣었지만 끝을 확인하지 못했다(셸이 끝났다, 표지 순서가 어긋났다, 종료 코드를 읽지 못했다) */
  | { status: 'lost'; message: string; output: string; truncated: boolean; outputBytes: number }
  | { status: 'refused'; reason: RefuseReason; message: string };

export interface ExecRequest {
  argv: string[];
  timeoutMs: number;
  /** 출력을 모으는 상한(바이트). 넘는 뒤는 세기만 한다 */
  maxBytes: number;
}

/** 프롬프트를 그리는 중인 셸이 입력 대기(B)로 가기를 기다리는 시간 */
const PROMPT_WAIT_MS = 1_500;

export const LIMITS = {
  argvCount: 256,
  /** 입력 한 줄 상한(글자). 터미널의 줄 편집기가 한 번에 받는 양에 여유를 둔다 */
  lineChars: 8192,
  timeoutMs: { min: 1_000, max: 3_600_000 },
  maxBytes: { min: 1, max: 8 * 1024 * 1024 },
} as const;

/** 인용 없이 써도 되는 글자만으로 된 낱말 */
const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** 인자 하나를 POSIX 셸 낱말 하나로 만든다(작은따옴표로 감싸고 안의 작은따옴표는 '\'' 로) */
export function quoteWord(word: string): string {
  if (SAFE_WORD.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * PTY에 한 줄을 치므로 제어 문자는 줄 편집기가 키로 읽는다(탭은 자동 완성, ESC는 키 시퀀스, ^D는 셸 끝내기, 개행은 Enter).
 * 인용으로 막을 수 없으므로 아예 거절한다: C0(탭 포함)·DEL·C1·줄/문단 구분자. 틀린 UTF-16(짝 없는 서로게이트)도 거절한다
 */
export function controlCharIn(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
}

/** argv를 셸 한 줄로 만든다. 거절 이유가 있으면 그 글을 돌려준다 */
export function commandLine(argv: readonly string[]): { line: string } | { error: string } {
  if (argv.length === 0) return { error: '실행할 명령이 없습니다' };
  if (argv.length > LIMITS.argvCount) return { error: `인자가 너무 많습니다(상한 ${LIMITS.argvCount}개)` };
  for (const word of argv) {
    if (typeof word !== 'string') return { error: '명령과 인자는 글이어야 합니다' };
    if (controlCharIn(word)) return { error: '명령·인자에 제어 문자(개행·탭·ESC 등)가 있어 넣지 않습니다. 줄 편집기가 키로 읽습니다' };
  }
  if (argv[0] === '') return { error: '명령 이름이 비어 있습니다' };
  const line = argv.map(quoteWord).join(' ');
  if (line.length > LIMITS.lineChars) return { error: `명령이 너무 깁니다(상한 ${LIMITS.lineChars}자)` };
  return { line };
}

/** 모은 출력을 사람·스크립트가 읽을 글로 다듬는다: 색·OSC 제거, CRLF → LF, 줄 안의 되감기(\r) 처리, 남은 제어 문자 제거 */
export function cleanOutput(raw: string): string {
  let text = raw.replace(/\x1b\[[0-9;:?<=>]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]|\x1b[()][0-9A-Za-z]/g, '');
  text = text.replace(/\r\n/g, '\n');
  // 줄 안의 \r은 커서를 줄 앞으로 되돌린다(진행률 표시). 마지막 조각만 남긴다
  text = text
    .split('\n')
    .map((line) => (line.includes('\r') ? (line.split('\r').filter(Boolean).pop() ?? '') : line))
    .join('\n');
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f�]/g, '');
}

interface Armed {
  maxBytes: number;
  /** C를 받았다(명령이 돌기 시작했다) */
  started: boolean;
  /** 출력을 모으는 중(C 뒤, E나 D 전) */
  collecting: boolean;
  chunks: string[];
  bytes: number;
  total: number;
  truncated: boolean;
  finish: (outcome: ExecOutcome) => void;
}

export class ShellExec {
  readonly #parser: Osc133Parser;
  readonly #write: (data: string) => void;
  #phase: ShellPhase = 'unknown';
  /** B 뒤에 보이는 글이 나왔다(입력줄에 사람이 친 글이 있을 수 있다) */
  #typed = false;
  /** 입력줄 감시에서 조각 사이에 걸친 끝나지 않은 제어 시퀀스 */
  #tail = '';
  #armed: Armed | undefined;
  #ended = false;

  constructor(nonce: string | undefined, write: (data: string) => void) {
    this.#parser = new Osc133Parser(nonce);
    this.#write = write;
  }

  get phase(): ShellPhase {
    return this.#phase;
  }

  #inputWaiters: Array<() => void> = [];

  /** 셸이 끝났다. 기다리던 명령이 있으면 끝을 확인하지 못했다고 알린다 */
  end(): void {
    this.#ended = true;
    this.#settle({ status: 'lost', message: '셸이 끝났습니다', ...this.#snapshot() });
  }

  /** PTY가 낸 글을 먹는다(셸 칸을 그리는 쪽과 같은 글이다) */
  feed(data: string): void {
    for (const chunk of this.#parser.feed(data)) this.#on(chunk);
  }

  #snapshot(): { output: string; truncated: boolean; outputBytes: number } {
    const armed = this.#armed;
    if (!armed) return { output: '', truncated: false, outputBytes: 0 };
    return { output: cleanOutput(armed.chunks.join('')), truncated: armed.truncated, outputBytes: armed.total };
  }

  #settle(outcome: ExecOutcome): void {
    const armed = this.#armed;
    if (!armed) return;
    this.#armed = undefined;
    armed.finish(outcome);
  }

  #on(chunk: Chunk): void {
    if (chunk.type === 'text') {
      const armed = this.#armed;
      if (armed?.collecting) {
        // 상한은 모으기 전에 본다. 넘는 부분은 세기만 한다
        const size = Buffer.byteLength(chunk.text, 'utf8');
        armed.total += size;
        const room = armed.maxBytes - armed.bytes;
        if (room >= size) {
          armed.chunks.push(chunk.text);
          armed.bytes += size;
        } else {
          armed.truncated = true;
          if (room > 0) {
            armed.chunks.push(Buffer.from(chunk.text, 'utf8').subarray(0, room).toString('utf8'));
            armed.bytes += room;
          }
        }
      } else if (this.#phase === 'input' && !this.#typed) {
        // 입력줄에 보이는 글이 생겼다. 색·모드 전환 같은 제어 시퀀스는 글이 아니다
        const joined = this.#tail + chunk.text;
        const open = /\x1b(?:\[[0-9;:?<=>]*[ -/]*)?$/.exec(joined);
        this.#tail = open ? open[0] : '';
        // 줄바꿈도 글로 센다: 입력줄에서 Enter가 눌렸다는 뜻이다(표지가 멎은 뒤에도 낡은 '입력 중'을 믿지 않게)
        const visible = cleanOutput(open ? joined.slice(0, open.index) : joined).replace(/\r/g, '');
        if (visible !== '') this.#typed = true;
      }
      return;
    }
    switch (chunk.kind) {
      case 'A':
        this.#tail = '';
        // 명령이 도는 중에 A가 오면 D를 못 받은 것이다(표지 순서가 어긋났다)
        if (this.#armed?.started) this.#settle({ status: 'lost', message: '명령이 끝났다는 표지(D)를 받지 못한 채 프롬프트가 다시 떴습니다. 종료 코드를 알 수 없습니다', ...this.#snapshot() });
        // 넣었는데 C 없이 프롬프트가 다시 떴다: 줄이 실행되지 않았다
        else if (this.#armed) this.#settle({ status: 'lost', message: '넣은 줄이 실행되지 않고 프롬프트가 다시 떴습니다', ...this.#snapshot() });
        this.#phase = 'prompt';
        this.#typed = false;
        return;
      case 'B':
        this.#tail = '';
        this.#phase = 'input';
        this.#typed = false;
        for (const wake of this.#inputWaiters.splice(0)) wake();
        return;
      case 'C':
        this.#phase = 'busy';
        if (this.#armed) this.#armed.started = this.#armed.collecting = true;
        return;
      case 'E':
        // 출력 끝: 이 뒤(셸이 프롬프트 줄을 맞추려고 찍는 글자)는 출력이 아니다
        if (this.#armed) this.#armed.collecting = false;
        return;
      case 'D': {
        this.#phase = 'prompt';
        const armed = this.#armed;
        if (!armed) return;
        if (!armed.started) {
          this.#settle({ status: 'lost', message: '출력 시작 표지(C) 없이 끝 표지가 왔습니다. 종료 코드를 알 수 없습니다', ...this.#snapshot() });
          return;
        }
        if (chunk.exit === undefined) {
          this.#settle({ status: 'lost', message: '끝 표지에 종료 코드가 없습니다', ...this.#snapshot() });
          return;
        }
        this.#settle({ status: 'done', exitCode: chunk.exit, ...this.#snapshot() });
        return;
      }
    }
  }

  /**
   * 명령 하나를 넣고 끝나기를 기다린다. 넣기 전에 모든 것을 확인한다:
   * 셸 통합 표지를 받은 적이 있고, 지금 프롬프트에서 입력을 기다리고(B), 입력줄이 비어 보이고, 다른 exec가 없다.
   */
  async run(request: ExecRequest): Promise<ExecOutcome> {
    // 앞 명령이 방금 끝나 셸이 프롬프트를 그리는 중이면(D·A는 왔고 B는 아직) 잠깐 기다린다. 스크립트가 exec를 연달아 부를 때 생기는 경주다
    if (this.#phase === 'prompt' && !this.#armed) await this.#untilInput(PROMPT_WAIT_MS);
    return this.#run(request);
  }

  #untilInput(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref?.();
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.#inputWaiters.push(done);
    });
  }

  #run(request: ExecRequest): Promise<ExecOutcome> {
    const refuse = (reason: RefuseReason, message: string): Promise<ExecOutcome> => Promise.resolve({ status: 'refused', reason, message });
    if (this.#ended) return refuse('no-integration', '셸이 끝났습니다');
    if (
      !Number.isInteger(request.timeoutMs) ||
      request.timeoutMs < LIMITS.timeoutMs.min ||
      request.timeoutMs > LIMITS.timeoutMs.max ||
      !Number.isInteger(request.maxBytes) ||
      request.maxBytes < LIMITS.maxBytes.min ||
      request.maxBytes > LIMITS.maxBytes.max
    ) {
      return refuse('invalid', '시간·출력 상한이 허용 범위 밖입니다');
    }
    const built = commandLine(request.argv);
    if ('error' in built) return refuse(built.error.includes('너무') ? 'too-long' : 'invalid', built.error);
    if (this.#armed) return refuse('in-flight', '이 셸 칸에서 다른 exec가 돌고 있습니다');
    if (this.#phase === 'unknown') {
      return refuse('no-integration', '이 셸 칸은 셸 통합 표지를 보내지 않습니다(지원하는 셸은 zsh와 bash 4.4 이상이고, 첫 프롬프트가 뜬 뒤에 됩니다. 셸 안에서 다른 셸을 띄웠거나 rc 파일이 프롬프트 설정을 덮어쓴 경우도 포함입니다). 아무것도 넣지 않았습니다');
    }
    if (this.#phase !== 'input') {
      return refuse('busy', this.#phase === 'busy' ? '셸에서 앞 명령이 돌고 있습니다. 아무것도 넣지 않았습니다' : '셸이 프롬프트를 그리는 중입니다. 아무것도 넣지 않았습니다');
    }
    if (this.#typed) return refuse('dirty-line', '입력줄에 이미 글이 있습니다. 아무것도 넣지 않았습니다');

    return new Promise<ExecOutcome>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const armed: Armed = {
        maxBytes: request.maxBytes,
        started: false,
        collecting: false,
        chunks: [],
        bytes: 0,
        total: 0,
        truncated: false,
        finish: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      };
      this.#armed = armed;
      timer = setTimeout(() => {
        if (this.#armed !== armed) return;
        // 명령은 셸에서 계속 돈다. 우리는 더 모으지 않는다(이 뒤에 오는 D는 armed가 없어 무시된다)
        this.#settle({ status: 'timeout', ...this.#snapshot() });
      }, request.timeoutMs);
      timer.unref?.();
      // 줄 끝은 Enter(\r). 터미널의 줄 편집기는 원시 모드라 \r이 Enter다
      this.#write(`${built.line}\r`);
      // 넣은 뒤에는 입력줄이 비어 있지 않다(셸이 에코한다). 다음 프롬프트까지 새 exec를 막는 것은 #armed와 phase가 한다
      this.#typed = true;
    });
  }
}
