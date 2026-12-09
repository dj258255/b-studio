/**
 * `jangseung ls·new·send·keys·wait·read·status·events`와 `jangseung stop --session <id>`의 진입점.
 * 이 명령들은 desk와 같은 스튜디오 API를 부르는 얇은 겉이다(새 판정 없음). 자기 옵션을 따로 읽는다 —
 * 기존 명령의 옵션(--backend의 기본값 api 등)과 뜻이 겹치지 않게
 */
import { parseArgs } from 'node:util';
import { connectStudio, CtlError, type ConnectOptions } from './connect';
import { DEFAULT_TIMING, events, exitFor, keys, ls, newSession, read, send, status, stopSession, wait, type Ctx } from './commands';
import { finishSendText, readFileText, readStdinText, sendSourceOf, type StdinLike } from './send-input';
import { EXIT, WAIT_TARGETS, type WaitTarget } from './phase';
import { EXEC_DEFAULTS, execCommand } from './exec';
import { deskExecDirs } from '../desk/exec-socket';
import { commandLine, LIMITS } from '../desk/shell-exec';

export const CTL_COMMANDS: readonly string[] = ['ls', 'new', 'send', 'keys', 'wait', 'read', 'status', 'events', 'exec'];

export const CTL_USAGE = `스크립트로 세션 제어:
  jangseung ls [--project <p>] [--json]
  jangseung new <프로젝트> "<요청>" [--backend <b>] [--account <a>] [--model <m>] [--json]
  jangseung send <세션> "<글>" [--json]
  jangseung send <세션> --stdin [--json]
  jangseung send <세션> --from-file <경로> [--json]
  jangseung keys <세션> <키...> [--json]
  jangseung wait <세션> [--for idle|input|permission|done|gate|any] [--timeout <초>] [--changed] [--json]
  jangseung read <세션> [--lines <N>] [--raw] [--json]
  jangseung status <세션> [--json]
  jangseung stop --session <세션> [--json]
  jangseung events [--session <세션>] [--json]
  jangseung exec [--pane <칸 id>] [--desk <pid>] [--timeout <초>] [--max-bytes <N>] [--json] -- <명령> [인자...]
  모든 명령: --port <n>(스튜디오 포트, 기본: launch가 남긴 포트, 없으면 3000)

  <세션>은 id 전체나 겹치지 않는 앞부분이다. <프로젝트>는 id나 이름이다
  ls      세션 목록: id, 상태, 게이트, 프로젝트, AI, 제목, 마지막 활동(탭으로 나눈 줄). --project로 한 프로젝트만
  new     desk의 n과 같은 길로 세션을 만들고 터미널로 첫 요청을 보낸다. --backend를 안 주면 라우팅 규칙이 AI를 고른다.
          성공하면 stdout에 세션 id 한 줄만 쓴다(나머지는 stderr). --account·--model은 --backend와 함께 준다
  send    그 세션 터미널에 글을 붙여 넣고 Enter를 보낸다. CLI가 받았는지(작업 시작·활동 시각 갱신)를 확인하고, 아니면 Enter를 한 번 더 보낸다.
          그래도 확인하지 못하면 종료 코드 9. CLI가 안 떠 있거나 권한·질문 창이 떠 있으면 보내지 않는다(권한·질문은 keys로)
          --stdin  글을 표준 입력에서 끝까지 읽는다. --from-file <경로>  글을 정규 파일에서 읽는다. 인자 글·--stdin·--from-file은 하나만 쓴다(둘 이상이면 2).
                   명령줄에 글이 안 남아 ps 출력·셸 기록에 보이지 않고 여러 줄도 따옴표 없이 보낸다. 끝의 줄바꿈 하나(\n 또는 \r\n)는 떼고 보낸다
                   (echo·파일이 붙이는 줄바꿈이 빈 줄이 되어 Enter가 두 번 가지 않게). 빈 글은 2, 상한은 256KiB에서 붙여넣기 표지 12바이트를 뺀 값(서버가 받는 입력 상한).
                   표준 입력이 터미널이면 기다리지 않고 2로 끝난다. 이 둘로 보낸 글은 --json 출력·오류 글(CLI가 못 받았을 때의 화면 끝 줄 포함)에 싣지 않는다
  keys    키를 차례로 보낸다: ${'Enter Esc Tab S-Tab Space BSpace Delete Up Down Left Right Home End PgUp PgDn C-<글자> M-<글자> 또는 글자 하나(1 y n …)'}
  wait    조건이 될 때까지 기다린다(스튜디오의 이벤트 통로를 쓴다). 기본 --for any, 기본 --timeout 1800(0이면 끝없이)
          --changed  기다리기 시작한 순간의 상태는 무시하고, 상태가 한 번 바뀐 뒤에 조건이 맞을 때만 끝낸다(send 직후 아직 쉬는 상태를 보고 끝나지 않게).
                     시작 상태를 읽지 못하면 바뀐 것으로 치지 않는다. 시간 초과는 그대로 3
            idle        요청이 끝나 쉬는 중이고 게이트가 끝났다(게이트 실패면 종료 코드 1)
            input       CLI가 질문이나 입력을 기다린다
            permission  CLI가 권한 확인을 기다린다
            done        세션이 끝났다(멈춤)
            gate        게이트 판정이 나왔다(통과 0, 실패 1, 판정 없음 10)
            any         위 가운데 먼저 오는 것
  read    터미널 화면의 글(서식 없음). --lines N이면 지난 줄까지 합친 마지막 N줄, --raw면 서식 제어 문자를 남긴 지금 화면
  status  게이트 결과, 체크포인트, 바뀐 파일, 토큰, 확인 필요 항목
  stop    세션을 멈춘다(기록과 작업 복사본은 남는다). 스튜디오를 끄는 \`jangseung stop\`(옵션 없음)과 다르다. 빈 변수가 스튜디오를 끄지 않게 --session을 꼭 준다
  events  세션 상태가 바뀔 때마다 한 줄씩 낸다(--json이면 한 줄 JSON). 처음에 지금 세션을 snapshot으로 낸다. Ctrl-c로 끝낸다
  exec    desk의 셸 칸(Ctrl-b c)에 명령 하나를 넣고 출력과 종료 코드를 받는다. 이 명령만 스튜디오가 아니라 desk에 붙는다(셸 칸은 desk가 띄운 로컬 셸이다).
          명령과 인자는 \`--\` 뒤에 따로따로 준다(셸 문자열이 아니다. desk가 낱말마다 따옴표를 씌워 한 줄로 넣는다). 개행·탭·ESC 같은 제어 문자가 든 인자는 거절한다(2).
          프롬프트에서 입력을 기다리는 것이 셸 통합 표지로 확인될 때만 넣고, 앞 명령이 돌거나(12) 입력줄에 글이 있거나(12) 셸 통합이 없으면(13) 아무것도 넣지 않는다.
          칸은 기본으로 닫혀 있고 사람이 desk에서 Ctrl-b k로 연 칸에만 넣는다(닫힌 칸 16). 에이전트 세션 칸에는 넣지 않는다(14). --pane을 안 주면 셸 칸이 하나일 때 그 칸. --timeout 기본 300초(1~3600), 넘으면 3(명령은 셸에서 계속 돈다). --max-bytes 기본 1048576(상한 8388608), 넘는 출력은 잘라 알린다.
          성공하면 stdout에 명령의 출력만 쓴다. 명령이 0이 아닌 종료 코드로 끝나면 11(--json의 exitCode가 그 값). 끝을 확인하지 못하면 15

종료 코드:
  0 성공 · 조건 맞음(게이트를 기다렸다면 통과)       6 세션이 끝났는데 기다리던 조건이 아니다
  1 게이트 실패 · 세션 오류 · 스튜디오가 거절함        7 스튜디오에 붙지 못했다 · 인증 실패
  2 사용법                                           8 세션·프로젝트가 없다
  3 시간 초과                                        9 send: 보냈지만 CLI가 받았다는 확인을 못 했다
  4 권한 확인에서 기다린다                            10 gate: 쉬는 중인데 게이트 판정이 없다
  5 질문·입력 요구에서 기다린다                       11 exec: 명령이 0이 아닌 종료 코드로 끝났다
  12 exec: 셸이 바쁘다·입력줄에 글이 있어 넣지 않았다   13 exec: 셸 통합이 없어 넣지 않았다
  14 exec: 셸 칸이 아니라서(에이전트 칸 등) 넣지 않았다  15 exec: 넣었지만 끝·종료 코드를 확인하지 못했다
  16 exec: 그 칸을 사람이 스크립트에 열지 않아 넣지 않았다(desk에서 그 칸을 골라 Ctrl-b k)

인증:
  개인 PC는 jangseung launch가 만든 로컬 토큰 파일을 desk처럼 읽는다.
  인증을 켠 서버는 JANGSEUNG_URL(또는 --url), JANGSEUNG_USER(--user), JANGSEUNG_TOKEN(--token)을 준다. 토큰은 jangseung auth token <이름>이 내준 것이다.
  토큰은 명령줄 대신 환경 변수로 주는 편이 낫다(프로세스 목록에 보이지 않는다)
  터미널을 움직이는 명령(send·keys)은 세션을 만든 사람만 된다. 서버가 판정하고 이 명령은 그대로 따른다`;

