import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { fromBase64, toBase64 } from './base64';
import { keyPairFromSecret, messageNonce, NonceKind, openResponse, sealBoxed, sealRequest, sessionKey } from './crypto';

// docs/phone-protocol.md의 "고정 벡터". 서버 시험(phone.test.ts)이 같은 값을 확인한다
const fill = (value: number) => new Uint8Array(32).fill(value);

describe('고정 벡터: 앱 구현이 서버와 같다', () => {
  const server = keyPairFromSecret(fill(0x11));
  const device = keyPairFromSecret(fill(0x22));

  it('공개 키와 짝 맺기 상자', () => {
    expect(toBase64(server.publicKey)).toBe('e06Qm75//kTEZaIgA31gjuNYl9Me+XLwf3SJLLD3PxM=');
    expect(toBase64(device.publicKey)).toBe('D6poTtKIZ7l/Smot7l34zpdOdrcBjj8iocTPJnhXDyA=');
    const box = sealBoxed({ code: 'ABCDEFGHJK', name: 'phone' }, server.publicKey, device.secretKey, new Uint8Array(24).fill(0x33));
    expect(box.c).toBe('ag/v+mg1uveciYYYGVtdw00+rfbajM9mgvNZYN2xgAK1XXr43SS/xAWkrO29Y5Q4hN5yjg==');
  });

  it('세션 열쇠와 요청·응답 상자, nonce 틀', () => {
    const phoneEphemeral = keyPairFromSecret(fill(0x44));
    const serverEphemeral = keyPairFromSecret(fill(0x55));
    expect(toBase64(phoneEphemeral.publicKey)).toBe('/y7kVgHsG2cxDHeQQEWFrmlzMe7hwfjPJBlzHB//Pms=');
    const key = sessionKey(serverEphemeral.publicKey, phoneEphemeral.secretKey);
    expect(toBase64(key)).toBe('G2+9pU9EgJCRgoDG/pJHn2VpfpvqUNZDKruOrl/5UYE=');
    expect(toBase64(sessionKey(phoneEphemeral.publicKey, serverEphemeral.secretKey))).toBe(toBase64(key));
    expect(toBase64(messageNonce(NonceKind.request, 7))).toBe('AQAAAAAAAAAAAAAAAAAABwAAAAAAAAAA');
    expect(toBase64(messageNonce(NonceKind.response, 7))).toBe('AgAAAAAAAAAAAAAAAAAABwAAAAAAAAAA');
    expect(sealRequest({ op: 'ping' }, key, 7)).toBe('nlWYw+CgdPlpPXqFLjyyoZM8u9kUnR4OjRkGXgo=');
    const reply = toBase64(nacl.secretbox(new TextEncoder().encode('{"ok":true,"now":1}'), messageNonce(NonceKind.response, 7), key));
    expect(reply).toBe('PtU4m1XHJB41nW++2G7Z+FzToetcJ8M8RFApZFrv53fZgJY=');
    expect(openResponse(reply, key, 7)).toEqual({ ok: true, now: 1 });
    // 번호가 다르면(다른 nonce) 열리지 않는다
    expect(openResponse(reply, key, 8)).toBeUndefined();
  });

  it('큰 번호(2^32 넘는 안전한 정수)도 빅엔디언 8바이트로 쓴다', () => {
    const nonce = messageNonce(1, 2 ** 40 + 5);
    expect([...nonce.slice(8, 16)]).toEqual([0, 0, 1, 0, 0, 0, 0, 5]);
    expect(() => messageNonce(1, 2 ** 53)).toThrow();
    expect(() => messageNonce(1, -1)).toThrow();
  });
});

describe('base64는 서버(fromBase64)처럼 모양이 정확히 맞는 것만 연다', () => {
  it('왕복과 거절', () => {
    for (const length of [0, 1, 2, 3, 4, 31, 32, 33]) {
      const bytes = nacl.randomBytes(length);
      expect(fromBase64(toBase64(bytes))).toEqual(bytes);
      expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    }
    for (const bad of ['AB==', 'AAA', 'AAAA ', ' AAAA', 'AA\nAA', 'AAA*', 'AAAA=', '=AAA', 'QQ=', '__8=']) expect(fromBase64(bad), bad).toBeUndefined();
    expect(fromBase64('AAAA', 4)).toBeUndefined();
    expect(fromBase64(123)).toBeUndefined();
  });
});
