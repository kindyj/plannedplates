import type { ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextProps,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Fonts, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

export function Screen({ children, scroll = true, footer }: { children: ReactNode; scroll?: boolean; footer?: ReactNode }) {
  const theme = useTheme();
  const body = <View style={styles.column}>{children}</View>;
  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.background }]} edges={['top', 'left', 'right']}>
      {scroll ? (
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {body}
        </ScrollView>
      ) : (
        body
      )}
      {footer}
    </SafeAreaView>
  );
}

type TypeProps = TextProps & { muted?: boolean; color?: string };

export function Heading({ style, ...props }: TextProps) {
  const theme = useTheme();
  return <Text accessibilityRole="header" {...props} style={[styles.heading, { color: theme.text }, style]} />;
}

export function Label({ style, ...props }: TextProps) {
  const theme = useTheme();
  return <Text {...props} style={[styles.label, { color: theme.muted }, style]} />;
}

export function Body({ muted, color, style, ...props }: TypeProps) {
  const theme = useTheme();
  return <Text {...props} style={[styles.body, { color: color ?? (muted ? theme.muted : theme.text) }, style]} />;
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  return <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.line }, style]}>{children}</View>;
}

type ButtonProps = {
  title: string;
  onPress: () => void;
  kind?: 'primary' | 'quiet' | 'danger';
  busy?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
};

export function Button({ title, onPress, kind = 'primary', busy, disabled, style }: ButtonProps) {
  const theme = useTheme();
  const primary = kind === 'primary';
  const color = primary ? theme.onAccent : kind === 'danger' ? theme.danger : theme.accent;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        primary ? { backgroundColor: theme.accent } : { backgroundColor: theme.accentSoft },
        (pressed || disabled) && styles.dim,
        style,
      ]}>
      {busy ? <ActivityIndicator color={color} /> : <Text style={[styles.buttonText, { color }]}>{title}</Text>}
    </Pressable>
  );
}

export function Field({ label, style, ...props }: TextInputProps & { label: string }) {
  const theme = useTheme();
  return (
    <View style={styles.field}>
      <Label>{label}</Label>
      <TextInput
        accessibilityLabel={label}
        placeholderTextColor={theme.muted}
        {...props}
        style={[
          styles.input,
          props.multiline && styles.multiline,
          { color: theme.text, backgroundColor: theme.card, borderColor: theme.line },
          style,
        ]}
      />
    </View>
  );
}

export function Chip({ title, selected, onPress }: { title: string; selected: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[styles.chip, { borderColor: selected ? theme.accent : theme.line, backgroundColor: selected ? theme.accent : theme.card }]}>
      <Text style={[styles.chipText, { color: selected ? theme.onAccent : theme.text }]}>{title}</Text>
    </Pressable>
  );
}

type CheckProps = {
  label: string;
  detail?: string;
  checked: boolean;
  onPress: () => void;
  // Crosses a ticked row out, for a list of things to get through.
  strike?: boolean;
};

export function Check({ label, detail, checked, onPress, strike }: CheckProps) {
  const done = checked && strike;
  const theme = useTheme();
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked }} onPress={onPress} style={styles.check}>
      <View style={[styles.box, { borderColor: checked ? theme.accent : theme.muted, backgroundColor: checked ? theme.accent : 'transparent' }]}>
        {checked && <Text style={[styles.tick, { color: theme.onAccent }]}>✓</Text>}
      </View>
      <View style={styles.grow}>
        <Text style={[styles.body, { color: done ? theme.muted : theme.text }, done && styles.struck]}>{label}</Text>
        {detail ? <Text style={[styles.detail, { color: theme.muted }]}>{detail}</Text> : null}
      </View>
    </Pressable>
  );
}

export function Notice({ text, danger }: { text: string | null; danger?: boolean }) {
  const theme = useTheme();
  if (!text) return null;
  return (
    <Text accessibilityLiveRegion="polite" style={[styles.body, { color: danger ? theme.danger : theme.muted }]}>
      {text}
    </Text>
  );
}

export function Loading() {
  const theme = useTheme();
  return <ActivityIndicator color={theme.accent} style={styles.loading} />;
}

// react-native-web's Alert does nothing, so the browser's own dialog is used there.
export function confirm(title: string, message: string, action: string): Promise<boolean> {
  if (Platform.OS === 'web') return Promise.resolve(window.confirm(`${title}\n\n${message}`));
  return new Promise((resolve) => {
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
      { text: action, style: 'destructive', onPress: () => resolve(true) },
    ]);
  });
}

export const styles = StyleSheet.create({
  screen: { flex: 1 },
  scroll: { paddingBottom: 120 },
  column: {
    flex: 1,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
    padding: Spacing.three,
    gap: Spacing.three,
  },
  heading: { fontFamily: Fonts.serif, fontSize: 30, lineHeight: 36, fontWeight: '600' },
  label: { fontSize: 13, fontWeight: '600', letterSpacing: 0.6, textTransform: 'uppercase' },
  body: { fontSize: 17, lineHeight: 24 },
  detail: { fontSize: 14, lineHeight: 20 },
  card: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, padding: Spacing.three, gap: Spacing.two },
  button: { minHeight: 48, borderRadius: 12, paddingHorizontal: Spacing.three, alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontSize: 17, fontWeight: '600' },
  dim: { opacity: 0.6 },
  field: { gap: Spacing.one },
  // 16px or more keeps iPhone Safari from zooming the page when a field is tapped.
  input: { minHeight: 48, borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10, fontSize: 17 },
  multiline: { minHeight: 120, textAlignVertical: 'top' },
  chip: { minHeight: 40, borderRadius: 20, borderWidth: 1, paddingHorizontal: Spacing.three, justifyContent: 'center' },
  chipText: { fontSize: 15, fontWeight: '500', textTransform: 'capitalize' },
  check: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48, paddingVertical: 6 },
  box: { width: 26, height: 26, borderRadius: 8, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  tick: { fontSize: 16, fontWeight: '700', lineHeight: 20 },
  struck: { textDecorationLine: 'line-through' },
  grow: { flex: 1 },
  stack: { gap: Spacing.two },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.two },
  loading: { marginTop: Spacing.five },
});
