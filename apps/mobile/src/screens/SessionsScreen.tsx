import { FlatList, Pressable, StyleSheet, View } from 'react-native';
import { Text } from '../text';
import { gateOf, GATE_LABEL, phaseOf, PHASE_LABEL, type AgentItem } from '@jangseung/phone-client';
import { usePhone } from '../phone';
import { color, GATE_COLOR, PHASE_COLOR, font } from '../theme';
import { Button, Header } from './ui';

export function SessionsScreen({ items, error, onOpen, onSettings }: { items: AgentItem[]; error: string | undefined; onOpen: (id: string) => void; onSettings: () => void }) {
  const { client } = usePhone();
  return (
    <View style={{ flex: 1 }}>
      <Header title="세션" right={<Button label="설정" onPress={onSettings} />} />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <FlatList
        data={items}
        keyExtractor={(item) => item.id}
        contentContainerStyle={{ padding: 16, gap: 12 }}
        ListEmptyComponent={<Text style={styles.empty}>{error ? '연결을 확인하세요' : '세션이 없습니다. 컴퓨터에서 세션을 시작하면 여기에 보입니다.'}</Text>}
        renderItem={({ item }) => <Card item={item} onPress={() => onOpen(item.id)} />}
      />
      <Text style={styles.footer}>{client ? '컴퓨터와 암호화해 연결됨' : ''}</Text>
    </View>
  );
}

function Card({ item, onPress }: { item: AgentItem; onPress: () => void }) {
  const phase = phaseOf(item);
  const gate = gateOf(item);
  return (
    <Pressable onPress={onPress} style={styles.card}>
      <Text style={styles.cardTitle} numberOfLines={2}>
        {item.title || item.id}
      </Text>
      <View style={styles.row}>
        <Text style={[styles.badge, { color: PHASE_COLOR[phase] }]}>{PHASE_LABEL[phase]}</Text>
        {item.backend ? <Text style={styles.meta}>{item.backend}</Text> : null}
        {item.projectName ? <Text style={styles.meta}>{item.projectName}</Text> : null}
      </View>
      {gate !== 'none' ? <Text style={[styles.meta, { color: GATE_COLOR[gate] }]}>게이트 {GATE_LABEL[gate]}</Text> : null}
      {item.terminal?.message ? (
        <Text style={styles.meta} numberOfLines={2}>
          {item.terminal.message}
        </Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: color.card, borderRadius: 12, padding: 14, gap: 6, borderWidth: 1, borderColor: color.border },
  cardTitle: { color: color.text, fontSize: 16, ...font.semibold },
  row: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  badge: { fontSize: 14, ...font.semibold },
  meta: { color: color.dim, fontSize: 13 },
  empty: { color: color.dim, textAlign: 'center', marginTop: 40 },
  error: { color: color.bad, padding: 16 },
  footer: { color: color.dim, fontSize: 12, textAlign: 'center', padding: 8 },
});
