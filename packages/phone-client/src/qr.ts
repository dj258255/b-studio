import { fromBase64 } from './base64';
import { PhoneClientError } from './errors';

export interface PairQr {
  serverPublicKey: Uint8Array;
  serverPublicKeyBase64: string;
  code: string;
  addresses: string[];
  computerName: string;
}

const CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/;
const ADDRESS = /^[A-Za-z0-9.\-]{1,100}:\d{1,5}$/;

/**
 * QR의 글을 해석한다. 형식이 다르면 던진다(짝 맺기를 시작하지 않는다).
 * 알 수 없는 버전은 'qr_version'(앱 업데이트 안내), 이 앱의 QR이 아니거나 모양이 틀리면 'qr_invalid'
 */
export function parsePairQr(text: string): PairQr {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PhoneClientError('qr_invalid', '이 앱의 QR이 아닙니다');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PhoneClientError('qr_invalid', '이 앱의 QR이 아닙니다');
  const o = value as Record<string, unknown>;
  if (o.t !== 'b-studio-pair') throw new PhoneClientError('qr_invalid', '이 앱의 QR이 아닙니다');
  if (o.v !== 1) throw new PhoneClientError('qr_version', '앱을 업데이트하세요');
  const key = fromBase64(o.k, 32);
  if (!key) throw new PhoneClientError('qr_invalid', 'QR의 서버 키가 올바르지 않습니다');
  if (typeof o.c !== 'string' || !CODE.test(o.c)) throw new PhoneClientError('qr_invalid', 'QR의 짝 코드가 올바르지 않습니다');
  if (!Array.isArray(o.a) || o.a.length === 0 || o.a.length > 16 || !o.a.every((a) => typeof a === 'string' && ADDRESS.test(a))) {
    throw new PhoneClientError('qr_invalid', 'QR의 주소가 올바르지 않습니다');
  }
  const name = typeof o.n === 'string' ? o.n.slice(0, 40) : '';
  return { serverPublicKey: key, serverPublicKeyBase64: o.k as string, code: o.c, addresses: o.a as string[], computerName: name };
}
