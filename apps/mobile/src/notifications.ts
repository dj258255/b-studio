import * as Notifications from 'expo-notifications';
import { diffWaits, type AgentItem, type WaitMemory } from '@jangseung/phone-client';

/**
 * 로컬 알림만 쓴다(앱이 열려 있거나 뒤에서 아직 살아 있을 때). 원격 푸시는 Apple·Expo 계정이 필요해 만들지 않았다(docs/phone-app.md의 다음 단계).
 * 앱이 OS에 의해 멈추면 목록 흐름도 멈추므로 알림이 오지 않는다
 */
Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
});

let asked = false;
export async function ensureNotificationPermission(): Promise<boolean> {
  if (asked) return (await Notifications.getPermissionsAsync()).granted;
  asked = true;
  const current = await Notifications.getPermissionsAsync();
  if (current.granted) return true;
  return (await Notifications.requestPermissionsAsync()).granted;
}

/** 목록이 바뀔 때마다 부른다. 알린 뒤의 상태를 돌려준다(다음 비교에 쓴다) */
export async function notifyChanges(memory: WaitMemory | undefined, items: AgentItem[]): Promise<WaitMemory> {
  const { events, next } = diffWaits(memory, items);
  for (const event of events) {
    await Notifications.scheduleNotificationAsync({ content: { title: event.title, body: event.body, data: { id: event.id } }, trigger: null }).catch(() => undefined);
  }
  return next;
}
