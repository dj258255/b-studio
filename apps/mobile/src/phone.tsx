import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { PhoneClient, PhoneSessions } from '@jangseung/phone-client';
import { secureStore } from './storage';

interface PhoneContextValue {
  client: PhoneClient;
  sessions: PhoneSessions;
  /** 짝이 풀렸을 때 처음 화면으로 돌아가도록 앱이 듣는 값 */
  unpairedAt: number;
}

const Context = createContext<PhoneContextValue | undefined>(undefined);

export function PhoneProvider({ children }: { children: ReactNode }) {
  const [unpairedAt, setUnpairedAt] = useState(0);
  const value = useMemo(() => {
    const client = new PhoneClient({ store: secureStore, onUnpaired: () => setUnpairedAt(Date.now()) });
    return { client, sessions: new PhoneSessions(client) };
  }, []);
  return <Context.Provider value={{ ...value, unpairedAt }}>{children}</Context.Provider>;
}

export function usePhone(): PhoneContextValue {
  const value = useContext(Context);
  if (!value) throw new Error('PhoneProvider 안에서 써야 합니다');
  return value;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '알 수 없는 오류입니다';
}
