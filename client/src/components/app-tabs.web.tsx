import { TabList, Tabs, TabSlot, TabTrigger, type TabTriggerSlotProps } from 'expo-router/ui';
import type { ComponentProps } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { MaxContentWidth } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

// A bottom bar within thumb's reach, as a phone app has.
export default function AppTabs() {
  const theme = useTheme();
  return (
    <Tabs>
      <TabSlot style={styles.slot} />
      <TabList asChild>
        {/* One style object, not an array: `asChild` merges styles by spreading them. */}
        <View style={{ ...styles.bar, backgroundColor: theme.card, borderTopColor: theme.line }}>
          <TabTrigger name="index" href="/" asChild>
            <TabButton icon="🗓">Plan</TabButton>
          </TabTrigger>
          <TabTrigger name="recipes" href="/recipes" asChild>
            <TabButton icon="📖">Recipes</TabButton>
          </TabTrigger>
          <TabTrigger name="groceries" href="/groceries" asChild>
            <TabButton icon="🛒">Groceries</TabButton>
          </TabTrigger>
          <TabTrigger name="account" href="/account" asChild>
            <TabButton icon="👤">Account</TabButton>
          </TabTrigger>
        </View>
      </TabList>
    </Tabs>
  );
}

type TabButtonProps = Omit<TabTriggerSlotProps, 'ref'> & Pick<ComponentProps<typeof Pressable>, 'ref'> & { icon: string };

function TabButton({ children, isFocused, icon, ...props }: TabButtonProps) {
  const theme = useTheme();
  return (
    <Pressable {...props} accessibilityRole="tab" accessibilityState={{ selected: isFocused }} style={styles.button}>
      <Text style={[styles.icon, !isFocused && styles.faded]}>{icon}</Text>
      <Text style={[styles.label, { color: isFocused ? theme.accent : theme.muted }]}>{children}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  slot: { flex: 1 },
  bar: {
    flexDirection: 'row',
    justifyContent: 'center',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingBottom: 'env(safe-area-inset-bottom)' as unknown as number,
  },
  button: { flex: 1, maxWidth: MaxContentWidth / 4, minHeight: 56, alignItems: 'center', justifyContent: 'center', gap: 2 },
  icon: { fontSize: 20 },
  faded: { opacity: 0.55 },
  label: { fontSize: 12, fontWeight: '600' },
});
