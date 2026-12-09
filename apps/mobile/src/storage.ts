import * as SecureStore from 'expo-secure-store';
import type { PhoneStore, StoredPairing } from '@jangseung/phone-client';

const KEY = 'b-studio-pairing-v1';

/** 기기 비밀 키와 토큰은 OS 보안 저장소(Keychain/Keystore)에만 둔다. 로그에 찍지 않는다 */
export const secureStore: PhoneStore = {
  async load() {
    const raw = await SecureStore.getItemAsync(KEY);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as StoredPairing;
    } catch {
      return undefined;
    }
  },
  async save(pairing) {
    await SecureStore.setItemAsync(KEY, JSON.stringify(pairing));
  },
  async clear() {
    await SecureStore.deleteItemAsync(KEY);
  },
};
