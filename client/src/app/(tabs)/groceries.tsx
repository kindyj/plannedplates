import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { OrdersView } from '@/components/orders';
import { MoreButton, RepeatChoices, StapleRow, type StapleChange } from '@/components/staples';
import { Body, Button, Card, Check, Chip, confirm, Heading, Label, Loading, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { useTheme } from '@/hooks/use-theme';
import { api, formatIngredient, SECTIONS, type Every, type GroceryExtra, type GroceryItem, type Staple } from '@/lib/api';
import { weekLabel } from '@/lib/dates';
import { useSession } from '@/lib/session';

type List = { items: GroceryItem[]; extras: GroceryExtra[]; staples: Staple[] };

export default function GroceriesScreen() {
  const theme = useTheme();
  const { user, week, weekStartsOn, refresh } = useSession();
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [view, setView] = useState<'list' | 'orders'>('list');
  // The row whose choices are showing: `extra:` or `staple:` and its id.
  const [open, setOpen] = useState<string | null>(null);
  const toggleOpen = (row: string) => setOpen((current) => (current === row ? null : row));
  const { data, setData, error, reload, discard } = useLoad(useCallback(() => api<List>('GET', `/weeks/${week}/grocery`), [week]));
  // Changes of this device that the server has not answered yet.
  const saving = useRef(0);
  const shared = user?.shared ?? false;

  // Someone else may be ticking the same list in the shop: while the list is
  // on screen it is read again every few seconds.
  // Someone may have joined since this device last asked: when the tab is
  // opened, and when the app comes back to the front.
  useFocusEffect(
    useCallback(() => {
      const ask = () => refresh().catch(() => {});
      ask();
      const listener = AppState.addEventListener('change', (state) => {
        if (state === 'active') ask();
      });
      return () => listener.remove();
    }, [refresh]),
  );

  useFocusEffect(
    useCallback(() => {
      if (!shared || view !== 'list') return;
      const timer = setInterval(() => {
        if (saving.current === 0 && AppState.currentState === 'active') reload();
      }, 5000);
      return () => clearInterval(timer);
    }, [shared, view, reload]),
  );

  // The tick shows at once; the list is read again only if saving it failed.
  function save(next: List, request: Promise<unknown>) {
    // A read already on its way would put back what this change replaces.
    discard();
    setData(next);
    saving.current += 1;
    request
      .catch((err) => {
        setProblem(err.message);
        reload();
      })
      .finally(() => {
        saving.current -= 1;
      });
  }

  function toggleItem(item: GroceryItem) {
    if (!data) return;
    const items = data.items.map((i) => (i.key === item.key ? { ...i, checked: !i.checked } : i));
    save({ ...data, items }, api('PUT', `/weeks/${week}/grocery/check`, { key: item.key, checked: !item.checked }));
  }

  function toggleExtra(extra: GroceryExtra) {
    if (!data) return;
    const extras = data.extras.map((e) => (e.id === extra.id ? { ...e, checked: !e.checked } : e));
    save({ ...data, extras }, api('PUT', `/grocery/extras/${extra.id}`, { checked: !extra.checked }));
  }

  function removeExtra(extra: GroceryExtra) {
    if (!data) return;
    save({ ...data, extras: data.extras.filter((e) => e.id !== extra.id) }, api('DELETE', `/grocery/extras/${extra.id}`));
  }

  async function addExtra() {
    const text = name.trim();
    if (!text || !data) return;
    setName('');
    saving.current += 1;
    try {
      const { extra } = await api<{ extra: GroceryExtra }>('POST', `/weeks/${week}/grocery/extras`, { name: text });
      // A read from before the item was added would leave it out; one that already has it is kept.
      discard();
      setData((list) => (list && !list.extras.some((e) => e.id === extra.id) ? { ...list, extras: [...list.extras, extra] } : list));
    } catch (err) {
      setProblem((err as Error).message);
    }
    saving.current -= 1;
  }

  // The item becomes the staple's line this week, with its tick.
  async function makeStaple(extra: GroceryExtra, every: Every) {
    setOpen(null);
    saving.current += 1;
    try {
      const { staple } = await api<{ staple: Staple }>('POST', `/weeks/${week}/staples`, { extra_id: extra.id, every });
      // A read from before the change would show the item and not the staple.
      discard();
      setData(
        (list) =>
          list && {
            ...list,
            extras: list.extras.filter((e) => e.id !== extra.id),
            staples: [...list.staples.filter((s) => s.id !== staple.id), staple],
          },
      );
    } catch (err) {
      setProblem((err as Error).message);
    }
    saving.current -= 1;
  }

  function changeStaple(staple: Staple, change: StapleChange) {
    if (!data) return;
    const staples = data.staples.map((s) => (s.id === staple.id ? { ...s, ...change } : s));
    save({ ...data, staples }, api('PUT', `/weeks/${week}/staples/${staple.id}`, change));
  }

  async function removeStaple(staple: Staple) {
    const label = formatIngredient(staple);
    const sure = await confirm(`Stop buying ${label}?`, 'It no longer comes back on the list. A week where it was ticked off or ordered keeps it.', 'Remove');
    if (!sure) return;
    setOpen(null);
    discard();
    setData((list) => list && { ...list, staples: list.staples.filter((s) => s.id !== staple.id) });
    saving.current += 1;
    try {
      await api('DELETE', `/staples/${staple.id}`);
    } catch (err) {
      setProblem((err as Error).message);
    }
    saving.current -= 1;
    // Ticked off or ordered this week, it is back as an item added to the list.
    reload();
  }

  const left = data ? [...data.items, ...data.extras, ...data.staples.filter((s) => !s.skipped)].filter((i) => !i.checked).length : 0;

  return (
    <Screen>
      <View>
        <Heading>Groceries</Heading>
        <Body muted>
          {weekLabel(week, weekStartsOn)}
          {data ? ` · ${left} left to get` : ''}
        </Body>
      </View>
      <View style={ui.wrap}>
        <Chip title="List" selected={view === 'list'} onPress={() => setView('list')} />
        <Chip title="Orders" selected={view === 'orders'} onPress={() => setView('orders')} />
      </View>
      {view === 'orders' && <OrdersView week={week} />}
      {view === 'list' && <Notice text={problem ?? error} danger />}
      {view === 'list' && data === null && !error && <Loading />}

      {view === 'list' && data?.items.length === 0 && (
        <Card>
          <Body>Nothing from this week’s meals yet.</Body>
          <Body muted>Plan a recipe this week and its ingredients appear here, added up.</Body>
        </Card>
      )}

      {view === 'list' &&
        data &&
        SECTIONS.map((section) => {
          const items = data.items.filter((i) => i.section === section);
          const staples = data.staples.filter((s) => s.section === section);
          if (items.length === 0 && staples.length === 0) return null;
          return (
            <Card key={section}>
              <Label>{section}</Label>
              {items.map((item) => (
                <Check
                  key={item.key}
                  label={formatIngredient(item)}
                  detail={item.recipes.join(', ')}
                  checked={item.checked}
                  strike
                  onPress={() => toggleItem(item)}
                />
              ))}
              {staples.map((staple) => (
                <StapleRow
                  key={staple.id}
                  staple={staple}
                  open={open === `staple:${staple.id}`}
                  onOpen={() => toggleOpen(`staple:${staple.id}`)}
                  onChange={(change) => changeStaple(staple, change)}
                  onRemove={() => removeStaple(staple)}
                />
              ))}
            </Card>
          );
        })}

      {view === 'list' && data && (
        <Card>
          <Label>Also on the list</Label>
          {data.extras.map((extra) => (
            <View key={extra.id}>
              <View style={ui.row}>
                <View style={ui.grow}>
                  <Check label={extra.name} checked={extra.checked} strike onPress={() => toggleExtra(extra)} />
                </View>
                <MoreButton label={`Buy ${extra.name} again`} open={open === `extra:${extra.id}`} onPress={() => toggleOpen(`extra:${extra.id}`)} />
                <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${extra.name}`} hitSlop={12} onPress={() => removeExtra(extra)}>
                  <Text style={[styles.remove, { color: theme.muted }]}>×</Text>
                </Pressable>
              </View>
              {open === `extra:${extra.id}` && <RepeatChoices onPick={(every) => makeStaple(extra, every)} />}
            </View>
          ))}
          <View style={ui.row}>
            <TextInput
              accessibilityLabel="Add an item"
              placeholder="Add an item"
              placeholderTextColor={theme.muted}
              value={name}
              onChangeText={setName}
              onSubmitEditing={addExtra}
              returnKeyType="done"
              maxLength={120}
              style={[ui.input, ui.grow, { color: theme.text, backgroundColor: theme.background, borderColor: theme.line }]}
            />
            <Button title="Add" kind="quiet" onPress={addExtra} disabled={!name.trim()} />
          </View>
        </Card>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  remove: { fontSize: 28, lineHeight: 30, paddingHorizontal: 4 },
});
