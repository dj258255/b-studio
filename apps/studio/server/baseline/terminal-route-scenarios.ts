import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createWorld, readLocalToken, summarizeDocker, type BaselineSnapshot, type Target, type World, type WorldOptions } from './harness';
import { normalizer } from './normalize';
import { assertWorldIsolated, SuccessDriver } from './create-success-scenarios';

/**
 * 세션 터미널 라우트(`GET /api/sessions/:id/terminal`, `GET /api/terminals/stream`, `POST /api/sessions/:id/terminal`)가 **터미널을 열지 않는 요청**에 내는 답의 기준 사진(ADR-278, #1601, T5).
 * 같은 요청을 Node 서버(앞단 + Node)와 Rust 엔진(`--engine rust`, Node 없음)에 보내 상태 코드·글(zod의 400 글자 포함)·판정 순서·구독의 첫 조각을 고정한다.
 *
 * 열기(`action:'open'`)의 성공 길은 이 컴퓨터 방식(`JANGSEUNG_TERMINAL=host`) + claude-code에서만 사진에 있다(`terminal-route-open-*`, `opens:true`, H8e): Rust 엔진이 이 조합에서 열기를 켜므로(H8c) 두 대상이 같은 가짜 claude(`fake-claude-terminal.mjs`)를 PTY에 띄운다.
 * 사진에 없는 것: PTY 출력 조각(`kind:'data'`, 셸의 글이라 타이밍·바이트 경계에 달림), Node만 만드는 `draft-key` 파일(쓰다 만 글 도장 열쇠). 컨테이너 방식·서버 방식의 열기 성공 길과 claude-code 밖의 백엔드(Command Code 등)는 사진에 없다.
 * 크기가 틀린 열기(400)는 열기까지 가지 않으므로 사진에 있다. 터미널이 한 번도 열리지 않으므로 입력은 409, 크기·닫기는 조용히 200이다(Node의 `resizeSessionTerminal`·`closeSessionTerminal`).
 *
 * 세션은 `POST /api/sessions`로 만들되 그 응답은 사진에 넣지 않는다(만들기 사진이 따로 있다). 터미널 요청이 세션 폴더를 바꾸지 않았는지(`disk.changed`)와 docker를 부르지 않았는지(`docker`)는 사진에 든다.
 * 세션 id는 별명(`<s>`)으로 바꿔 남긴다.
 */
export interface TerminalRouteScenario {
  name: string;
  covers: string;
  options?: WorldOptions;
  /** 터미널을 실제로 여는 시나리오: 열면 관문·세션 폴더에 파일이 생기므로 `disk.changed`가 비지 않는 것이 맞고, 그 목록도 사진에 남는다 */
  opens?: boolean;
  run: (driver: TerminalDriver) => Promise<void>;
}

const PROXY_SECRET = 'terminal-route-proxy-secret-0123456789abcdef';
/** 서버 방식(프록시 인증)에서 세션 터미널을 쓸 수 있게 하는 환경: 운영자 스위치 + 컨테이너 방식 + 실험 기능 */
const SERVER_TERMINAL_ENV = { JANGSEUNG_AUTH: 'proxy', JANGSEUNG_AUTH_PROXY_SECRET: PROXY_SECRET, JANGSEUNG_AUTH_ADMINS: 'root', JANGSEUNG_SERVER_TERMINAL: '1', JANGSEUNG_TERMINAL: 'container', JANGSEUNG_EXPERIMENTAL: '1' };
const as = (user: string) => ({ 'x-b-studio-proxy-secret': PROXY_SECRET, 'x-forwarded-user': user });

interface CallInit {
  headers?: Record<string, string>;
  body?: string;
  /** 응답을 사진에 남기지 않는다(준비 단계) */
  quiet?: boolean;
  /** 로컬 토큰 쿠키를 싣지 않는다(프록시 인증 서버는 쿠키 없이 로그인 헤더로 온다) */
  localToken?: boolean;
}

interface Raw {
  status: number;
  contentType: string | null;
  headers: http.IncomingHttpHeaders;
  text: string;
}

export class TerminalDriver extends SuccessDriver {
  /** `mark` 때의 세계 지문과 그때까지의 docker 호출 수. 이 뒤에 보낸 요청만 사진의 "바뀐 것" 몫이다 */
  marked: { tree: Record<string, string>; dockerCalls: number } | undefined;

