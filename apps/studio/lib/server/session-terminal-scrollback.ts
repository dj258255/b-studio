import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import { cleanDraftText } from './session-terminal-draft';
import { redactTerminalScreen } from './terminal-activity';

/**
 * 터미널 화면의 꼬리를 디스크에 남긴다(이슈 #1669, ADR-303). 서버를 다시 띄우면 메모리의 재생 버퍼가 사라져
 * 다시 붙은 화면이 빈 채로 시작하기 때문이다(CLI는 --resume으로 이어지지만 지난 화면은 없다).
 *
 * 원문 바이트가 아니라 **헤드리스 터미널이 해석한 화면의 글**(색·커서 이동 없는 줄들)을 남긴다. 그래서
 * (1) 가림이 커서 이동으로 쪼개진 글이 아니라 읽을 수 있는 글에 걸리고, (2) 화면 제어 문자가 반쯤 잘려 재생되는 일이 없고,
 * (3) 재생이 터미널의 모드(마우스·대체 화면)를 바꾸지 않는다. 대신 색과 전체 화면 UI의 모양은 남지 않는다.
 *
 * 쓰는 순서는 늘 **글 정리 → 가림 → 자르기**다. 자른 뒤에 가리면 잘린 조각이 가림 대상과 일치하지 않아 남는다.
 */

/** 파일의 상한. 읽기 전에 크기로 본다 */
export const SCROLLBACK_MAX_BYTES = 256 * 1024;
/** 바뀐 화면을 쓰는 간격 */
export const SCROLLBACK_SAVE_EVERY_MS = 30_000;
/** 지난 화면과 이번 화면 사이에 두는 줄 */
export const SCROLLBACK_MARK = '── 위는 저장된 이전 화면입니다 ──';
/** 화면 해석기가 들고 있는 줄 수의 상한(메모리 상한이다. 파일의 상한은 바이트다) */
const SCROLLBACK_LINES = 3_000;

const require = createRequire(import.meta.url);
const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless');

/** 세션 상태 폴더 아래의 저장 파일. 폴더는 이 파일만 든다(0700) */
export function terminalScrollbackFile(stateDir: string): string {
  return path.join(stateDir, '.git', 'b-studio', 'terminal-scrollback', 'screen.txt');
}

/** 터미널을 열 때 건네는 저장 설정. 가림 함수는 파일과 함께 온다 — 없으면 쓰지 않는다 */
export interface TerminalScrollbackConfig {
  file: string;
  /** 세션이 아는 비밀 값을 가린다(던지면 그 글은 쓰지 않는다) */
  redact: (text: string) => string;
  /** 시험이 줄인다 */
  saveEveryMs?: number;
}

/**
 * 저장할 글을 만든다: 보이지 않는 문자·제어 문자를 뺀 뒤 → 가리고 → 줄 단위로 꼬리를 남긴다.
 * 가리지 못했으면 undefined다(쓰지 않는다). 한 줄이 상한보다 크면 그 줄은 남기지 않는다
 */
export function prepareScrollback(screenText: string, redact: (text: string) => string, maxBytes: number = SCROLLBACK_MAX_BYTES): string | undefined {
  // 가림 앞에서 먼저 정리한다: 글자 사이의 보이지 않는 문자가 비밀 값을 쪼개 가림을 비켜 가지 못하게 한다
  const cleaned = cleanDraftText(screenText.replace(/\r\n?/g, '\n'));
  const redacted = redactTerminalScreen(cleaned, redact);
  if (redacted === undefined) return undefined;
  const lines = redacted.split('\n');
  const kept: string[] = [];
  let bytes = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const size = Buffer.byteLength(lines[index]!, 'utf8') + 1;
    if (bytes + size > maxBytes) break;
    bytes += size;
    kept.push(lines[index]!);
  }
  return kept.reverse().join('\n');
}

/** 이 자리(파일의 폴더 둘)가 링크가 아닌 폴더인가. 에이전트가 자리를 링크로 바꿔 studio가 다른 곳을 읽고 쓰게 하지 못하게 한다 */
async function placeIsPlain(file: string): Promise<boolean> {
  const dir = path.dirname(file);
  for (const place of [path.dirname(dir), dir]) {
    const info = await lstat(place).catch(() => undefined);
    if (info && !info.isDirectory()) return false;
  }
  return true;
}

