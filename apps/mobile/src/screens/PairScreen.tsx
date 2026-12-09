import { useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { Text, TextInput } from '../text';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { messageOf, usePhone } from '../phone';
import { color, font } from '../theme';
import { Button } from './ui';

export function PairScreen({ onPaired }: { onPaired: () => void }) {
  const { client } = usePhone();
  const [permission, requestPermission] = useCameraPermissions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [manual, setManual] = useState(false);
  const [text, setText] = useState('');

  const pair = async (qr: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await client.pair(qr, `${Platform.OS === 'ios' ? 'iPhone' : 'Android'} 앱`);
      onPaired();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.root}>
      <Text style={styles.title}>내 컴퓨터와 연결</Text>
      <Text style={styles.help}>컴퓨터의 jangseung에서 휴대폰 연결을 켜고 QR을 띄운 뒤, 같은 와이파이(또는 사설망)에서 읽으세요.</Text>
      {manual ? (
        <>
          <TextInput style={styles.input} value={text} onChangeText={setText} placeholder="QR의 글을 붙여 넣으세요" placeholderTextColor={color.dim} multiline autoCapitalize="none" autoCorrect={false} />
          <Button label="연결" tone="primary" onPress={() => void pair(text.trim())} disabled={busy || !text.trim()} />
        </>
      ) : permission?.granted ? (
        <View style={styles.camera}>
          <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={busy ? undefined : (result) => void pair(result.data)} />
        </View>
      ) : (
        <Button label="카메라 허용" tone="primary" onPress={() => void requestPermission()} />
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {busy ? <Text style={styles.help}>연결하는 중…</Text> : null}
      <Button label={manual ? '카메라로 읽기' : 'QR 글을 붙여 넣기'} onPress={() => setManual(!manual)} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: 16, gap: 14 },
  title: { color: color.text, fontSize: 22, ...font.bold },
  help: { color: color.dim, fontSize: 14, lineHeight: 20 },
  camera: { flex: 1, borderRadius: 12, overflow: 'hidden', borderWidth: 1, borderColor: color.border },
  input: { minHeight: 120, color: color.text, borderWidth: 1, borderColor: color.border, borderRadius: 8, padding: 10, backgroundColor: color.card },
  error: { color: color.bad, fontSize: 14 },
});