const options = {
  json: { type: 'boolean', default: false },
  port: { type: 'string' },
  url: { type: 'string' },
  user: { type: 'string' },
  token: { type: 'string' },
  project: { type: 'string' },
  backend: { type: 'string' },
  account: { type: 'string' },
  model: { type: 'string' },
  for: { type: 'string' },
  timeout: { type: 'string' },
  changed: { type: 'boolean', default: false },
  stdin: { type: 'boolean', default: false },
  'from-file': { type: 'string' },
  lines: { type: 'string' },
  raw: { type: 'boolean', default: false },
  session: { type: 'string' },
  pane: { type: 'string' },
  desk: { type: 'string' },
  'max-bytes': { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
} as const;

function usageError(message?: string): number {
  if (message) console.error(message);
  console.error(CTL_USAGE);
  return EXIT.usage;
}

function positiveInt(raw: string | undefined, name: string, min: number): number | undefined | CtlError {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) return new CtlError(`${name}은(는) ${min} 이상의 정수여야 합니다 (지금 값: ${raw})`, EXIT.usage);
  return value;
}

export interface CtlDeps {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** 테스트가 스튜디오 없이 만든 손님을 끼운다 */
  connect?: (env: Record<string, string | undefined>, options: ConnectOptions) => ReturnType<typeof connectStudio>;
  timing?: Partial<typeof DEFAULT_TIMING>;
  signal?: AbortSignal;
  /** exec가 붙을 desk 소켓 폴더(기본: ~/.cache/jangseung/desk-exec. 새 자리가 없고 옛 ~/.cache/b-studio/desk-exec가 있으면 그것). 테스트가 임시 폴더를 준다 */
  execDir?: string;
  /** --stdin이 읽는 곳(기본: process.stdin). 테스트가 끼운다 */
  stdin?: StdinLike;
}

