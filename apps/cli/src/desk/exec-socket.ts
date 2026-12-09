/**
 * `jangseung exec`가 desk의 셸 칸에 닿는 길: desk 프로세스가 여는 유닛 도메인 소켓.
 *
 * 셸 칸은 desk가 직접 띄운 로컬 PTY라서 스튜디오 서버는 그 칸을 모른다(그래서 서버 라우트로는 닿지 않는다).
 * 칸의 종류를 판정하는 것도 이 소켓을 받는 desk다: 요청의 칸 id를 desk가 가진 셸 칸 표(#shells)에서 찾는 것이 판정이고,
 * 문자열 모양(`shell:` 접두사)으로 보지 않는다. 표에 없는 id(에이전트 세션 칸 포함)는 거절한다.
 *
 * 막는 쪽/여는 쪽: 소켓을 여는 것이 "여는 쪽"이라 접근을 좁게 둔다 — 폴더 0700·소켓 0600(같은 OS 사용자만),
 * 클라이언트는 폴더와 소켓의 소유자·권한을 확인한 뒤에만 붙는다. 요청은 한 줄 JSON(상한 64KiB)이고 읽는 도중에 상한을 본다.
 * 프로토콜은 한 연결에 요청 하나, 응답 하나.
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { dataPathCandidates, pickCachePath } from '@jangseung/spec/data-dirs';
import type { ExecOutcome, ExecRequest, ShellPhase } from './shell-exec';

export const EXEC_PROTOCOL = 1;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const SOCK_NAME = /^exec-(\d+)\.sock$/;

/** desk가 소켓을 여는 폴더. exec 명령이 같은 곳을 본다 */
export function deskExecDir(env: Record<string, string | undefined>): string {
  // 이름 바꾸기 7단계: 새 자리·옛 자리 중 하나(샌드박스는 둘 다 막는다: `DESK_EXEC_DENY_RELATIVE_DIRS`)
  return pickCachePath(env.HOME ?? homedir(), 'desk-exec');
}

/**
 * `jangseung exec`가 desk를 찾아 훑는 폴더들: 새 자리와 옛 자리 둘 다. desk는 `deskExecDir`로 한 곳을 골라 열지만,
 * 그 뒤에 새 자리에 빈 폴더가 생기면(리눅스 샌드박스가 두 자리를 가리려고 만든다) 고르는 답이 바뀌어 옛 자리의 desk를 놓친다.
 * 소켓마다 소유자·권한을 따로 확인하므로(`findDeskSockets`) 두 곳을 훑어도 붙는 범위는 같은 OS 사용자의 desk뿐이다
 */
export function deskExecDirs(env: Record<string, string | undefined>): string[] {
  const { next, legacy } = dataPathCandidates(path.join(env.HOME ?? homedir(), '.cache'), 'desk-exec');
  return [next, legacy];
}

export interface ShellInfo {
  id: string;
  dir: string;
  /** 사람이 Ctrl-b k로 스크립트에 열어 둔 칸인가 */
  open: boolean;
  state: 'ready' | 'busy' | 'no-integration' | 'ended';
}

/** 서버가 부르는 desk 쪽. 판정은 모두 이 안에서 한다 */
export interface ExecHost {
  list(): ShellInfo[];
  /** 칸 id로 셸 칸을 찾아 명령을 넣는다. 셸 칸이 아니면(표에 없음·끝남) refused */
  exec(pane: string, request: ExecRequest): Promise<ExecOutcome | { status: 'not-shell'; message: string }>;
}

export type ExecResponse = { ok: true; shells: ShellInfo[] } | { ok: true; result: ExecOutcome | { status: 'not-shell'; message: string } } | { ok: false; error: string };

export type ParsedRequest = { op: 'list' } | { op: 'exec'; pane: string; request: ExecRequest };

/** 들어온 한 줄을 검사한다. 모양이 틀리면 거절 글 */
export function parseRequest(line: string): ParsedRequest | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { error: '요청이 JSON이 아닙니다' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: '요청이 객체가 아닙니다' };
  const body = value as Record<string, unknown>;
  if (body.v !== EXEC_PROTOCOL) return { error: `지원하지 않는 프로토콜 판입니다(이 desk는 ${EXEC_PROTOCOL})` };
  if (body.op === 'list') return { op: 'list' };
  if (body.op !== 'exec') return { error: '알 수 없는 요청입니다' };
  const { pane, argv, timeoutMs, maxBytes } = body;
  if (typeof pane !== 'string' || pane.length === 0 || pane.length > 64) return { error: '칸 id가 올바르지 않습니다' };
  if (!Array.isArray(argv) || !argv.every((word) => typeof word === 'string')) return { error: 'argv는 글의 배열이어야 합니다' };
  if (typeof timeoutMs !== 'number' || typeof maxBytes !== 'number') return { error: '시간·출력 상한이 숫자가 아닙니다' };
  return { op: 'exec', pane, request: { argv: argv as string[], timeoutMs, maxBytes } };
}

/** 소켓 폴더를 만들거나 확인한다: 내 소유의 진짜 폴더(링크 아님)이고 다른 사람이 못 건드린다. 아니면 undefined */
export function ensureExecDir(dir: string): string | undefined {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined;
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return undefined;
    if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    return dir;
  } catch {
    return undefined;
  }
}