  /** 경로의 `{별명}`을 세션 id로 바꾼다. 사진에는 `<별명>`으로 남긴다 */
  #real(template: string): string {
    return template.replace(/\{(\w+)\}/g, (_, alias: string) => this.sessions.get(alias) ?? `{${alias}}`);
  }

  #shown(template: string): string {
    return template.replace(/\{(\w+)\}/g, (_, alias: string) => `<${alias}>`);
  }

  /** 응답 글자의 세션 id와 임시 폴더 경로를 자리표시자로 바꾼다 */
  #scrubText(text: string): string {
    let out = text.replaceAll(this.world.root, '<root>');
    for (const [alias, id] of [...this.sessions].sort((a, b) => b[1].length - a[1].length)) out = out.replaceAll(id, `<${alias}>`);
    return out;
  }

  async #send(method: string, pathname: string, init: CallInit, reading?: (raw: Raw, req: http.ClientRequest) => void): Promise<Raw> {
    const token: Record<string, string> = init.localToken === false ? {} : { cookie: `b_studio_local=${await readLocalToken(this.world)}` };
    const url = new URL(this.#real(pathname), this.origin);
    const headers: Record<string, string> = { host: 'localhost:3000', ...(init.body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(init.body)) }), ...token, ...init.headers };
    return new Promise<Raw>((resolve, reject) => {
      const request = http.request({ host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method, headers }, (response) => {
        const chunks: Buffer[] = [];
        const raw = (): Raw => ({ status: response.statusCode ?? 0, contentType: response.headers['content-type'] ?? null, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') });
        // 읽기를 끝내려고 우리가 끊은 응답은 오류가 아니다
        response.on('error', () => {});
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          reading?.(raw(), request);
        });
        response.on('end', () => resolve(raw()));
        response.on('close', () => resolve(raw()));
      });
      request.on('error', (error) => {
        // 읽기를 끝내려고 우리가 끊은 요청은 오류가 아니다
        if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') return;
        reject(error);
      });
      request.end(init.body);
    });
  }

  /** 한 번 보내고 응답을 사진에 남긴다. `sent`는 보낸 본문 글자 그대로다 */
  async call(step: string, method: string, pathname: string, init: CallInit = {}): Promise<void> {
    const raw = await this.#send(method, pathname, init);
    let body: unknown = this.#scrubText(raw.text);
    try {
      body = raw.text === '' ? null : (JSON.parse(this.#scrubText(raw.text)) as unknown);
    } catch {
      // JSON이 아닌 본문은 글 그대로 남긴다
    }
    if (init.quiet) return;
    this.exchanges.push({ step, method, path: this.#shown(pathname), ...(init.body === undefined ? {} : { sent: init.body }), status: raw.status, contentType: raw.contentType, body } as (typeof this.exchanges)[number]);
  }

  /**
   * 여기까지가 준비다. Node는 만들기 저장을 기다리지 않고 응답하므로 잠깐 기다린 뒤 세계의 지문과 docker 호출 수를 잡는다.
   * 이 뒤의 터미널 요청이 파일을 바꾸거나 docker를 불렀다면 사진에 남는다
   */
  async mark(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    this.marked = { tree: await worldTree(this.world.root), dockerCalls: (await this.world.dockerCalls()).length };
  }

  /** 터미널 `POST`. 본문은 원문 글자 그대로 보낸다(객체면 JSON으로) */
  async post(step: string, alias: string, body: unknown, init: Omit<CallInit, 'body'> = {}): Promise<void> {
    // 만든 세션의 별명이면 id로 바꾸고, 아니면(없는 세션 등) 그 글자가 곧 id다
    const segment = this.sessions.has(alias) ? `{${alias}}` : alias;
    await this.call(step, 'POST', `/api/sessions/${segment}/terminal`, { ...init, body: typeof body === 'string' ? body : JSON.stringify(body) });
  }

  /**
   * 구독 응답을 열어 첫 조각들을 모은다(`frames`개가 모이면 끊는다). 연결을 못 여는 응답(403·404·409)은 일반 응답으로 남긴다.
   * 조각의 `data` 줄만 모으고, 사진에 남기는 헤더는 두 엔진이 같은 값을 내는 것만이다(`Connection`은 앞단이 빼서 Node 쪽에서는 보이지 않는다)
   */
  async firstFrames(step: string, pathname: string, frames: number, init: CallInit = {}): Promise<void> {
    const parsed: unknown[] = [];
    let ended = false;
    const raw = await this.#send('GET', pathname, init, (partial, request) => {
      if (ended || partial.status !== 200) return;
      const lines = partial.text.split('\n\n').filter((frame) => frame.startsWith('data: '));
      if (lines.length >= frames) {
        ended = true;
        // 기대한 조각이 모이면 곧바로 끊지 않고 잠깐 더 받는다: 더 오면(예: id를 네 개보다 많이 받음) 사진에 남아 견줄 수 있다
        setTimeout(() => request.destroy(), 400);
      }
    });
    if (raw.status !== 200) {
      let body: unknown = this.#scrubText(raw.text);
      try {
        body = JSON.parse(this.#scrubText(raw.text)) as unknown;
      } catch {
        // 글 그대로
      }
      this.exchanges.push({ step, method: 'GET', path: this.#shown(pathname), status: raw.status, contentType: raw.contentType, body });
      return;
    }
    for (const frame of raw.text.split('\n\n')) {
      if (frame.startsWith('data: ')) parsed.push(JSON.parse(this.#scrubText(frame.slice(6))) as unknown);
    }
    const header = (name: string) => (typeof raw.headers[name] === 'string' ? (raw.headers[name] as string) : null);
    this.streams.push({ step, path: this.#shown(pathname), status: raw.status, headers: { 'content-type': header('content-type'), 'cache-control': header('cache-control'), 'x-accel-buffering': header('x-accel-buffering') }, frames: parsed });
  }

  /**
   * 구독을 열어 두고 조각을 모은다. 닫을 때(`close`) 모은 조각을 사진에 남긴다.
   * 사진에서 뺀 것: 출력 조각(`kind:'data'`)은 가짜 claude와 셸이 쓴 글이라 타이밍·바이트 경계에 달려 있어 남기지 않는다(상태·CLI 조각만 순서대로 남긴다).
   */
  async watch(step: string, pathname: string): Promise<TerminalWatch> {
    const frames: unknown[] = [];
    const waiters: Array<() => void> = [];
    let status = 0;
    const headers: http.IncomingHttpHeaders = {};
    let buffer = '';
    const token = `b_studio_local=${await readLocalToken(this.world)}`;
    const url = new URL(this.#real(pathname), this.origin);
    let request!: http.ClientRequest;
    const ready = new Promise<void>((resolve, reject) => {
      request = http.request({ host: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method: 'GET', headers: { host: 'localhost:3000', cookie: token } }, (response) => {
        status = response.statusCode ?? 0;
        Object.assign(headers, response.headers);
        response.on('error', () => {});
        response.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const parts = buffer.split('\n\n');
          buffer = parts.pop() ?? '';
          for (const part of parts) {
            if (!part.startsWith('data: ')) continue;
            const frame = JSON.parse(this.#scrubText(part.slice(6))) as { kind?: string; message?: { kind?: string } };
            if ((frame.message ?? frame).kind === 'data') continue;
            frames.push(frame);
          }
          for (const waiter of waiters.splice(0)) waiter();
        });
        resolve();
      });
      request.on('error', (error) => {
        if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') return;
        reject(error);
      });
      request.end();
    });
    await ready;
    const watch: TerminalWatch = {
      frames,
      waitFor: async (label, test, timeoutMs = 20_000) => {
        const deadline = Date.now() + timeoutMs;
        while (!test(frames)) {
          if (Date.now() > deadline) throw new Error(`구독 조각을 기다리다 시간이 지났습니다(${label}): ${JSON.stringify(frames)}`);
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
            setTimeout(resolve, 200);
          });
        }
      },
      close: async () => {
        // 끊기 전에 잠깐 더 받는다: 더 오는 조각이 있으면 사진에 남아 견줄 수 있다
        await new Promise((resolve) => setTimeout(resolve, 400));
        request.destroy();
        const header = (name: string) => (typeof headers[name] === 'string' ? (headers[name] as string) : null);
        this.streams.push({ step, path: this.#shown(pathname), status, headers: { 'content-type': header('content-type'), 'cache-control': header('cache-control'), 'x-accel-buffering': header('x-accel-buffering') }, frames });
      },
    };
    return watch;
  }

  /** 만든 세션 하나(응답은 사진에 넣지 않는다) */
  async make(alias: string, headers: Record<string, string> = {}, localToken = true): Promise<string> {
    const raw = await this.#send('POST', '/api/sessions', { headers, localToken, body: JSON.stringify({ projectId: this.world.projectId }) });
    if (raw.status !== 201) throw new Error(`세션을 만들지 못했습니다: ${raw.status} ${raw.text}`);
    const id = (JSON.parse(raw.text) as { id: string }).id;
    this.sessions.set(alias, id);
    return id;
  }
}

export interface TerminalWatch {
  frames: unknown[];
  waitFor: (label: string, test: (frames: unknown[]) => boolean, timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

const OPEN = { action: 'open', cols: 80, rows: 24 };

/** 구독 조각이 `state` 상태 조각인가(한 세션 통로는 조각 그대로, 묶음 통로는 `message` 안) */
const stateOf = (frame: unknown): string | undefined => {
  const entry = frame as { kind?: string; state?: string; message?: { kind?: string; state?: string } };
  const body = entry.message ?? entry;
  return body.kind === 'status' ? body.state : undefined;
};
const countStates = (frames: unknown[], state: string) => frames.filter((frame) => stateOf(frame) === state).length;
/** 지금까지 받은 `state` 상태 조각이 `count`개 이상이다. 구독을 열면 그 순간의 상태가 첫 조각으로 오므로 닫힌 터미널은 `closed`가 먼저 하나 있다 */
const hasState = (state: string, count = 1) => (frames: unknown[]) => countStates(frames, state) >= count;

const TERMINAL_REQUEST = 'zod가 거절하는 본문';

/** `POST` 본문 표: 같은 본문을 두 엔진에 보내 zod의 첫 문제 글이 같은지 본다 */
const BODIES: Array<[string, string]> = [
  ['본문 없음', ''],
  ['깨진 JSON', '{'],
  ['null', 'null'],
  ['숫자', '5'],
  ['글자', '"x"'],
  ['참', 'true'],
  ['배열', '[]'],
  ['빈 객체', '{}'],
  ['action이 숫자', '{"action":1}'],
  ['action 대소문자', '{"action":"Open","cols":80,"rows":24}'],
  ['action이 null', '{"action":null}'],
  ['모르는 action', '{"action":"kill"}'],
  ['열기: 크기 없음', '{"action":"open"}'],
  ['열기: rows 없음', '{"action":"open","cols":80}'],
  ['열기: cols 없음', '{"action":"open","rows":24}'],
  ['열기: cols 0', '{"action":"open","cols":0,"rows":24}'],
  ['열기: cols -0', '{"action":"open","cols":-0,"rows":24}'],
  ['열기: cols 1001', '{"action":"open","cols":1001,"rows":24}'],
  ['열기: rows -1', '{"action":"open","cols":80,"rows":-1}'],
  ['열기: 둘 다 0', '{"action":"open","cols":0,"rows":0}'],
  ['열기: 소수', '{"action":"open","cols":80.5,"rows":24}'],
  ['열기: 0.5', '{"action":"open","cols":0.5,"rows":24}'],
  ['열기: -1.5', '{"action":"open","cols":-1.5,"rows":24}'],
  ['열기: 아주 작은 소수', '{"action":"open","cols":5e-324,"rows":24}'],
  ['열기: 글자 크기', '{"action":"open","cols":"80","rows":24}'],
  ['열기: null 크기', '{"action":"open","cols":null,"rows":24}'],
  ['열기: 참 크기', '{"action":"open","cols":true,"rows":24}'],
  ['열기: 배열 크기', '{"action":"open","cols":[],"rows":24}'],
  ['열기: 객체 크기', '{"action":"open","cols":{},"rows":24}'],
  ['열기: 무한대', '{"action":"open","cols":1e400,"rows":24}'],
  ['열기: 음의 무한대', '{"action":"open","cols":-1e400,"rows":24}'],
  ['열기: 안전한 정수 밖(큰 수)', '{"action":"open","cols":1e21,"rows":24}'],
  ['열기: 안전한 정수 밖(작은 수)', '{"action":"open","cols":-1e21,"rows":24}'],
  ['열기: 안전한 정수 경계 위', '{"action":"open","cols":9007199254740992,"rows":24}'],
  ['열기: 안전한 정수 경계', '{"action":"open","cols":9007199254740991,"rows":24}'],
  ['열기: 음의 안전한 정수 경계', '{"action":"open","cols":-9007199254740991,"rows":24}'],
  ['크기 바꾸기: rows가 글자', '{"action":"resize","cols":80,"rows":"x"}'],
  ['크기 바꾸기: 크기 없음', '{"action":"resize"}'],
  ['입력: data 없음', '{"action":"input"}'],
  ['입력: 빈 글자', '{"action":"input","data":""}'],
  ['입력: 숫자', '{"action":"input","data":5}'],
  ['입력: null', '{"action":"input","data":null}'],
  ['입력: 배열', '{"action":"input","data":["a"]}'],
  ['같은 키가 둘이면 뒤가 이긴다', '{"action":"open","cols":80,"rows":24,"action":"kill"}'],
  ['BOM이 붙은 깨진 본문', '﻿{'],
];

export const terminalRouteScenarios: TerminalRouteScenario[] = [
  {
    name: 'terminal-route-body',
    covers: `터미널 POST의 본문 검사: ${TERMINAL_REQUEST}마다 첫 문제의 글(400), 터미널이 없을 때 입력 409·크기와 닫기 200, 입력 상한(글자 수 400·UTF-8 바이트 413). 터미널 요청이 디스크와 docker를 바꾸지 않는다`,
    run: async (driver) => {
      await driver.make('s');
      await driver.mark();
      for (const [step, body] of BODIES) await driver.post(step, 's', body);
      await driver.post('BOM이 붙은 올바른 본문(닫기)', 's', '﻿{"action":"close"}');
      // 터미널이 한 번도 열리지 않았다: 입력은 409, 크기·닫기는 조용히 200
      await driver.post('터미널 없이 입력', 's', { action: 'input', data: 'ls\n' });
      await driver.post('터미널 없이 크기 바꾸기', 's', { action: 'resize', cols: 120, rows: 40 });
      await driver.post('터미널 없이 크기 바꾸기(상한)', 's', { action: 'resize', cols: 1000, rows: 1000 });
      await driver.post('터미널 없이 닫기', 's', { action: 'close' });
      await driver.post('닫기에 딸린 필드는 무시한다', 's', { action: 'close', cols: 'x', extra: [1] });
      await driver.post('짝 없는 서로게이트 입력(터미널 없음)', 's', '{"action":"input","data":"\\ud800"}');
      // 입력 상한: 글자(코드 포인트) 수 262144까지는 zod를 지나고(이모지는 한 글자), UTF-8 바이트는 256KiB를 넘으면 413
      await driver.post('입력: 글자 262145자(zod 400)', 's', { action: 'input', data: 'a'.repeat(262_145) });
      await driver.post('입력: 262144자(상한 안, 터미널이 없어 409)', 's', { action: 'input', data: 'a'.repeat(262_144) });
      await driver.post('입력: 한글 100000자(UTF-8 300000바이트, 413)', 's', { action: 'input', data: '가'.repeat(100_000) });
      await driver.post('입력: 한글 87381자(UTF-8 262143바이트, 상한 안)', 's', { action: 'input', data: '가'.repeat(87_381) });
      await driver.post('입력: 한글 87382자(UTF-8 262146바이트, 413)', 's', { action: 'input', data: '가'.repeat(87_382) });
      await driver.post('입력: 이모지 131072개(글자 131072, UTF-8 524288바이트, 413)', 's', { action: 'input', data: '😀'.repeat(131_072) });
      await driver.post('입력: 이모지 131073개(글자 수로 세므로 zod는 지나고 UTF-8 524292바이트라 413)', 's', { action: 'input', data: '😀'.repeat(131_073) });
      await driver.post('입력: 이모지 262145개(글자 262145, zod 400)', 's', { action: 'input', data: '😀'.repeat(262_145) });
    },
  },
  {
    name: 'terminal-route-session',
    covers: '세션을 터미널로 쓸 수 있는지의 판정 순서: 없는 세션은 404(본문이 틀려도), 멈춘 세션은 409, 구독도 같은 거절(한 세션 통로는 응답 오류, 묶음 통로는 그 id의 닫힘 조각)',
    run: async (driver) => {
      await driver.call('없는 세션: 구독', 'GET', '/api/sessions/no-such/terminal');
      await driver.post('없는 세션: 올바른 본문', 'no-such', { action: 'close' });
      await driver.firstFrames('없는 세션: 묶음 통로', '/api/terminals/stream?ids=no-such', 1);
      await driver.post('없는 세션: 본문이 틀려도 404가 앞이다', 'no-such', '{');
      await driver.make('s');
      await driver.call('멈추기', 'DELETE', '/api/sessions/{s}', { quiet: true });
      await await driver.mark();
      await driver.call('멈춘 세션: 구독', 'GET', '/api/sessions/{s}/terminal');
      await driver.post('멈춘 세션: 닫기도 거절한다', 's', { action: 'close' });
      await driver.post('멈춘 세션: 본문이 틀려도 409가 앞이다', 's', '{');
      await driver.post('멈춘 세션: 입력', 's', { action: 'input', data: 'x' });
      await driver.firstFrames('멈춘 세션: 묶음 통로는 그 id만 닫힘', '/api/terminals/stream?ids={s},no-such', 2);
    },
  },
  {
    name: 'terminal-route-closed',
    covers: '터미널을 쓸 수 없는 서버(JANGSEUNG_TERMINAL 글자가 틀림): 세션이 없어도 403과 까닭(없는 세션 404보다 앞), 묶음 통로는 id마다 닫힘 조각으로 같은 까닭',
    options: { env: { JANGSEUNG_TERMINAL: 'kontainer', JANGSEUNG_EXPERIMENTAL: '1' } },
    run: async (driver) => {
      await driver.mark();
      await driver.call('구독', 'GET', '/api/sessions/no-such/terminal');
      await driver.post('닫기', 'no-such', { action: 'close' });
      await driver.post('본문이 틀려도 403이 앞이다', 'no-such', '{');
      await driver.firstFrames('묶음 통로: id마다 닫힘 조각', '/api/terminals/stream?ids=a,b', 2);
    },
  },
  {
    name: 'terminal-route-access',
    covers: '터미널 접근 검사: 앞단이 받아 주는 다른 이름(JANGSEUNG_ALLOWED_HOSTS)으로 온 요청은 이 컴퓨터의 주소가 아니라서 403(세션·본문을 보기 전), 로컬 토큰이 없으면 403',
    options: { env: { JANGSEUNG_ALLOWED_HOSTS: 'remote.test' } },
    run: async (driver) => {
      await driver.make('s');
      await driver.mark();
      const remote = { headers: { host: 'remote.test' } };
      await driver.post('다른 이름: 닫기', 's', { action: 'close' }, remote);
      await driver.post('다른 이름: 본문이 틀려도 403이 앞이다', 's', '{', remote);
      await driver.post('다른 이름: 없는 세션도 403이 앞이다', 'no-such', { action: 'close' }, remote);
      await driver.call('다른 이름: 구독', 'GET', '/api/sessions/{s}/terminal', remote);
      await driver.call('다른 이름: 묶음 통로', 'GET', '/api/terminals/stream?ids={s}', remote);
      await driver.post('토큰 없음: 앞단이 거절한다', 's', { action: 'close' }, { localToken: false });
      await driver.call('이 컴퓨터 주소는 지난다', 'POST', '/api/sessions/{s}/terminal', { body: '{"action":"close"}' });
    },
  },
  {
    name: 'terminal-route-owner',
    covers: '서버 방식(프록시 인증 + 서버 방식 터미널): 남은 세션을 바꿀 권한이 없어 403(본문을 보기 전), 관리자는 닫기만 되고 열기·입력·크기는 만든 사람만(본문 검사 뒤), 구독도 같다',
    options: { env: SERVER_TERMINAL_ENV },
    run: async (driver) => {
      await driver.make('s', as('dev'), false);
      await driver.mark();
      const user = (name: string) => ({ headers: as(name), localToken: false });
      const input = { action: 'input', data: 'ls\n' };
      for (const who of ['eve', 'root', 'dev']) {
        await driver.post(`${who}: 입력`, 's', input, user(who));
        await driver.post(`${who}: 크기`, 's', { action: 'resize', cols: 90, rows: 30 }, user(who));
        await driver.post(`${who}: 닫기`, 's', { action: 'close' }, user(who));
        await driver.post(`${who}: 본문이 틀리면 400이 만든 사람 검사보다 앞이다`, 's', '{', user(who));
      }
      await driver.call('eve: 구독', 'GET', '/api/sessions/{s}/terminal', user('eve'));
      await driver.firstFrames('eve: 묶음 통로는 그 id만 닫힘', '/api/terminals/stream?ids={s}', 1, user('eve'));
      await driver.firstFrames('root: 묶음 통로는 관리자도 본다', '/api/terminals/stream?ids={s}', 2, user('root'));
      await driver.firstFrames('dev: 한 세션 통로', '/api/sessions/{s}/terminal', 2, user('dev'));
    },
  },
  {
    name: 'terminal-route-open-lifecycle',
    covers: '이 컴퓨터 방식 열기 성공 길: 열기 200과 구독의 상태 조각(opening, open), 이미 열린 터미널 다시 열기는 200이고 새 조각이 없다, 입력·크기 200, 닫기 200과 closed 조각, 닫은 뒤 입력은 409. 열면 관문 폴더가 생기고 docker는 부르지 않는다',
    opens: true,
    options: { terminal: true },
    run: async (driver) => {
      await driver.make('s');
      await driver.mark();
      const one = await driver.watch('열기 전 한 세션 통로', '/api/sessions/{s}/terminal');
      const many = await driver.watch('열기 전 묶음 통로', '/api/terminals/stream?ids={s}');
      await driver.post('열기', 's', OPEN);
      await one.waitFor('open', hasState('open'));
      await many.waitFor('open', hasState('open'));
      await driver.post('이미 열린 터미널 다시 열기', 's', OPEN);
      await driver.post('입력', 's', { action: 'input', data: 'x\n' });
      await driver.post('크기 바꾸기', 's', { action: 'resize', cols: 100, rows: 30 });
      await driver.post('닫기', 's', { action: 'close' });
      await one.waitFor('closed', hasState('closed', 2));
      await many.waitFor('closed', hasState('closed', 2));
      await driver.post('닫은 뒤 입력', 's', { action: 'input', data: 'x\n' });
      await driver.post('닫은 뒤 닫기', 's', { action: 'close' });
      await one.close();
      await many.close();
    },
  },
  {
    name: 'terminal-route-open-reopen',
    covers: '이 컴퓨터 방식: 닫은 뒤 다시 열면 같은 세션에서 opening, open 조각이 다시 오고 입력이 다시 된다. 열린 동안 늦게 붙은 구독은 현재 상태(open)를 첫 조각으로 받는다',
    opens: true,
    options: { terminal: true },
    run: async (driver) => {
      await driver.make('s');
      await driver.mark();
      const first = await driver.watch('첫 구독', '/api/sessions/{s}/terminal');
      await driver.post('열기', 's', OPEN);
      await first.waitFor('open', hasState('open'));
      await driver.post('닫기', 's', { action: 'close' });
      await first.waitFor('closed', hasState('closed', 2));
      await driver.post('닫은 뒤 다시 열기', 's', { action: 'open', cols: 100, rows: 30 });
      await first.waitFor('다시 open', hasState('open', 2));
      const late = await driver.watch('열린 동안 늦게 붙은 구독', '/api/sessions/{s}/terminal');
      const lateMany = await driver.watch('열린 동안 늦게 붙은 묶음 통로', '/api/terminals/stream?ids={s}');
      await late.waitFor('open', hasState('open'));
      await lateMany.waitFor('open', hasState('open'));
      await driver.post('다시 입력', 's', { action: 'input', data: 'y\n' });
      await driver.post('다시 닫기', 's', { action: 'close' });
      await first.waitFor('다시 closed', hasState('closed', 3));
      await late.waitFor('closed', hasState('closed'));
      await lateMany.waitFor('closed', hasState('closed'));
      for (const sub of [first, late, lateMany]) await sub.close();
    },
  },
  {
    name: 'terminal-route-stream',
    covers: '구독의 첫 조각: 열린 적 없는 세션은 상태 closed와 CLI false(재생 없음), 모르는 id는 그 id만 closed와 까닭, id는 네 개까지·빈 값과 중복은 거르고 쉼표·공백·인코딩을 JS와 같게 나눈다, 한 세션 통로는 id 없이',
    run: async (driver) => {
      await driver.make('s');
      await driver.mark();
      await driver.firstFrames('한 세션 통로', '/api/sessions/{s}/terminal', 2);
      await driver.firstFrames('묶음 통로: 세션과 모르는 id', '/api/terminals/stream?ids={s},no-such-session', 3);
      await driver.firstFrames('묶음 통로: id 순서가 조각 순서다', '/api/terminals/stream?ids=zz,{s}', 3);
      await driver.firstFrames('묶음 통로: 네 개까지, 빈 값·중복·앞뒤 공백', '/api/terminals/stream?ids=a,,b,%20a%20,c,d,e', 4);
      await driver.firstFrames('묶음 통로: +는 공백이다', '/api/terminals/stream?ids=a+b,c', 2);
      await driver.firstFrames('묶음 통로: 첫 ids만 쓴다', '/api/terminals/stream?ids=first&ids=second', 1);
      await driver.firstFrames('묶음 통로: 퍼센트로 쓴 쉼표는 나뉘지 않는다', '/api/terminals/stream?ids=a%2Cb', 1);
      await driver.firstFrames('묶음 통로: 이상한 글자의 id도 그 글자 그대로 찾는다', '/api/terminals/stream?ids=a%2Fb,..,%E3%80%80x%E3%80%80', 3);
    },
  },
];

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** 임시 세계의 파일 지문(터미널 요청이 세션 폴더·프로젝트 폴더·홈을 바꾸지 않았는지 본다). 앞단의 소켓·가짜 docker의 기록·로컬 토큰·`.git`·tsx의 캐시는 뺀다 */
async function worldTree(root: string, dir = root, out: Record<string, string> = {}): Promise<Record<string, string>> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    const relative = path.relative(root, full);
    if (['bin', 'run', 'local-token'].includes(relative) || entry.name === '.git' || entry.name.startsWith('tsx-')) continue;
    if (entry.isDirectory()) await worldTree(root, full, out);
    else if (entry.isFile()) out[relative] = hash(await readFile(full, 'utf8').catch(() => ''));
    else out[relative] = 'special';
  }
  return out;
}

/** 시나리오 하나를 돌려 기준 사진을 만든다. `startTarget`만 바꾸면 같은 시나리오를 Node 서버와 Rust 엔진에 돌릴 수 있다 */
export async function runTerminalRouteScenario(scenario: TerminalRouteScenario, startTarget: (world: World) => Promise<Target>): Promise<BaselineSnapshot> {
  const world = await createWorld(scenario.options ?? {});
  let target: Target | undefined;
  try {
    assertWorldIsolated(world);
    target = await startTarget(world);
    const driver = new TerminalDriver(target.origin, world);
    await scenario.run(driver);
    if (!driver.marked) throw new Error(`시나리오 ${scenario.name}이 mark()를 부르지 않았습니다`);
    // 서버를 끄기 전에 터미널 요청이 바꾼 파일과 부른 docker를 읽는다(끝날 때 쓰는 것과 띄우는 정리 명령은 이 사진의 몫이 아니다)
    const after = await worldTree(world.root);
    const calls = await world.dockerCalls();
    await target.stop();
    target = undefined;
    const changed = Object.keys({ ...driver.marked.tree, ...after })
      .filter((file) => driver.marked!.tree[file] !== after[file])
      .sort();
    const n = normalizer(world, '\u0000none', Object.fromEntries([...driver.sessions].map(([alias, id]) => [id, `<${alias}>`])));
    return {
      http: driver.exchanges,
      events: { streams: driver.streams },
      // 관문 폴더 이름의 샌드박스 id(`studio-demo-xxxxxx`)는 실행마다 달라 `<sandbox>`로 바꾼다
      // 뺀 것: `draft-key`. Node는 터미널을 열 때 쓰다 만 글의 저장 파일에 찍는 도장의 열쇠(ADR-237)를 로컬 토큰 옆에 만들고, Rust 엔진은 쓰다 만 글 저장을 아직 옮기지 않아 만들지 않는다.
      // 열기 응답·구독 조각·관문 폴더와는 무관한 Node의 부수 효과라 사진에서 뺀다(차이는 이슈 #1819 보고에 적었다)
      disk: { changed: changed.map((file) => n.text(file)).filter((file) => file !== 'draft-key').sort() },
      docker: summarizeDocker(calls.slice(driver.marked.dockerCalls), n),
    };
  } finally {
    await target?.stop();
    await world.cleanup();
  }
}