/** argv는 명령 이름부터다(예: ['wait', 's1', '--for', 'idle']). 종료 코드를 돌려준다 */
export async function ctlMain(argv: string[], deps: CtlDeps): Promise<number> {
  // exec는 명령을 `--` 뒤에 따로 받는다: 앞쪽만 옵션으로 읽고, 뒤는 한 글자도 해석하지 않고 그대로 낱말 배열로 쓴다
  const dash = argv[0] === 'exec' ? argv.indexOf('--') : -1;
  const execWords = dash >= 0 ? argv.slice(dash + 1) : [];
  let parsed: ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: dash >= 0 ? argv.slice(0, dash) : argv, allowPositionals: true, options });
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error));
  }
  const { positionals, values } = parsed;
  const [command, ...rest] = positionals;
  if (values.help) {
    console.log(CTL_USAGE);
    return EXIT.ok;
  }
  if (!command) return usageError();

  try {
    const port = positiveInt(values.port, '--port', 1);
    if (port instanceof CtlError) throw port;
    if (port !== undefined && port > 65535) throw new CtlError(`--port는 1~65535 사이의 정수여야 합니다 (지금 값: ${values.port})`, EXIT.usage);

    // 인자 검사는 스튜디오에 붙기 전에 끝낸다(틀린 사용법이 연결 오류로 가려지지 않게)
    let run: ((ctx: Ctx) => Promise<number>) | undefined;
    const need = (count: number, text: string): void => {
      if (rest.length !== count) throw new CtlError(`사용법: ${text}`, EXIT.usage);
    };
    if ((values.pane !== undefined || values.desk !== undefined || values['max-bytes'] !== undefined) && command !== 'exec') throw new CtlError('--pane·--desk·--max-bytes는 jangseung exec에서만 씁니다', EXIT.usage);
    if (command === 'exec') {
      const usage = '사용법: jangseung exec [--pane <칸 id>] [--desk <pid>] [--timeout <초>] [--max-bytes <N>] [--json] -- <명령> [인자...]';
      if (dash < 0 || rest.length !== 0 || execWords.length === 0) throw new CtlError(usage, EXIT.usage);
      // 제어 문자·너무 긴 줄은 desk에 붙기 전에 거절한다(desk도 같은 검사를 하므로 이쪽은 빠른 사용법 오류일 뿐이다)
      const built = commandLine(execWords);
      if ('error' in built) throw new CtlError(built.error, EXIT.usage);
      const timeout = positiveInt(values.timeout, '--timeout', LIMITS.timeoutMs.min / 1000);
      if (timeout instanceof CtlError) throw timeout;
      if (timeout !== undefined && timeout > LIMITS.timeoutMs.max / 1000) throw new CtlError(`--timeout은 ${LIMITS.timeoutMs.min / 1000}~${LIMITS.timeoutMs.max / 1000}초 사이여야 합니다 (지금 값: ${values.timeout})`, EXIT.usage);
      const maxBytes = positiveInt(values['max-bytes'], '--max-bytes', LIMITS.maxBytes.min);
      if (maxBytes instanceof CtlError) throw maxBytes;
      if (maxBytes !== undefined && maxBytes > LIMITS.maxBytes.max) throw new CtlError(`--max-bytes는 ${LIMITS.maxBytes.max} 이하여야 합니다 (지금 값: ${values['max-bytes']})`, EXIT.usage);
      const desk = positiveInt(values.desk, '--desk', 1);
      if (desk instanceof CtlError) throw desk;
      // desk에 붙는 명령이라 스튜디오에는 붙지 않는다
      return await execCommand({
        dir: deps.execDir ?? deskExecDirs(deps.env),
        argv: execWords,
        ...(values.pane === undefined ? {} : { pane: values.pane }),
        ...(desk === undefined ? {} : { desk }),
        timeoutSec: timeout ?? EXEC_DEFAULTS.timeoutSec,
        maxBytes: maxBytes ?? EXEC_DEFAULTS.maxBytes,
        json: values.json,
        out: deps.out,
        err: deps.err,
      });
    }
    if (values.changed && command !== 'wait') throw new CtlError('--changed는 jangseung wait에서만 씁니다', EXIT.usage);
    if ((values.stdin || values['from-file'] !== undefined) && command !== 'send') throw new CtlError('--stdin·--from-file은 jangseung send에서만 씁니다', EXIT.usage);
    let sendText: { text: string; fromArg: boolean } | undefined;
    switch (command) {
      case 'ls':
        need(0, 'jangseung ls [--project <p>] [--json]');
        run = (ctx) => ls(ctx, { ...(values.project === undefined ? {} : { project: values.project }) });
        break;
      case 'new':
        need(2, 'jangseung new <프로젝트> "<요청>" [--backend <b>] [--account <a>] [--model <m>] [--json]');
        if (!rest[1]!.trim()) throw new CtlError('요청이 비어 있습니다', EXIT.usage);
        if ((values.account !== undefined || values.model !== undefined) && values.backend === undefined) throw new CtlError('--account·--model은 --backend와 함께 줍니다', EXIT.usage);
        run = (ctx) => newSession(ctx, { project: rest[0]!, request: rest[1]!, ...(values.backend === undefined ? {} : { backend: values.backend }), ...(values.account === undefined ? {} : { account: values.account }), ...(values.model === undefined ? {} : { model: values.model }) });
        break;
      case 'send':
        if (rest.length < 1 || rest.length > 2) throw new CtlError('사용법: jangseung send <세션> "<글>" | --stdin | --from-file <경로> [--json]', EXIT.usage);
        {
          const source = sendSourceOf({ stdin: values.stdin, fromFile: values['from-file'], arg: rest[1] });
          // 글은 스튜디오에 붙기 전에 읽는다(상한·종류 오류가 연결 오류로 가려지지 않고, 틀린 입력으로는 연결도 하지 않는다)
          const raw = source === 'arg' ? rest[1]! : source === 'stdin' ? await readStdinText(deps.stdin ?? process.stdin) : await readFileText(values['from-file']!);
          sendText = { text: finishSendText(raw, source), fromArg: source === 'arg' };
        }
        run = (ctx) => send(ctx, rest[0]!, sendText!.text, { echoScreen: sendText!.fromArg });
        break;
      case 'keys':
        if (rest.length < 2) throw new CtlError('사용법: jangseung keys <세션> <키...> [--json]', EXIT.usage);
        run = (ctx) => keys(ctx, rest[0]!, rest.slice(1));
        break;
      case 'wait': {
        need(1, 'jangseung wait <세션> [--for idle|input|permission|done|gate|any] [--timeout <초>] [--changed] [--json]');
        const target = values.for ?? 'any';
        if (!WAIT_TARGETS.includes(target as WaitTarget)) throw new CtlError(`--for는 ${WAIT_TARGETS.join(', ')} 중 하나여야 합니다 (지금 값: ${target})`, EXIT.usage);
        const timeout = positiveInt(values.timeout, '--timeout', 0);
        if (timeout instanceof CtlError) throw timeout;
        run = (ctx) => wait(ctx, rest[0]!, target as WaitTarget, timeout ?? 1800, values.changed);
        break;
      }
      case 'read': {
        need(1, 'jangseung read <세션> [--lines <N>] [--raw] [--json]');
        const lines = positiveInt(values.lines, '--lines', 1);
        if (lines instanceof CtlError) throw lines;
        run = (ctx) => read(ctx, rest[0]!, { ...(lines === undefined ? {} : { lines }), raw: values.raw });
        break;
      }
      case 'status':
        need(1, 'jangseung status <세션> [--json]');
        run = (ctx) => status(ctx, rest[0]!);
        break;
      case 'stop':
        need(0, 'jangseung stop --session <세션> [--json]');
        if (!values.session) throw new CtlError('--session에 세션 id를 주세요(스튜디오를 끄려면 옵션 없이 jangseung stop)', EXIT.usage);
        run = (ctx) => stopSession(ctx, values.session!);
        break;
      case 'events':
        need(0, 'jangseung events [--session <세션>] [--json]');
        run = (ctx) => events(ctx, { ...(values.session === undefined ? {} : { session: values.session }) });
        break;
      default:
        return usageError();
    }

    const client = await (deps.connect ?? connectStudio)(deps.env, { ...(port === undefined ? {} : { port }), ...(values.url === undefined ? {} : { url: values.url }), ...(values.user === undefined ? {} : { user: values.user }), ...(values.token === undefined ? {} : { token: values.token }) });
    return await run({ client, json: values.json, out: deps.out, err: deps.err, timing: { ...DEFAULT_TIMING, ...deps.timing }, ...(deps.signal ? { signal: deps.signal } : {}) });
  } catch (error) {
    const { code, message } = exitFor(error);
    if (values.json) deps.out(JSON.stringify({ ok: false, code, error: message }));
    else deps.err(message);
    return code;
  }
}