function lineOf(socket: net.Socket, limit: number, onLine: (line: string) => void, onTooLong: () => void): void {
  const chunks: Buffer[] = [];
  let size = 0;
  socket.on('data', (chunk: Buffer) => {
    // 상한은 모으기 전에 본다
    size += chunk.length;
    if (size > limit) {
      chunks.length = 0;
      onTooLong();
      return;
    }
    chunks.push(chunk);
    const joined = Buffer.concat(chunks);
    const newline = joined.indexOf(0x0a);
    if (newline >= 0) {
      chunks.length = 0;
      size = 0;
      onLine(joined.subarray(0, newline).toString('utf8'));
    }
  });
}

export class ExecServer {
  readonly #host: ExecHost;
  #server: net.Server | undefined;
  #file: string | undefined;

  constructor(host: ExecHost) {
    this.#host = host;
  }

  get file(): string | undefined {
    return this.#file;
  }

  /** dir에 exec-<pid>.sock을 연다. 열지 못하면(폴더가 안전하지 않음 등) false: desk는 exec 없이 그대로 돈다 */
  async listen(dir: string, pid: number = process.pid): Promise<boolean> {
    if (!ensureExecDir(dir)) return false;
    const file = path.join(dir, `exec-${pid}.sock`);
    // 같은 pid의 옛 소켓이 남아 있으면(죽은 desk) 치우고, 살아 있는 것이면 건드리지 않는다
    try {
      if (lstatSync(file).isSocket()) {
        const alive = await new Promise<boolean>((resolve) => {
          const probe = net.connect(file);
          probe.once('connect', () => (probe.destroy(), resolve(true)));
          probe.once('error', () => resolve(false));
        });
        if (alive) return false;
        unlinkSync(file);
      } else {
        return false;
      }
    } catch {
      // 없다
    }
    const server = net.createServer((socket) => this.#serve(socket));
    const ok = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(file, () => resolve(true));
    });
    if (!ok) return false;
    try {
      chmodSync(file, 0o600);
    } catch {
      server.close();
      return false;
    }
    this.#server = server;
    this.#file = file;
    server.on('error', () => {});
    return true;
  }

  close(): void {
    this.#server?.close();
    this.#server = undefined;
    if (this.#file) {
      try {
        unlinkSync(this.#file);
      } catch {
        // 이미 없다
      }
      this.#file = undefined;
    }
  }

  #serve(socket: net.Socket): void {
    socket.on('error', () => {});
    const reply = (response: ExecResponse): void => {
      socket.end(`${JSON.stringify(response)}\n`);
    };
    lineOf(
      socket,
      MAX_REQUEST_BYTES,
      (line) => {
        const parsed = parseRequest(line);
        if ('error' in parsed) return reply({ ok: false, error: parsed.error });
        if (parsed.op === 'list') return reply({ ok: true, shells: this.#host.list() });
        this.#host.exec(parsed.pane, parsed.request).then(
          (result) => reply({ ok: true, result }),
          (error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
      },
      () => reply({ ok: false, error: '요청이 너무 큽니다' }),
    );
  }
}

// ─── 클라이언트 ───

export interface DeskSocket {
  pid: number;
  file: string;
}

/** 폴더 안의 desk 소켓 후보. 폴더와 파일의 소유자·종류·권한이 안전한 것만 든다 */
export function findDeskSockets(dir: string): DeskSocket[] {
  const found: DeskSocket[] = [];
  try {
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return [];
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return [];
    if ((info.mode & 0o022) !== 0) return [];
    for (const name of readdirSync(dir)) {
      const match = SOCK_NAME.exec(name);
      if (!match) continue;
      const file = path.join(dir, name);
      const entry = lstatSync(file);
      if (!entry.isSocket()) continue;
      if (typeof process.getuid === 'function' && entry.uid !== process.getuid()) continue;
      if ((entry.mode & 0o077) !== 0) continue;
      found.push({ pid: Number(match[1]), file });
    }
  } catch {
    return [];
  }
  return found.sort((a, b) => a.pid - b.pid);
}

/** 소켓에 요청 하나를 보내고 응답 하나를 받는다. 못 붙으면 throw */
export function callDesk(file: string, body: Record<string, unknown>, waitMs: number): Promise<ExecResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(file);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('desk가 시간 안에 답하지 않았습니다'));
    }, waitMs);
    timer.unref?.();
    const finish = (action: () => void): void => {
      clearTimeout(timer);
      action();
    };
    socket.once('error', (error) => finish(() => reject(error)));
    lineOf(
      socket,
      MAX_RESPONSE_BYTES,
      (line) => {
        socket.destroy();
        finish(() => {
          try {
            resolve(JSON.parse(line) as ExecResponse);
          } catch {
            reject(new Error('desk의 답을 읽지 못했습니다'));
          }
        });
      },
      () => {
        socket.destroy();
        finish(() => reject(new Error('desk의 답이 너무 큽니다')));
      },
    );
    socket.once('connect', () => socket.write(`${JSON.stringify({ v: EXEC_PROTOCOL, ...body })}\n`));
  });
}

export type { ShellPhase };
