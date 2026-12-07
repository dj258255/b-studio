import type { ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Text } from '../text';
import { color, font } from '../theme';

export function Header({ title, onBack, right }: { title: string; onBack?: () => void; right?: ReactNode }) {
  return (
    <View style={styles.header}>
      {onBack ? (
        <Pressable onPress={onBack} hitSlop={12} accessibilityLabel="뒤로">
          <Text style={styles.back}>‹</Text>
        </Pressable>
      ) : null}
      <Text style={styles.title} numberOfLines={1}>
        {title}
      </Text>
      {right}
    </View>
  );
}

export function Button({ label, onPress, tone = 'normal', disabled }: { label: string; onPress: () => void; tone?: 'normal' | 'danger' | 'primary'; disabled?: boolean }) {
  return (
    <Pressable onPress={onPress} disabled={disabled} style={[styles.button, tone === 'primary' && styles.primary, tone === 'danger' && styles.danger, disabled && { opacity: 0.4 }]}>
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: color.border },
  back: { color: color.accent, fontSize: 30, lineHeight: 30 },
  title: { flex: 1, color: color.text, fontSize: 18, ...font.semibold },
  button: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8, backgroundColor: color.card, borderWidth: 1, borderColor: color.border, alignItems: 'center' },
  primary: { backgroundColor: color.accent, borderColor: color.accent },
  danger: { borderColor: color.bad },
  buttonText: { color: color.text, fontSize: 15 },
});
