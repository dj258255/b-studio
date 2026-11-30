import { fromBase64 } from './base64';
import type { PhoneClient } from './client';
import { PhoneClientError } from './errors';
import { keyBytes } from './keys';
import { markOf, pasteText, PASTE_END, PASTE_START, phaseOf, reacted, typeBlock, type Phase, type PhaseItem } from './phase';

/** /api/agents의 항목(desk의 DeskItem 가운데 앱이 쓰는 것) */
export interface AgentItem extends PhaseItem {
  kind: 'session' | 'lane' | 'fleet';
  attention?: string;
}

/** 세션 터미널 통로의 메시지(session-terminal.ts의 TerminalMessage와 같은 꼴) */
export type TerminalEvent =
  | { kind: 'data'; data: Uint8Array }
  | { kind: 'status'; state: 'closed' | 'opening' | 'open'; message?: string; size?: { cols: number; rows: number } }
  | { kind: 'exit'; code: number | null }
  | { kind: 'cli'; alive: boolean }
  | { kind: 'warning'; message: string };

export interface TerminalHandlers {
  onEvent(event: TerminalEvent): void;
  /** 흐름을 처음부터 다시 받는다(지난 화면은 버려야 한다) */
  onReset?(): void;
  /** 더 받을 수 없다: 터미널 흐름이 끝남, 권한 없음, 짝 풀림 등 */
  onEnd?(reason: string): void;
}

export interface LiveChangeFile {
  file: string;
  change: 'added' | 'modified' | 'deleted';
  patch?: string;
  binary?: true;
  unsupported?: true;
  truncated?: true;
  added: number;
  removed: number;
}

export interface LiveChanges {
  files: LiveChangeFile[];
  truncated: boolean;
  head?: string;
  branch?: string;
}

export interface PhoneTiming {
  /** 글 붙여넣기 뒤 Enter 전 간격 */
  enterGapMs: number;
  /** 보낸 뒤 반응을 기다리는 상한(Enter 한 번당)과 확인 간격 */
  confirmMs: number;
  confirmPollMs: number;
  keyGapMs: number;
  /** 흐름이 끊겼을 때 다시 붙기 전 기다림과 연달아 실패해도 시도하는 횟수 */
  retryMs: number;
  maxFailures: number;
  /** stream.read의 긴 기다림 */
  readWaitMs: number;
}

export const DEFAULT_TIMING: PhoneTiming = { enterGapMs: 200, confirmMs: 4_000, confirmPollMs: 300, keyGapMs: 60, retryMs: 1_000, maxFailures: 5, readWaitMs: 20_000 };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_TEXT = 100_000;

const BLOCK_MESSAGE = {
  ended: '세션이 끝났습니다(멈춘 세션에는 보낼 수 없습니다)',
  'no-cli': '이 세션의 터미널에 CLI가 떠 있지 않습니다. 셸에 들어가 명령으로 실행될 수 있어 보내지 않습니다',
  permission: '권한 확인 창이 떠 있습니다. 글 대신 아래 키(1·2·3, Enter, Esc)로 답하세요',
  input: 'CLI가 질문이나 입력 요구로 기다립니다. 글 대신 키로 답하거나 화면을 보세요',
} as const;

/** 휴대폰 앱이 쓰는 얇은 상위 API. 판정 규칙은 CLI(studio wait·send·keys)와 같은 공유 모듈을 쓴다 */
export class PhoneSessions {
  constructor(
    readonly client: PhoneClient,
    readonly timing: PhoneTiming = DEFAULT_TIMING,
  ) {}

  /** 세션 목록(계획 승인 대기 `plan:`은 뺀다) */
  async list(): Promise<AgentItem[]> {
    const reply = await this.client.http('GET', '/api/agents');
    ensureOk(reply.status);
    const items = (reply.json as { items?: AgentItem[] } | undefined)?.items;
    if (!Array.isArray(items)) throw new PhoneClientError('protocol', '목록 응답이 올바르지 않습니다');
    return items.filter((item) => item.kind === 'session' && !item.id.startsWith('plan:'));
  }

  async find(id: string): Promise<AgentItem> {
    const item = (await this.list()).find((entry) => entry.id === id);
    if (!item) throw new PhoneClientError('server', `세션 ${id}을(를) 찾을 수 없습니다`, 404);
    return item;
  }

  /** 세션 상태 라우트(GET /api/sessions/<id>/status)의 본문 */
  async status(id: string): Promise<unknown> {
    const reply = await this.client.http('GET', `/api/sessions/${encodeURIComponent(id)}/status`);
    ensureOk(reply.status);
    return reply.json;
  }

