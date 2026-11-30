import nacl from 'tweetnacl';
import { fromBase64, toBase64 } from './base64';

/** docs/phone-protocol.md의 암호 부품. 바이트와 글자를 바꾸는 일만 한다 */
export const PROTOCOL_VERSION = 1;
export const NonceKind = { request: 1, response: 2 } as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const utf8Bytes = (text: string): Uint8Array => encoder.encode(text);
export const utf8Text = (bytes: Uint8Array): string => decoder.decode(bytes);

/** [종류 1][0 7][번호 8바이트 빅엔디언][0 8] */
export function messageNonce(kind: number, seq: number): Uint8Array {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError('번호가 올바르지 않습니다');
  const nonce = new Uint8Array(24);
  nonce[0] = kind;
  const view = new DataView(nonce.buffer);
  view.setUint32(8, Math.floor(seq / 2 ** 32), false);
  view.setUint32(12, seq % 2 ** 32, false);
  return nonce;
}

export function keyPairFromSecret(secret: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  return nacl.box.keyPair.fromSecretKey(secret);
}

/** 짝 맺기·세션 열기 요청의 상자 본문 */
export function sealBoxed(plain: unknown, theirPublic: Uint8Array, mySecret: Uint8Array, nonce: Uint8Array = nacl.randomBytes(24)): { n: string; c: string } {
  return { n: toBase64(nonce), c: toBase64(nacl.box(utf8Bytes(JSON.stringify(plain)), nonce, theirPublic, mySecret)) };
}

/** 서버가 보낸 {n, c} 상자를 연다. 열리지 않으면 undefined(진짜 서버가 아니다) */
export function openBoxed(reply: { n?: unknown; c?: unknown }, theirPublic: Uint8Array, mySecret: Uint8Array): Record<string, unknown> | undefined {
  const nonce = fromBase64(reply.n, 24);
  const cipher = fromBase64(reply.c);
  if (!nonce || !cipher) return undefined;
  const plain = nacl.box.open(cipher, nonce, theirPublic, mySecret);
  return plain ? parseObject(plain) : undefined;
}

export function sealRequest(op: unknown, key: Uint8Array, seq: number): string {
  return toBase64(nacl.secretbox(utf8Bytes(JSON.stringify(op)), messageNonce(NonceKind.request, seq), key));
}

export function openResponse(cipherBase64: unknown, key: Uint8Array, seq: number): Record<string, unknown> | undefined {
  const cipher = fromBase64(cipherBase64);
  if (!cipher) return undefined;
  const plain = nacl.secretbox.open(cipher, messageNonce(NonceKind.response, seq), key);
  return plain ? parseObject(plain) : undefined;
}

function parseObject(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(utf8Text(bytes));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export const newKeyPair = (): { publicKey: Uint8Array; secretKey: Uint8Array } => nacl.box.keyPair();
export const sessionKey = (theirEphemeralPublic: Uint8Array, myEphemeralSecret: Uint8Array): Uint8Array => nacl.box.before(theirEphemeralPublic, myEphemeralSecret);
