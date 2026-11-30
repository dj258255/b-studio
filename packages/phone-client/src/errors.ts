export type PhoneErrorCode =
  | 'qr_invalid'
  | 'qr_version'
  | 'unreachable' // 어느 주소도 hello에 답하지 않음 / 네트워크 오류
  | 'disabled' // 404: 데스크톱에서 휴대폰 연결이 꺼져 있음
  | 'unpaired' // open이 403: 짝이 풀렸다(저장한 키·토큰을 지웠다)
  | 'pair_rejected' // 짝 맺기 403: QR을 다시 받아야 한다
  | 'already_paired'
  | 'device_limit'
  | 'rate_limited'
  | 'server_mismatch' // 응답 상자가 QR의 서버 키로 열리지 않음
  | 'unsupported_version'
  | 'protocol' // 기대하지 않은 응답
  | 'not_paired' // 저장된 짝이 없음
  | 'too_many_retries'
  | 'blocked' // 입력 규칙이 막음(권한 창에서 글 등)
  | 'server';

/** 앱이 사용자에게 보일 수 있는 오류. 메시지에 키·토큰은 넣지 않는다 */
export class PhoneClientError extends Error {
  constructor(
    readonly code: PhoneErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PhoneClientError';
  }
}