/**
 * 저장해 둔 글을 읽는다. 없거나, 링크거나, 일반 파일이 아니거나, 상한을 넘으면 undefined다(빈 재생으로 시작한다) — 어떤 경우에도 던지지 않는다.
 * 크기는 읽기 전에 본다(열기 전 lstat, 연 핸들의 fstat). 링크는 O_NOFOLLOW로 열지 못한다. 읽은 글은 한 번 더 정리한다 — 에이전트가 쓴 파일일 수 있다
 */
export async function readScrollbackFile(file: string): Promise<string | undefined> {
  try {
    if (!(await placeIsPlain(file))) return undefined;
    const before = await lstat(file).catch(() => undefined);
    if (!before || !before.isFile() || before.size > SCROLLBACK_MAX_BYTES) return undefined;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > SCROLLBACK_MAX_BYTES) return undefined;
      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
      const text = cleanDraftText(buffer.subarray(0, bytesRead).toString('utf8'));
      return text === '' ? undefined : text;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * 파일을 쓴다(0600, 폴더 0700, 예측할 수 없는 이름의 임시 파일을 `wx`로 만들고 rename). 자리가 링크면 쓰지 않고 던진다.
 * `.git`이 없으면(세션 폴더가 지워졌다) 만들지 않고 던진다 — 지운 세션 폴더를 되살리지 않는다. 경로로 chmod하지 않는다(링크를 따라가지 않게)
 */
export async function writeScrollbackFile(file: string, text: string): Promise<void> {
  const dir = path.dirname(file);
  const git = await lstat(path.dirname(path.dirname(dir))).catch(() => undefined);
  if (!git?.isDirectory()) throw new Error('세션 폴더의 .git이 없어 화면 꼬리를 쓰지 않습니다');
  for (const place of [path.dirname(dir), dir]) {
    await mkdir(place, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  if (!(await placeIsPlain(file))) throw new Error('화면 꼬리의 저장 자리가 폴더가 아니거나 링크입니다');
  const existing = await lstat(file).catch(() => undefined);
  if (existing && !existing.isFile()) throw new Error('화면 꼬리의 저장 파일이 일반 파일이 아닙니다');
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(text, 'utf8');
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * 세션을 지울 때 파일을 지운다. 일반 파일일 때만 unlink한다 — 링크면 링크도 그 너머의 파일도 건드리지 않고, 폴더면 지우지 않는다.
 * (세션 폴더를 통째로 지우는 것이 어차피 이 파일도 지운다. 이 함수는 그 지우기가 거절돼도 화면 글이 남지 않게 먼저 부른다.) 던지지 않는다
 */
export async function removeScrollbackFile(file: string): Promise<void> {
  try {
    if (!(await placeIsPlain(file))) return;
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile()) await unlink(file);
  } catch (error) {
    console.error('[b-studio] 화면 꼬리 파일을 지우지 못했습니다', error instanceof Error ? error.message : String(error));
  }
}

/**
 * 지난 화면을 읽어 (재생할 바이트, 화면 해석기에 먼저 먹일 글)을 돌려준다. 없으면 undefined다.
 * 끝에 구분 줄(SCROLLBACK_MARK)이 붙는다 — 다음에 저장할 때도 이 줄이 남아 이어진 기록임을 보인다
 */
export async function loadScrollbackReplay(file: string): Promise<{ replay: Buffer; seed: string } | undefined> {
  const text = await readScrollbackFile(file);
  if (text === undefined) return undefined;
  const trimmed = text.replace(/\n+$/, '');
  if (trimmed === '') return undefined;
  const seed = `${trimmed}\n${SCROLLBACK_MARK}`;
  return { replay: Buffer.from(`${seed.replace(/\n/g, '\r\n')}\r\n`, 'utf8'), seed };
}

/** 닫는 중인 지킴이의 마지막 저장. 세션 폴더를 지우기 전에 모두 끝나기를 기다린다 */
const inflightStops = new Set<Promise<void>>();

export async function settleScrollbackStops(): Promise<void> {
  while (inflightStops.size > 0) await Promise.allSettled([...inflightStops]);
}

export interface ScrollbackKeeperOptions extends TerminalScrollbackConfig {
  size: { cols: number; rows: number };
  /** 지난 화면(loadScrollbackReplay의 seed). 먼저 먹여 두어 이번 기록이 그 뒤에 이어지게 한다 */
  seed?: string;
}

/**
 * 한 터미널의 화면을 해석하며 바뀌었으면 일정 간격으로, 닫을 때 한 번 더 저장한다. 출력마다 쓰지 않는다.
 * 쓰기 실패와 가림 실패는 로그만 남기고 터미널을 막지 않는다
 */
export class ScrollbackKeeper {
  readonly #term: HeadlessTerminal;
  readonly #options: ScrollbackKeeperOptions;
  #dirty = false;
  #stopped = false;
  #timer: NodeJS.Timeout | undefined;
  #chain: Promise<void> = Promise.resolve();
  #written: string | undefined;

  constructor(options: ScrollbackKeeperOptions) {
    this.#options = options;
    this.#term = new Terminal({ cols: options.size.cols, rows: options.size.rows, scrollback: SCROLLBACK_LINES, allowProposedApi: true });
    if (options.seed) this.#term.write(`${options.seed.replace(/\n/g, '\r\n')}\r\n`);
    this.#timer = setInterval(() => {
      if (this.#dirty) void this.saveNow();
    }, options.saveEveryMs ?? SCROLLBACK_SAVE_EVERY_MS);
    this.#timer.unref();
  }

  feed(chunk: Buffer): void {
    if (this.#stopped) return;
    this.#dirty = true;
    this.#term.write(chunk);
  }

  resize(size: { cols: number; rows: number }): void {
    if (this.#stopped) return;
    this.#term.resize(size.cols, size.rows);
  }

  /** 쓴 것이 모두 해석될 때까지 기다린다(헤드리스 터미널의 쓰기는 비동기다) */
  #flush(): Promise<void> {
    return new Promise((resolve) => this.#term.write('', resolve));
  }

  /** 화면의 글: 일반 화면의 줄들(대체 화면이 떠 있으면 그 앞의 일반 화면). 이어진 줄은 하나로 잇는다 */
  #screenText(): string {
    const buffer = this.#term.buffer.active.type === 'normal' ? this.#term.buffer.active : this.#term.buffer.normal;
    const lines: string[] = [];
    for (let index = 0; index < buffer.length; index += 1) {
      const line = buffer.getLine(index);
      if (!line) continue;
      const continues = buffer.getLine(index + 1)?.isWrapped === true;
      const text = line.translateToString(!continues);
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop();
    return lines.join('\n');
  }

  /** 지금 화면을 가려 저장한다. 가리지 못했거나 바뀐 것이 없으면 쓰지 않는다. 던지지 않는다 */
  saveNow(): Promise<void> {
    this.#chain = this.#chain.then(async () => {
      this.#dirty = false;
      try {
        await this.#flush();
        const prepared = prepareScrollback(this.#screenText(), this.#options.redact);
        if (prepared === undefined) {
          console.error('[b-studio] 화면 꼬리를 가리지 못해 쓰지 않았습니다');
          return;
        }
        if (prepared === '' || prepared === this.#written) return;
        await writeScrollbackFile(this.#options.file, `${prepared}\n`);
        this.#written = prepared;
      } catch (error) {
        console.error('[b-studio] 화면 꼬리를 저장하지 못했습니다', error instanceof Error ? error.message : String(error));
      }
    });
    return this.#chain;
  }

  /** 멈추며 바뀐 것이 있으면 한 번 더 저장한다. 여러 번 불려도 안전하다. 끝나기를 settleScrollbackStops가 기다린다 */
  stop(): Promise<void> {
    if (this.#stopped) return this.#chain;
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    const last = this.#dirty ? this.saveNow() : this.#chain;
    const done: Promise<void> = last.finally(() => {
      inflightStops.delete(done);
      this.#term.dispose();
    });
    inflightStops.add(done);
    return done;
  }
}
