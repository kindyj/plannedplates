import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Button, Check, Chip, Label, styles as ui } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { formatIngredient, SECTIONS, type Every, type Staple } from '@/lib/api';

const RHYTHMS: { every: Every; label: string }[] = [
  { every: 1, label: 'Every week' },
  { every: 2, label: 'Every 2 weeks' },
  { every: 4, label: 'Every 4 weeks' },
];

export type StapleChange = Partial<Pick<Staple, 'checked' | 'skipped' | 'every' | 'section'>>;

// Opens and closes a row's choices.
export function MoreButton({ label, open, onPress }: { label: string; open: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }} hitSlop={12} onPress={onPress}>
      <Text style={[styles.more, { color: theme.muted }]}>⋯</Text>
    </Pressable>
  );
}

// The choices that make an item added to the list a staple.
export function RepeatChoices({ onPick }: { onPick: (every: Every) => void }) {
  return (
    <View style={[ui.stack, styles.choices]}>
      <Label>Buy it again</Label>
      <View style={ui.wrap}>
        {RHYTHMS.map(({ every, label }) => (
          <Button key={every} kind="quiet" title={every === 1 ? 'Buy every week' : label} onPress={() => onPick(every)} />
        ))}
      </View>
    </View>
  );
}

type StapleRowProps = {
  staple: Staple;
  open: boolean;
  onOpen: () => void;
  onChange: (change: StapleChange) => void;
  onRemove: () => void;
};

// A staple on the week's list, ticked off like any item. Its choices are how
// often it comes back, its section, skipping it this week and removing it.
export function StapleRow({ staple, open, onOpen, onChange, onRemove }: StapleRowProps) {
  const theme = useTheme();
  const label = formatIngredient(staple);
  const rhythm = RHYTHMS.find((r) => r.every === staple.every)?.label;
  return (
    <View style={ui.stack}>
      <View style={ui.row}>
        <View style={ui.grow}>
          {staple.skipped ? (
            <View style={styles.skipped}>
              <Text style={[ui.body, { color: theme.muted }]}>{label}</Text>
              <Text style={[ui.detail, { color: theme.muted }]}>Skipped this week</Text>
            </View>
          ) : (
            <Check label={label} detail={rhythm} checked={staple.checked} strike onPress={() => onChange({ checked: !staple.checked })} />
          )}
        </View>
        <MoreButton label={`Change ${label}`} open={open} onPress={onOpen} />
      </View>
      {open && (
        <View style={[ui.stack, styles.choices]}>
          <Label>How often</Label>
          <View style={ui.wrap}>
            {RHYTHMS.map(({ every, label: title }) => (
              <Chip key={every} title={title} selected={staple.every === every} onPress={() => onChange({ every })} />
            ))}
          </View>
          <Label>Section</Label>
          <View style={ui.wrap}>
            {SECTIONS.map((section) => (
              <Chip key={section} title={section} selected={staple.section === section} onPress={() => onChange({ section })} />
            ))}
          </View>
          <View style={ui.wrap}>
            <Button title={staple.skipped ? 'Buy this week' : 'Skip this week'} kind="quiet" onPress={() => onChange({ skipped: !staple.skipped })} />
            <Button title="Remove" kind="danger" onPress={onRemove} />
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  more: { fontSize: 24, lineHeight: 30, paddingHorizontal: 6 },
  // Lined up with the label of a row that has a tick box.
  choices: { paddingLeft: 38, paddingBottom: 8 },
  skipped: { minHeight: 48, justifyContent: 'center', paddingLeft: 38, paddingVertical: 6 },
});
