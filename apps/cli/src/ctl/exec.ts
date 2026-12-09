/**
 * `jangseung exec`: desk의 셸 칸(`Ctrl-b c`)에 명령을 넣고 출력과 종료 코드를 받는다.
 * 셸 칸은 desk 프로세스가 직접 띄운 로컬 셸이라 스튜디오 서버를 거치지 않는다. 이 명령은 desk가 여는 유닛 도메인 소켓에 붙고(desk/exec-socket.ts),
 * 칸의 종류·프롬프트 여부·셸 통합 여부는 모두 desk가 판정한다. 여기서는 그 답을 종료 코드로 옮길 뿐이다 — 서버 쪽 판정도 우회도 없다.
 */
import { callDesk, findDeskSockets, type DeskSocket, type ShellInfo } from '../desk/exec-socket';
import { LIMITS } from '../desk/shell-exec';
import { CtlError } from './connect';
import { EXIT } from './phase';

export interface ExecOptions {
  /** desk가 소켓을 여는 폴더. 여럿이면 차례로 훑는다(새 자리·옛 자리) */
  dir: string | readonly string[];
  argv: string[];
  pane?: string;
  desk?: number;
  timeoutSec: number;
  maxBytes: number;
  json: boolean;
  out: (line: string) => void;
  err: (line: string) => void;
}

export const EXEC_DEFAULTS = { timeoutSec: 300, maxBytes: 1024 * 1024 } as const;

interface Found {
  desk: DeskSocket;
  shells: ShellInfo[];
}

async function survey(dir: string | readonly string[], only: number | undefined): Promise<{ found: Found[]; dead: number }> {
  const found: Found[] = [];
  let dead = 0;
  const seen = new Set<number>();
  for (const desk of (typeof dir === 'string' ? [dir] : dir).flatMap(findDeskSockets)) {
    if (only !== undefined && desk.pid !== only) continue;
    // 같은 desk(pid)가 두 자리에 소켓을 남겼으면 먼저 본 쪽(새 자리)만 쓴다
    if (seen.has(desk.pid)) continue;
    seen.add(desk.pid);
    try {
      const reply = await callDesk(desk.file, { op: 'list' }, 3_000);
      if (reply.ok && 'shells' in reply) found.push({ desk, shells: reply.shells });
      else dead += 1;
    } catch {
      dead += 1;
    }
  }
  return { found, dead };
}

/** 어느 desk의 어느 칸에 넣을지 고른다. 못 고르면 사용자가 더 말해야 하는 오류 */
function choose(found: Found[], pane: string | undefined): { desk: DeskSocket; pane: string } {
  if (pane !== undefined) {
    const owners = found.filter((entry) => entry.shells.some((shell) => shell.id === pane));
    if (owners.length === 1) return { desk: owners[0]!.desk, pane };
    if (owners.length > 1) throw new CtlError(`칸 ${pane}이(가) desk ${owners.map((entry) => entry.desk.pid).join(', ')}에 모두 있습니다. --desk <pid>로 고르세요`, EXIT.notFound);
    // 어느 desk에도 그 셸 칸이 없다. desk가 하나뿐이면 그 desk가 판정하게 보낸다(에이전트 칸 id를 주면 거기서 거절한다)
    if (found.length === 1) return { desk: found[0]!.desk, pane };
    throw new CtlError(`칸 ${pane}을(를) 가진 desk가 없습니다${found.length > 1 ? '. --desk <pid>로 desk를 고르세요' : ''}`, EXIT.notFound);
  }
  const all = found.flatMap((entry) => entry.shells.map((shell) => ({ desk: entry.desk, shell })));
  if (all.length === 0) throw new CtlError('열린 셸 칸이 없습니다. desk에서 Ctrl-b c로 셸 칸을 여세요', EXIT.notFound);
  if (all.length > 1) throw new CtlError(`셸 칸이 ${all.length}개입니다. --pane <칸 id>(와 --desk <pid>)로 고르세요: ${all.map((entry) => `${entry.shell.id}(desk ${entry.desk.pid}, ${entry.shell.state})`).join(', ')}`, EXIT.notFound);
  return { desk: all[0]!.desk, pane: all[0]!.shell.id };
}

/** 한 번에 명령 하나를 셸 칸에 넣는다. 종료 코드는 docs/getting-started.md의 표와 같다 */
export async function execCommand(options: ExecOptions): Promise<number> {
  const { found, dead } = await survey(options.dir, options.desk);
  if (found.length === 0) {
    throw new CtlError(dead > 0 ? 'desk에 붙지 못했습니다(소켓이 남았지만 답이 없습니다)' : 'desk가 떠 있지 않습니다. 먼저 `jangseung`(desk)을 띄우고 Ctrl-b c로 셸 칸을 여세요', EXIT.unreachable);
  }
  const target = choose(found, options.pane);
  const timeoutMs = Math.round(options.timeoutSec * 1000);
  let reply;
  try {
    reply = await callDesk(target.desk.file, { op: 'exec', pane: target.pane, argv: options.argv, timeoutMs, maxBytes: options.maxBytes }, timeoutMs + 15_000);
  } catch (error) {
    throw new CtlError(`desk에 붙지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, EXIT.unreachable);
  }
  if (!reply.ok) throw new CtlError(reply.error, EXIT.failed);
  if (!('result' in reply)) throw new CtlError('desk의 답이 올바르지 않습니다', EXIT.failed);
  const result = reply.result;
  const base = { pane: target.pane, desk: target.desk.pid };

  if (result.status === 'not-shell') throw new CtlError(result.message, EXIT.notShell);
  if (result.status === 'refused') {
    const code = result.reason === 'closed' ? EXIT.paneClosed : result.reason === 'no-integration' ? EXIT.noIntegration : result.reason === 'invalid' || result.reason === 'too-long' ? EXIT.usage : EXIT.shellBusy;
    throw new CtlError(result.message, code);
  }
  const bytes = { truncated: result.truncated, outputBytes: result.outputBytes };
  const note = result.truncated ? `출력이 상한(${options.maxBytes}바이트)을 넘어 앞부분만 있습니다(전체 ${result.outputBytes}바이트)` : undefined;
  if (result.status === 'timeout') {
    const message = `${options.timeoutSec}초 안에 끝나지 않았습니다. 명령은 셸 칸에서 계속 돕니다(끄지 않았습니다). 지금까지의 출력만 아래에 있습니다`;
    emit(options, { ok: false, code: EXIT.timeout, error: message, status: 'timeout', ...base, output: result.output, ...bytes }, result.output, message, note);
    return EXIT.timeout;
  }
  if (result.status === 'lost') {
    emit(options, { ok: false, code: EXIT.execLost, error: result.message, status: 'lost', ...base, output: result.output, ...bytes }, result.output, result.message, note);
    return EXIT.execLost;
  }
  // 끝났다. 종료 코드는 명령의 것
  const code = result.exitCode === 0 ? EXIT.ok : EXIT.commandFailed;
  emit(options, { ok: true, status: 'done', ...base, exitCode: result.exitCode, output: result.output, ...bytes }, result.output, result.exitCode === 0 ? undefined : `명령이 종료 코드 ${result.exitCode}로 끝났습니다`, note);
  return code;
}

function emit(options: ExecOptions, json: Record<string, unknown>, output: string, message: string | undefined, note: string | undefined): void {
  if (options.json) {
    options.out(JSON.stringify(json));
    return;
  }
  if (output) options.out(output.endsWith('\n') ? output.slice(0, -1) : output);
  if (message) options.err(message);
  if (note) options.err(note);
}

export { LIMITS };
