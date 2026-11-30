import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { phaseOf, PHASE_LABEL, ScreenText, type AgentItem } from '@b-studio/phone-client';
import { messageOf, usePhone } from '../phone';
import { color, PHASE_COLOR } from '../theme';
import { Button, Header } from './ui';

const KEYS: { label: string; key: string }[] = [
  { label: 'Enter', key: 'Enter' },
  { label: 'Esc', key: 'Esc' },
  { label: '↑', key: 'Up' },
  { label: '↓', key: 'Down' },
  { label: '←', key: 'Left' },
  { label: '→', key: 'Right' },
  { label: '1', key: '1' },
  { label: '2', key: '2' },
  { label: '3', key: '3' },
];

/** 화면 폭에 맞춘 글자 칸 수와 줄 수(고정폭 글꼴 13pt 기준의 어림값). 터미널 크기는 바꾸지 않고 받은 크기 그대로 되살린다 */
export function SessionScreen({ id, items, onBack, onChanges }: { id: string; items: AgentItem[]; onBack: () => void; onChanges: () => void }) {
  const { sessions } = usePhone();
  const item = items.find((entry) => entry.id === id);
  const [lines, setLines] = useState<string[]>([]);
  const [note, setNote] = useState<string>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const scroll = useRef<{ scrollToEnd(options?: { animated?: boolean }): void } | null>(null);
  const screen = useRef(new ScreenText());

  useEffect(() => {
    const controller = new AbortController();
    const flush = (): void => setLines(screen.current.tail(300));
    sessions
      .subscribeTerminal(
        id,
        {
          onEvent: (event) => {
            if (event.kind === 'data') screen.current.write(event.data);
            else if (event.kind === 'status' && event.size) screen.current.resize(event.size.cols, event.size.rows);
            else if (event.kind === 'warning') setNote(event.message);
            flush();
          },
          onReset: () => screen.current.reset(),
          onEnd: (reason) => setNote(reason),
        },
        controller.signal,
      )
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setNote(messageOf(error));
      });
    return () => controller.abort();
  }, [id, sessions]);

  const run = useCallback(async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setNote(undefined);
    try {
      await action();
    } catch (error) {
      setNote(messageOf(error));
    } finally {
      setBusy(false);
    }
  }, []);

  const send = (): void => {
    const text = draft;
    void run(async () => {
      const result = await sessions.sendText(id, text);
      setDraft('');
      if (!result.confirmed) setNote('보냈지만 CLI가 받았다는 흔적을 보지 못했습니다. 화면에서 입력줄을 확인하세요');
    });
  };
  const key = (name: string): void => {
    void Haptics.selectionAsync().catch(() => undefined);
    void run(() => sessions.sendKeys(id, [name]));
  };

  const phase = item ? phaseOf(item) : undefined;
  const waiting = phase === 'permission' || phase === 'question' || phase === 'input';
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Header title={item?.title || id} onBack={onBack} right={<Button label="지금 변경" onPress={onChanges} />} />
      {phase ? <Text style={[styles.phase, { color: PHASE_COLOR[phase] }]}>{PHASE_LABEL[phase]}{item?.terminal?.message ? ` · ${item.terminal.message}` : ''}</Text> : null}
      <ScrollView ref={(node) => { scroll.current = node; }} style={styles.terminal} horizontal={false} onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}>
        <ScrollView horizontal>
          <Text style={styles.mono} selectable>
            {lines.join('\n') || '화면을 받는 중…'}
          </Text>
        </ScrollView>
      </ScrollView>
      {note ? <Text style={styles.note}>{note}</Text> : null}
      <View style={styles.keys}>
        {KEYS.map((entry) => (
          <Pressable key={entry.label} onPress={() => key(entry.key)} disabled={busy} style={[styles.key, waiting && ['1', '2', '3', 'Enter', 'Esc'].includes(entry.key) && styles.keyHot]}>
            <Text style={styles.keyText}>{entry.label}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          placeholder={waiting ? '권한·질문 창에서는 위의 키로 답하세요' : '요청을 입력하고 보내기'}
          placeholderTextColor={color.dim}
          editable={!waiting}
          multiline
        />
        <Button label="보내기" tone="primary" onPress={send} disabled={busy || waiting || !draft.trim()} />
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  phase: { paddingHorizontal: 16, paddingVertical: 6, fontSize: 13 },
  terminal: { flex: 1, backgroundColor: '#05070a', margin: 8, borderRadius: 8, padding: 8 },
  mono: { color: '#d7dde6', fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 12, lineHeight: 16 },
  note: { color: color.warn, paddingHorizontal: 16, fontSize: 13 },
  keys: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingHorizontal: 8, paddingVertical: 6 },
  key: { minWidth: 52, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 8, backgroundColor: color.card, borderWidth: 1, borderColor: color.border, alignItems: 'center' },
  keyHot: { borderColor: color.warn },
  keyText: { color: color.text, fontSize: 15 },
  inputRow: { flexDirection: 'row', gap: 8, padding: 8, alignItems: 'flex-end' },
  input: { flex: 1, maxHeight: 120, color: color.text, borderWidth: 1, borderColor: color.border, borderRadius: 8, padding: 10, backgroundColor: color.card },
});
