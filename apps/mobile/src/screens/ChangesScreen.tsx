import { useEffect, useState } from 'react';
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { LiveChanges } from '@b-studio/phone-client';
import { messageOf, usePhone } from '../phone';
import { color } from '../theme';
import { Button, Header } from './ui';

export function ChangesScreen({ id, onBack }: { id: string; onBack: () => void }) {
  const { sessions } = usePhone();
  const [data, setData] = useState<LiveChanges>();
  const [error, setError] = useState<string>();
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    setError(undefined);
    sessions
      .changes(id)
      .then((value) => alive && setData(value))
      .catch((cause: unknown) => alive && setError(messageOf(cause)));
    return () => {
      alive = false;
    };
  }, [id, sessions, reload]);

  return (
    <View style={{ flex: 1 }}>
      <Header title="지금 변경" onBack={onBack} right={<Button label="새로고침" onPress={() => setReload(reload + 1)} />} />
      <ScrollView contentContainerStyle={{ padding: 12, gap: 14 }}>
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {data && data.files.length === 0 ? <Text style={styles.dim}>마지막 체크포인트 뒤에 바뀐 것이 없습니다</Text> : null}
        {data?.truncated ? <Text style={styles.dim}>파일이 많아 일부만 보입니다</Text> : null}
        {data?.files.map((file) => (
          <View key={file.file} style={styles.file}>
            <Text style={styles.name}>
              {file.file} · {file.change === 'added' ? '추가' : file.change === 'deleted' ? '삭제' : '수정'} +{file.added} −{file.removed}
            </Text>
            {file.binary ? <Text style={styles.dim}>바이너리 파일</Text> : null}
            {file.unsupported ? <Text style={styles.dim}>보여 줄 수 없는 파일</Text> : null}
            {file.patch ? (
              <ScrollView horizontal>
                <View>
                  {file.patch.split('\n').map((line, index) => (
                    <Text key={index} style={[styles.mono, line.startsWith('+') && !line.startsWith('+++') ? styles.add : line.startsWith('-') && !line.startsWith('---') ? styles.del : line.startsWith('@@') ? styles.hunk : undefined]}>
                      {line || ' '}
                    </Text>
                  ))}
                </View>
              </ScrollView>
            ) : null}
            {file.truncated ? <Text style={styles.dim}>(길어서 일부만)</Text> : null}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  file: { backgroundColor: color.card, borderRadius: 8, padding: 10, gap: 6, borderWidth: 1, borderColor: color.border },
  name: { color: color.text, fontSize: 14, fontWeight: '600' },
  dim: { color: color.dim, fontSize: 13 },
  error: { color: color.bad },
  mono: { color: '#d7dde6', fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 12, lineHeight: 16 },
  add: { color: color.ok },
  del: { color: color.bad },
  hunk: { color: color.accent },
});