  /** 지금 변경(마지막 체크포인트 뒤). 시크릿 값은 서버가 가린다 */
  async changes(id: string): Promise<LiveChanges> {
    const reply = await this.client.http('GET', `/api/sessions/${encodeURIComponent(id)}/changes`);
    ensureOk(reply.status);
    const body = reply.json as LiveChanges | undefined;
    if (!body || !Array.isArray(body.files)) throw new PhoneClientError('protocol', '변경 응답이 올바르지 않습니다');
    return body;
  }

  phase(item: PhaseItem): Phase {
    return phaseOf(item);
  }

  /** 목록 변화를 받는다. signal로 끊으면 끝난다. 흐름이 끊기면 다시 붙는다(연달아 실패하면 던진다) */
  async watch(onItems: (items: AgentItem[]) => void, signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let stream: string | undefined;
      try {
        const opened = await this.client.streamOpen('/api/agents/stream');
        if (!('stream' in opened)) throw new PhoneClientError('server', `목록 통로를 열지 못했습니다 (${opened.error})`, opened.status);
        stream = opened.stream;
        let after = 0;
        let items: AgentItem[] | undefined;
        while (!signal.aborted) {
          const read = await this.client.streamRead(stream, after, this.timing.readWaitMs);
          if (!read.ok) break;
          failures = 0;
          for (const event of read.events) {
            const message = safeJson(event.data) as { type?: string; items?: AgentItem[]; removed?: string[]; order?: string[] } | undefined;
            if (!message) continue;
            if (message.type === 'full' && Array.isArray(message.items)) items = message.items;
            else if (message.type === 'delta' && items) {
              const byId = new Map(items.map((entry) => [entry.id, entry]));
              for (const entry of message.items ?? []) byId.set(entry.id, entry);
              for (const id of message.removed ?? []) byId.delete(id);
              items = (message.order ?? []).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
            } else continue;
            onItems(items);
          }
          after = read.next;
          if (read.gap || read.closed) break;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof PhoneClientError && (error.code === 'unpaired' || error.code === 'not_paired' || error.code === 'server_mismatch')) throw error;
        failures += 1;
        if (failures > this.timing.maxFailures) throw error;
      } finally {
        if (stream) await this.client.streamClose(stream).catch(() => undefined);
      }
      if (!signal.aborted) await sleep(this.timing.retryMs);
    }
  }

  /**
   * 터미널을 구독한다: 처음에 최근 출력과 지금 상태가 한꺼번에 오고 그 뒤로 조각이 온다. signal로 끊으면 끝난다.
   * 상한을 넘어 앞부분이 버려졌거나(gap) 세션이 다시 열려 흐름이 사라졌으면(no_stream) 처음부터 다시 받고 onReset을 부른다
   */
  async subscribeTerminal(id: string, handlers: TerminalHandlers, signal: AbortSignal): Promise<void> {
    const path = `/api/sessions/${encodeURIComponent(id)}/terminal`;
    let failures = 0;
    let first = true;
    while (!signal.aborted) {
      let stream: string | undefined;
      try {
        const opened = await this.client.streamOpen(path);
        if (!('stream' in opened)) {
          handlers.onEnd?.(opened.status === 403 ? '이 터미널을 볼 권한이 없습니다' : opened.status === 404 ? '세션을 찾을 수 없습니다' : `터미널을 열지 못했습니다 (${opened.error})`);
          return;
        }
        stream = opened.stream;
        if (!first) handlers.onReset?.();
        first = false;
        let after = 0;
        while (!signal.aborted) {
          const read = await this.client.streamRead(stream, after, this.timing.readWaitMs);
          if (!read.ok) break; // no_stream 따위: 처음부터 다시
          failures = 0;
          for (const event of read.events) {
            const message = terminalEventOf(event.data);
            if (message) handlers.onEvent(message);
          }
          after = read.next;
          if (read.closed) {
            handlers.onEnd?.('터미널 연결이 끝났습니다');
            return;
          }
          if (read.gap) break;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof PhoneClientError && (error.code === 'unpaired' || error.code === 'not_paired' || error.code === 'server_mismatch' || error.code === 'disabled')) {
          handlers.onEnd?.(error.message);
          throw error;
        }
        failures += 1;
        if (failures > this.timing.maxFailures) throw error;
      } finally {
        if (stream) await this.client.streamClose(stream).catch(() => undefined);
      }
      if (!signal.aborted) await sleep(this.timing.retryMs);
    }
  }

  /** 터미널 크기를 맞춘다(휴대폰 화면 폭에 맞춰 열 때) */
  async open(id: string, cols: number, rows: number): Promise<void> {
    ensureOk((await this.client.http('POST', terminalPath(id), { action: 'open', cols, rows })).status);
  }

  async input(id: string, data: string): Promise<void> {
    ensureOk((await this.client.http('POST', terminalPath(id), { action: 'input', data })).status);
  }

  /**
   * 글을 보내고 Enter로 제출한다(CLI 보내기와 같은 순서: 붙여넣기 표지로 감싼 글, 간격, Enter). 권한·질문 창에서는 글을 거절한다.
   * Enter가 먹었는지는 상태의 흔적으로 확인하고, 없으면 Enter를 한 번만 더 보낸다. 끝내 확인하지 못하면 confirmed: false
   */
  async sendText(id: string, rawText: string): Promise<{ confirmed: boolean; retried: boolean; reason?: string }> {
    const text = pasteText(rawText);
    if (!text.trim()) throw new PhoneClientError('blocked', '보낼 글이 비어 있습니다');
    if (text.length > MAX_TEXT) throw new PhoneClientError('blocked', '글이 너무 깁니다');
    const item = await this.find(id);
    const block = typeBlock(item, 'text');
    if (block) throw new PhoneClientError('blocked', BLOCK_MESSAGE[block]);
    const before = markOf(item);
    await this.input(id, `${PASTE_START}${text}${PASTE_END}`);
    await sleep(this.timing.enterGapMs);
    await this.input(id, '\r');
    let retried = false;
    let confirmed = await this.#confirm(id, before);
    if (!confirmed) {
      // 기다리는 사이 세션이 바뀌었을 수 있다. 권한·질문 창이나 끝남이면 Enter가 그 창의 선택이 되므로 다시 보내지 않는다
      const now = (await this.list()).find((entry) => entry.id === id);
      const block = now ? typeBlock(now, 'text') : 'ended';
      if (block) return { confirmed: false, retried: false, reason: BLOCK_MESSAGE[block] };
      retried = true;
      await this.input(id, '\r');
      confirmed = await this.#confirm(id, before);
    }
    return { confirmed, retried };
  }

  /** 키 이름(Enter Esc Up 1 y …)을 보낸다. 모르는 이름은 거절한다. 권한 창의 답은 이 길로만 간다 */
  async sendKeys(id: string, names: readonly string[]): Promise<void> {
    const bytes: string[] = [];
    for (const name of names) {
      const value = keyBytes(name);
      if (value === undefined) throw new PhoneClientError('blocked', `모르는 키 이름: ${name}`);
      bytes.push(value);
    }
    if (bytes.length === 0) throw new PhoneClientError('blocked', '보낼 키가 없습니다');
    const block = typeBlock(await this.find(id), 'keys');
    if (block) throw new PhoneClientError('blocked', BLOCK_MESSAGE[block]);
    for (let at = 0; at < bytes.length; at++) {
      if (at > 0) await sleep(this.timing.keyGapMs);
      await this.input(id, bytes[at]!);
    }
  }

  async #confirm(id: string, before: ReturnType<typeof markOf>): Promise<boolean> {
    const started = Date.now();
    for (;;) {
      const now = (await this.list()).find((entry) => entry.id === id);
      if (now && reacted(before, now)) return true;
      if (Date.now() - started >= this.timing.confirmMs) return false;
      await sleep(this.timing.confirmPollMs);
    }
  }
}

function terminalPath(id: string): string {
  return `/api/sessions/${encodeURIComponent(id)}/terminal`;
}

function ensureOk(status: number): void {
  if (status >= 200 && status < 300) return;
  if (status === 403) throw new PhoneClientError('server', '권한이 없습니다(이 세션을 만든 사람만 할 수 있습니다)', 403);
  if (status === 404) throw new PhoneClientError('server', '세션을 찾을 수 없습니다', 404);
  throw new PhoneClientError('server', `데스크톱이 거절했습니다 (${status})`, status);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function terminalEventOf(data: string): TerminalEvent | undefined {
  const message = safeJson(data) as { kind?: string; data?: string; [key: string]: unknown } | undefined;
  if (!message) return undefined;
  if (message.kind === 'data') {
    const bytes = fromBase64(message.data);
    return bytes ? { kind: 'data', data: bytes } : undefined;
  }
  if (message.kind === 'status' || message.kind === 'exit' || message.kind === 'cli' || message.kind === 'warning') return message as unknown as TerminalEvent;
  return undefined;
}
