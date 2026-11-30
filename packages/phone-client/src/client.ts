import { fromBase64, toBase64 } from './base64';
import { keyPairFromSecret, newKeyPair, openBoxed, openResponse, PROTOCOL_VERSION, sealBoxed, sealRequest, sessionKey } from './crypto';
import { PhoneClientError } from './errors';
import { parsePairQr } from './qr';
import type { PhoneStore, StoredPairing } from './store';

type FetchLike = (url: string, init?: { method?: string; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface PhoneClientOptions {
  store: PhoneStore;
  /** 시험이나 앱이 바꿔 끼운다. 기본은 전역 fetch */
  fetch?: FetchLike;
  /** hello 답을 기다리는 시간(주소 하나당) */
  probeMs?: number;
  /** 요청 하나가 답을 기다리는 시간(긴 기다림은 그만큼 더한다) */
  requestMs?: number;
  /** 짝이 풀렸을 때(open이 403) 한 번 불린다. 저장한 키·토큰은 이미 지운 뒤다 */
  onUnpaired?: () => void;
}

interface Session {
  sid: string;
  key: Uint8Array;
  /** 이 세션에서 마지막으로 쓴 요청 번호. 하나의 카운터다 */
  seq: number;
  base: string;
}

export interface InnerHttp {
  status: number;
  json?: unknown;
  text?: string;
}

const MAX_ATTEMPTS = 4;

/** 암호 통로 클라이언트(docs/phone-protocol.md). 저장소는 주입한다. 비밀 키·토큰은 로그와 오류 메시지에 넣지 않는다 */
export class PhoneClient {
  readonly #store: PhoneStore;
  readonly #fetch: FetchLike;
  readonly #probeMs: number;
  readonly #requestMs: number;
  readonly #onUnpaired: (() => void) | undefined;
  #pairing: StoredPairing | undefined;
  #loaded = false;
  #session: Session | undefined;
  #opening: Promise<Session> | undefined;
  #preferred: string | undefined;
  /** 시험과 진단용 셈: 409(replay)로 다시 보낸 횟수, 세션을 다시 연 횟수 */
  readonly stats = { replays: 0, reopens: 0 };

  constructor(options: PhoneClientOptions) {
    this.#store = options.store;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#probeMs = options.probeMs ?? 3_000;
    this.#requestMs = options.requestMs ?? 15_000;
    this.#onUnpaired = options.onUnpaired;
  }

  /** 짝을 맺었는가(저장소에 짝이 있는가) */
  async isPaired(): Promise<boolean> {
    return (await this.#loadPairing()) !== undefined;
  }

  async computerName(): Promise<string | undefined> {
    return (await this.#loadPairing())?.computerName;
  }

  async addresses(): Promise<string[]> {
    return [...((await this.#loadPairing())?.addresses ?? [])];
  }

  /** 주소가 바뀌었을 때 사용자가 고친다(다시 짝 맺기 전에) */
  async setAddresses(addresses: string[]): Promise<void> {
    const pairing = await this.#loadPairing();
    if (!pairing) throw new PhoneClientError('not_paired', '짝을 맺지 않았습니다');
    this.#pairing = { ...pairing, addresses };
    await this.#store.save(this.#pairing);
    this.#preferred = undefined;
  }

  /** QR의 글로 짝을 맺는다. 형식이 다르면 네트워크에 닿기 전에 거절한다 */
  async pair(qrText: string, deviceName: string): Promise<{ computerName: string }> {
    const qr = parsePairQr(qrText);
    const hello = await this.#probe(qr.addresses);
    const keys = newKeyPair();
    const box = sealBoxed({ code: qr.code, name: deviceName }, qr.serverPublicKey, keys.secretKey);
    const reply = await this.#post(hello.base, '/phone/v1/pair', JSON.stringify({ v: PROTOCOL_VERSION, pk: toBase64(keys.publicKey), n: box.n, c: box.c }), this.#requestMs);
    switch (reply.status) {
      case 200:
        break;
      case 403:
        throw new PhoneClientError('pair_rejected', 'QR이 만료됐거나 이미 썼습니다. 데스크톱에서 새 QR을 받으세요', 403);
      case 409:
        throw new PhoneClientError(errorOf(reply.json) === 'device_limit' ? 'device_limit' : 'already_paired', errorOf(reply.json) === 'device_limit' ? '연결한 기기가 너무 많습니다. 데스크톱에서 기기를 끊고 다시 하세요' : '이 기기는 이미 짝이 맺혀 있습니다. 데스크톱에서 기기를 끊고 다시 하세요', 409);
      case 404:
        throw new PhoneClientError('disabled', '데스크톱에서 휴대폰 연결을 켜세요', 404);
      case 429:
        throw new PhoneClientError('rate_limited', '잠시 뒤에 다시 시도하세요', 429);
      case 400:
        throw new PhoneClientError(errorOf(reply.json) === 'unsupported_version' ? 'unsupported_version' : 'protocol', errorOf(reply.json) === 'unsupported_version' ? '앱을 업데이트하세요' : '요청이 올바르지 않습니다', 400);
      default:
        throw new PhoneClientError('server', `짝 맺기에 실패했습니다 (${reply.status})`, reply.status);
    }
    const plain = openBoxed(reply.json as { n?: unknown; c?: unknown }, qr.serverPublicKey, keys.secretKey);
    if (!plain) throw new PhoneClientError('server_mismatch', 'QR의 컴퓨터가 아닌 곳이 답했습니다');
    if (typeof plain.deviceId !== 'string' || typeof plain.token !== 'string') throw new PhoneClientError('protocol', '짝 맺기 답이 올바르지 않습니다');
    const pairing: StoredPairing = {
      serverPublicKey: qr.serverPublicKeyBase64,
      devicePublicKey: toBase64(keys.publicKey),
      deviceSecretKey: toBase64(keys.secretKey),
      deviceId: plain.deviceId,
      token: plain.token,
      addresses: qr.addresses,
      computerName: qr.computerName,
    };
    await this.#store.save(pairing);
    this.#pairing = pairing;
    this.#loaded = true;
    this.#session = undefined;
    this.#preferred = hello.base;
    return { computerName: qr.computerName };
  }

  /** 이 폰에서 짝을 지운다(데스크톱의 기기 목록은 사람이 따로 끊는다) */
  async forget(): Promise<void> {
    this.#session = undefined;
    this.#pairing = undefined;
    this.#loaded = true;
    await this.#store.clear();
  }

  /**
   * 암호화된 요청 하나. 401(session)이면 세션을 새로 열고 다시 보내고, 409(replay)면 서버가 실행하지 않은 것이니 새 번호로 다시 보낸다.
   * 요청을 보냈는데 답을 못 받으면(연결 끊김) 서버가 실행했는지 모르므로 다시 보내지 않고 던진다(입력은 화면을 읽어 확인하게)
   */
  async rpc(op: Record<string, unknown>, options: { waitMs?: number } = {}): Promise<Record<string, unknown>> {
    const timeout = this.#requestMs + (options.waitMs ?? 0);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const session = await this.#ensureSession();
      // 여기부터 내보내기까지 await가 없다: 번호를 받은 바로 그 순간 요청이 나간다(번호 순서와 닿는 순서가 어긋나면 서버가 409로 거절한다)
      const q = ++session.seq;
      const pending = this.#post(session.base, '/phone/v1/rpc', JSON.stringify({ s: session.sid, q, c: sealRequest(op, session.key, q) }), timeout);
      const reply = await pending;
      if (reply.status === 200) {
        const body = reply.json as { q?: unknown; c?: unknown };
        const plain = body.q === q ? openResponse(body.c, session.key, q) : undefined;
        if (!plain) throw new PhoneClientError('protocol', '응답을 열 수 없습니다');
        return plain;
      }
      if (reply.status === 401) {
        if (this.#session === session) this.#session = undefined;
        this.stats.reopens += 1;
        continue;
      }
      if (reply.status === 409 && errorOf(reply.json) === 'replay') {
        this.stats.replays += 1;
        continue;
      }
      throw rpcError(reply.status, errorOf(reply.json));
    }
    throw new PhoneClientError('too_many_retries', '연결이 안정되지 않습니다. 잠시 뒤 다시 시도하세요');
  }

  /** b-studio의 기존 라우트(허용 목록)를 부른다. 안쪽 상태를 그대로 돌려준다 */
  async http(method: 'GET' | 'POST', path: string, body?: unknown): Promise<InnerHttp> {
    const plain = await this.rpc({ op: 'http', method, path, ...(body === undefined ? {} : { body }) });
    if (plain.ok !== true) throw new PhoneClientError('server', `요청이 거절됐습니다 (${String(plain.error)})`);
    return { status: Number(plain.status), ...('json' in plain ? { json: plain.json } : {}), ...(typeof plain.text === 'string' ? { text: plain.text } : {}) };
  }

  async streamOpen(path: string): Promise<{ stream: string } | { error: string; status?: number }> {
    const plain = await this.rpc({ op: 'stream.open', path });
    if (plain.ok === true && typeof plain.stream === 'string') return { stream: plain.stream };
    return { error: String(plain.error ?? 'unknown'), ...(typeof plain.status === 'number' ? { status: plain.status } : {}) };
  }

  async streamRead(stream: string, after: number, waitMs: number): Promise<{ ok: true; events: { i: number; data: string }[]; next: number; gap: boolean; closed: boolean } | { ok: false; error: string }> {
    const plain = await this.rpc({ op: 'stream.read', stream, after, waitMs }, { waitMs });
    if (plain.ok !== true) return { ok: false, error: String(plain.error ?? 'unknown') };
    return { ok: true, events: Array.isArray(plain.events) ? (plain.events as { i: number; data: string }[]) : [], next: Number(plain.next ?? after), gap: plain.gap === true, closed: plain.closed === true };
  }

  async streamClose(stream: string): Promise<void> {
    await this.rpc({ op: 'stream.close', stream }).catch(() => undefined);
  }

  // ─── 안쪽 ───

  async #loadPairing(): Promise<StoredPairing | undefined> {
    if (!this.#loaded) {
      this.#pairing = await this.#store.load();
      this.#loaded = true;
    }
    return this.#pairing;
  }

  #ensureSession(): Promise<Session> {
    if (this.#session) return Promise.resolve(this.#session);
    this.#opening ??= this.#open().finally(() => {
      this.#opening = undefined;
    });
    return this.#opening;
  }

  async #open(): Promise<Session> {
    const pairing = await this.#loadPairing();
    if (!pairing) throw new PhoneClientError('not_paired', '짝을 맺지 않았습니다');
    const serverPublic = fromBase64(pairing.serverPublicKey, 32);
    const deviceSecret = fromBase64(pairing.deviceSecretKey, 32);
    if (!serverPublic || !deviceSecret) throw new PhoneClientError('protocol', '저장된 짝이 깨졌습니다. 다시 짝을 맺으세요');
    const ordered = this.#preferred ? [this.#preferred, ...pairing.addresses.filter((a) => `http://${a}` !== this.#preferred)] : pairing.addresses;
    const hello = await this.#probe(ordered);
    const ephemeral = newKeyPair();
    const box = sealBoxed({ token: pairing.token, challenge: hello.challenge, epk: toBase64(ephemeral.publicKey) }, serverPublic, deviceSecret);
    const reply = await this.#post(hello.base, '/phone/v1/open', JSON.stringify({ v: PROTOCOL_VERSION, d: pairing.deviceId, n: box.n, c: box.c }), this.#requestMs);
    if (reply.status === 403) {
      // 짝이 풀렸다(데스크톱에서 끊었거나 사용자가 무효가 됐다). 키·토큰을 지우고 처음 화면으로
      await this.forget();
      this.#onUnpaired?.();
      throw new PhoneClientError('unpaired', '데스크톱에서 이 기기의 연결이 끊겼습니다. 다시 짝을 맺으세요', 403);
    }
    if (reply.status !== 200) throw rpcError(reply.status, errorOf(reply.json));
    const plain = openBoxed(reply.json as { n?: unknown; c?: unknown }, serverPublic, deviceSecret);
    const epk = plain ? fromBase64(plain.epk, 32) : undefined;
    // 이 상자가 열렸다는 것이 서버가 QR의 그 서버라는 증거다. 아니면 연결을 닫는다
    if (!plain || !epk || typeof plain.sid !== 'string') throw new PhoneClientError('server_mismatch', 'QR의 컴퓨터가 아닌 곳이 답했습니다');
    const session: Session = { sid: plain.sid, key: sessionKey(epk, ephemeral.secretKey), seq: 0, base: hello.base };
    ephemeral.secretKey.fill(0);
    this.#session = session;
    this.#preferred = hello.base;
    return session;
  }

  /** 주소를 차례로 시도해 hello에 먼저 답하는 곳을 쓴다 */
  async #probe(addresses: readonly string[]): Promise<{ base: string; challenge: string }> {
    for (const entry of addresses) {
      const base = entry.startsWith('http://') ? entry : `http://${entry}`;
      try {
        const reply = await this.#get(base, '/phone/v1/hello', this.#probeMs);
        if (reply.status === 404) throw new PhoneClientError('disabled', '데스크톱에서 휴대폰 연결을 켜세요', 404);
        const challenge = (reply.json as { challenge?: unknown } | undefined)?.challenge;
        if (reply.status === 200 && typeof challenge === 'string') return { base, challenge };
      } catch (error) {
        if (error instanceof PhoneClientError && error.code === 'disabled') throw error;
      }
    }
    throw new PhoneClientError('unreachable', '컴퓨터에 닿지 않습니다. 같은 와이파이(또는 사설망)인지 확인하세요');
  }

  async #get(base: string, path: string, timeoutMs: number): Promise<{ status: number; json: unknown }> {
    return this.#send(base, path, undefined, timeoutMs);
  }

  async #post(base: string, path: string, body: string, timeoutMs: number): Promise<{ status: number; json: unknown }> {
    return this.#send(base, path, body, timeoutMs);
  }

  // await 없이 fetch를 부른다(async 함수의 첫 await 앞은 바로 실행된다)
  async #send(base: string, path: string, body: string | undefined, timeoutMs: number): Promise<{ status: number; json: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.#fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { body }), signal: controller.signal });
      const text = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: response.status, json };
    } catch {
      throw new PhoneClientError('unreachable', '컴퓨터에 닿지 않습니다. 같은 와이파이(또는 사설망)인지 확인하세요');
    } finally {
      clearTimeout(timer);
    }
  }
}

function errorOf(json: unknown): string | undefined {
  const error = (json as { error?: unknown } | undefined)?.error;
  return typeof error === 'string' ? error : undefined;
}

function rpcError(status: number, error: string | undefined): PhoneClientError {
  if (status === 404) return new PhoneClientError('disabled', '데스크톱에서 휴대폰 연결을 켜세요', status);
  if (status === 429) return new PhoneClientError('rate_limited', '잠시 뒤에 다시 시도하세요', status);
  if (status === 400 && error === 'unsupported_version') return new PhoneClientError('unsupported_version', '앱을 업데이트하세요', status);
  return new PhoneClientError('server', `서버가 거절했습니다 (${status}${error ? ` ${error}` : ''})`, status);
}
