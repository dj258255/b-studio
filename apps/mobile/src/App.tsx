import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, BackHandler, SafeAreaView, StyleSheet, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import type { AgentItem, WaitMemory } from '@jangseung/phone-client';
import { ensureNotificationPermission, notifyChanges } from './notifications';
import { PhoneProvider, usePhone } from './phone';
import { ChangesScreen } from './screens/ChangesScreen';
import { PairScreen } from './screens/PairScreen';
import { SessionScreen } from './screens/SessionScreen';
import { SessionsScreen } from './screens/SessionsScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { color } from './theme';

export type Route = { name: 'sessions' } | { name: 'session'; id: string } | { name: 'changes'; id: string } | { name: 'settings' };

export default function App() {
  return (
    <PhoneProvider>
      <StatusBar style="light" />
      <SafeAreaView style={styles.root}>
        <Root />
      </SafeAreaView>
    </PhoneProvider>
  );
}

function Root() {
  const { client, sessions, unpairedAt } = usePhone();
  const [paired, setPaired] = useState<boolean | undefined>(undefined);
  const [route, setRoute] = useState<Route>({ name: 'sessions' });
  const [items, setItems] = useState<AgentItem[]>([]);
  const [watchError, setWatchError] = useState<string>();
  const memory = useRef<WaitMemory | undefined>(undefined);

  useEffect(() => {
    void client.isPaired().then(setPaired);
  }, [client, unpairedAt]);

  // 짝을 맺은 동안 목록 흐름을 계속 받아 카드와 대기 알림에 쓴다
  useEffect(() => {
    if (!paired) return;
    const controller = new AbortController();
    void ensureNotificationPermission();
    const run = async (): Promise<void> => {
      try {
        setWatchError(undefined);
        await sessions.watch((next) => {
          setItems(next.filter((item) => item.kind === 'session' && !item.id.startsWith('plan:')));
          void notifyChanges(memory.current, next).then((state) => (memory.current = state));
        }, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) setWatchError(error instanceof Error ? error.message : '목록을 받지 못했습니다');
      }
    };
    void run();
    return () => controller.abort();
  }, [paired, sessions]);

  const back = useCallback(() => {
    if (route.name === 'sessions') return false;
    setRoute(route.name === 'changes' ? { name: 'session', id: route.id } : { name: 'sessions' });
    return true;
  }, [route]);
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', back);
    return () => subscription.remove();
  }, [back]);

  if (paired === undefined)
    return (
      <View style={styles.center}>
        <ActivityIndicator color={color.accent} />
      </View>
    );
  if (!paired) return <PairScreen onPaired={() => setPaired(true)} />;
  switch (route.name) {
    case 'session':
      return <SessionScreen id={route.id} items={items} onBack={back} onChanges={() => setRoute({ name: 'changes', id: route.id })} />;
    case 'changes':
      return <ChangesScreen id={route.id} onBack={back} />;
    case 'settings':
      return <SettingsScreen onBack={back} onForgotten={() => setPaired(false)} />;
    default:
      return <SessionsScreen items={items} error={watchError} onOpen={(id) => setRoute({ name: 'session', id })} onSettings={() => setRoute({ name: 'settings' })} />;
  }
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: color.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
