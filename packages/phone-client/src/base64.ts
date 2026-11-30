/** 표준 base64(패딩 포함). React Native에는 Buffer가 없어 직접 쓴다. 서버(crypto.ts fromBase64)처럼 모양이 틀리면 열지 않는다 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP: Record<string, number> = Object.fromEntries([...ALPHABET].map((c, i) => [c, i]));

export function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += ALPHABET[(n >> 18) & 63]! + ALPHABET[(n >> 12) & 63]! + (b === undefined ? '=' : ALPHABET[(n >> 6) & 63]!) + (c === undefined ? '=' : ALPHABET[n & 63]!);
  }
  return out;
}

/** 모양이 정확히 맞는 표준 base64만 받는다(공백·URL-safe 글자·패딩 누락·남는 비트는 undefined) */
export function fromBase64(value: unknown, expectedBytes?: number): Uint8Array | undefined {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined;
  const pad = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array((value.length / 4) * 3 - pad);
  let at = 0;
  for (let i = 0; i < value.length; i += 4) {
    const n = ((LOOKUP[value[i]!] ?? 0) << 18) | ((LOOKUP[value[i + 1]!] ?? 0) << 12) | ((LOOKUP[value[i + 2]!] ?? 0) << 6) | (LOOKUP[value[i + 3]!] ?? 0);
    if (at < bytes.length) bytes[at++] = (n >> 16) & 255;
    if (at < bytes.length) bytes[at++] = (n >> 8) & 255;
    if (at < bytes.length) bytes[at++] = n & 255;
  }
  if (toBase64(bytes) !== value) return undefined;
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) return undefined;
  return bytes;
}
