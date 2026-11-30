/** 짝 맺은 뒤 폰에 남기는 것. 앱은 expo-secure-store에, 시험은 메모리에 둔다. 이 값은 로그에 찍지 않는다 */
export interface StoredPairing {
  /** QR로 받은 서버 공개 키(base64) */
  serverPublicKey: string;
  /** 기기 키 쌍(base64) */
  devicePublicKey: string;
  deviceSecretKey: string;
  deviceId: string;
  token: string;
  addresses: string[];
  computerName: string;
}

export interface PhoneStore {
  load(): Promise<StoredPairing | undefined>;
  save(pairing: StoredPairing): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryPhoneStore implements PhoneStore {
  value: StoredPairing | undefined;
  async load(): Promise<StoredPairing | undefined> {
    return this.value && { ...this.value, addresses: [...this.value.addresses] };
  }
  async save(pairing: StoredPairing): Promise<void> {
    this.value = { ...pairing, addresses: [...pairing.addresses] };
  }
  async clear(): Promise<void> {
    this.value = undefined;
  }
}
