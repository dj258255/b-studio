/**
 * `jangseung send`가 보낼 글을 명령 인자 말고 표준 입력·파일에서 받는 길.
 * 인자로 준 글은 ps 출력과 셸 기록에 남고 여러 줄은 따옴표로 다루기 어렵다. 이 길은 글을 명령줄에 올리지 않는다.
 * 읽는 양의 상한은 읽기 전에(파일은 크기, 표준 입력은 읽는 도중) 본다
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { pasteText } from '@jangseung/phone-client/shared';
import { EXIT } from './phase';
import { CtlError } from './connect';

/**
 * 서버가 터미널 입력 한 번에 받는 상한(apps/studio/lib/server/session-terminal.ts의 MAX_TERMINAL_INPUT, 바이트)에서
 * 붙여넣기 표지 둘(각 6바이트)을 뺀 값이다. send는 글을 표지로 감싼 한 입력으로 보내므로 이보다 긴 글은 서버가 413으로 거절한다
 */
export const SEND_MAX_BYTES = 256 * 1024 - 12;

export type SendSource = 'arg' | 'stdin' | 'file';

export interface StdinLike extends AsyncIterable<Buffer | string> {
  isTTY?: boolean;
}

export interface SendInputOptions {
  stdin: boolean;
  fromFile: string | undefined;
  /** 인자로 받은 글(없으면 undefined) */
  arg: string | undefined;
}

/** 글을 받는 길은 인자·--stdin·--from-file 중 정확히 하나여야 한다. 아니면 사용법 오류 */
export function sendSourceOf(options: SendInputOptions): SendSource {
  const given = [options.arg !== undefined, options.stdin, options.fromFile !== undefined].filter(Boolean).length;
  if (given > 1) throw new CtlError('보낼 글은 인자, --stdin, --from-file 가운데 하나로만 줍니다', EXIT.usage);
  if (given === 0) throw new CtlError('보낼 글이 없습니다. 인자로 주거나 --stdin·--from-file을 쓰세요', EXIT.usage);
  return options.stdin ? 'stdin' : options.fromFile !== undefined ? 'file' : 'arg';
}

/** 셸의 echo·파일이 붙이는 끝 줄바꿈 하나(\n 또는 \r\n)만 뗀다. 그대로 두면 글 뒤에 빈 줄이 붙어 CLI가 입력을 둘로 받을 수 있다 */
export function trimOneTrailingNewline(text: string): string {
  if (text.endsWith('\r\n')) return text.slice(0, -2);
  if (text.endsWith('\n')) return text.slice(0, -1);
  return text;
}

function decode(bytes: Buffer, what: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CtlError(`${what}이(가) UTF-8 글이 아닙니다`, EXIT.usage);
  }
}

function tooLong(what: string): CtlError {
  return new CtlError(`${what}이(가) 너무 깁니다(상한 ${SEND_MAX_BYTES}바이트)`, EXIT.usage);
}

/** 표준 입력을 끝까지 읽는다. 터미널이면 기다리지 않고 거절한다(스크립트가 영원히 멈추지 않게) */
export async function readStdinText(stdin: StdinLike): Promise<string> {
  if (stdin.isTTY) throw new CtlError('표준 입력이 터미널입니다. --stdin은 파이프나 리다이렉트로 글을 줄 때 씁니다(예: echo 글 | jangseung send <세션> --stdin)', EXIT.usage);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    size += buffer.length;
    if (size > SEND_MAX_BYTES + 2) throw tooLong('표준 입력'); // 끝 줄바꿈(최대 2바이트)은 뗄 수 있어 그만큼 여유를 둔다
    chunks.push(buffer);
  }
  return decode(Buffer.concat(chunks), '표준 입력');
}

/**
 * 파일을 읽는다. 연 뒤 그 핸들로 종류와 크기를 본다(경로를 두 번 따라가지 않으므로 그 사이에 바뀌지 않는다).
 * 정규 파일이 아니면(FIFO·장치·폴더) 읽지 않는다. FIFO는 열기만 해도 막히므로 막히지 않는 모드로 연다
 */
export async function readFileText(path: string): Promise<string> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new CtlError(`--from-file을 열지 못했습니다: ${code ?? '알 수 없는 오류'}`, EXIT.usage);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new CtlError('--from-file은 정규 파일만 받습니다', EXIT.usage);
    if (info.size > SEND_MAX_BYTES + 2) throw tooLong('파일');
    const buffer = Buffer.alloc(SEND_MAX_BYTES + 3);
    let filled = 0;
    // 크기를 본 뒤 파일이 자랄 수 있으므로 읽는 양도 상한 + 1바이트에서 멈춘다
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, null);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > SEND_MAX_BYTES + 2) throw tooLong('파일');
    return decode(buffer.subarray(0, filled), '파일');
  } finally {
    await handle.close();
  }
}

/** 받은 글을 보낼 글로 다듬는다: 끝 줄바꿈 하나를 떼고 바이트 상한을 본다. 빈 글도 여기서 거절한다 */
export function finishSendText(raw: string, source: SendSource): string {
  const text = source === 'arg' ? raw : trimOneTrailingNewline(raw);
  if (Buffer.byteLength(text, 'utf8') > SEND_MAX_BYTES) throw tooLong('보낼 글');
  // 비어 있으면 스튜디오에 붙기 전에 거절한다(send도 같은 검사를 한다)
  if (!pasteText(text).trim()) throw new CtlError('보낼 글이 비어 있습니다', EXIT.usage);
  return text;
}
