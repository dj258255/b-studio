import { useEffect, useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { Text, TextInput } from '../text';
import { messageOf, usePhone } from '../phone';
import { color } from '../theme';
import { Button, Header } from './ui';

export function SettingsScreen({ onBack, onForgotten }: { onBack: () => void; onForgotten: () => void }) {
  const { client } = usePhone();
  const [name, setName] = useState('');
  const [addresses, setAddresses] = useState('');
  const [note, setNote] = useState<string>();

  useEffect(() => {
    void client.computerName().then((value) => setName(value ?? ''));
    void client.addresses().then((value) => setAddresses(value.join('\n')));
  }, [client]);

  const saveAddresses = async (): Promise<void> => {
    try {
      await client.setAddresses(addresses.split(/[\s,]+/).filter(Boolean));
      setNote('주소를 저장했습니다');
    } catch (error) {
      setNote(messageOf(error));
    }
  };
  const disconnect = (): void =>
    Alert.alert('연결을 끊을까요?', '이 폰의 키와 토큰을 지웁니다. 컴퓨터의 기기 목록에서도 끊어 두세요. 다시 쓰려면 새 QR로 짝을 맺습니다.', [
      { text: '취소', style: 'cancel' },
      {
        text: '끊기',
        style: 'destructive',
        onPress: () => {
          void client.forget().then(onForgotten);
        },
      },
    ]);

  return (
    <View style={{ flex: 1 }}>
      <Header title="설정" onBack={onBack} />
      <View style={styles.body}>
        <Text style={styles.label}>연결된 컴퓨터</Text>
        <Text style={styles.value}>{name || '(이름 없음)'}</Text>
        <Text style={styles.label}>주소(줄마다 하나, 주소:포트)</Text>
        <TextInput style={styles.input} value={addresses} onChangeText={setAddresses} multiline autoCapitalize="none" autoCorrect={false} />
        <Button label="주소 저장" onPress={() => void saveAddresses()} />
        {note ? <Text style={styles.label}>{note}</Text> : null}
        <Button label="기기 연결 끊고 다시 짝 맺기" tone="danger" onPress={disconnect} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { padding: 16, gap: 12 },
  label: { color: color.dim, fontSize: 13 },
  value: { color: color.text, fontSize: 16 },
  input: { minHeight: 80, color: color.text, borderWidth: 1, borderColor: color.border, borderRadius: 8, padding: 10, backgroundColor: color.card },
});
