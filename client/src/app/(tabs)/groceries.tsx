import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { OrdersView } from '@/components/orders';
import { Body, Button, Card, Check, Chip, Heading, Label, Loading, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { useTheme } from '@/hooks/use-theme';
import { api, formatIngredient, SECTIONS, type GroceryExtra, type GroceryItem } from '@/lib/api';
import { weekLabel } from '@/lib/dates';
import { useSession } from '@/lib/session';

type List = { items: GroceryItem[]; extras: GroceryExtra[] };

export default function GroceriesScreen() {
  const theme = useTheme();
  const { user, week, weekStartsOn, refresh } = useSession();
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [view, setView] = useState<'list' | 'orders'>('list');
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

  const left = data ? [...data.items, ...data.extras].filter((i) => !i.checked).length : 0;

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
          if (items.length === 0) return null;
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
            </Card>
          );
        })}

      {view === 'list' && data && (
        <Card>
          <Label>Also on the list</Label>
          {data.extras.map((extra) => (
            <View key={extra.id} style={ui.row}>
              <View style={ui.grow}>
                <Check label={extra.name} checked={extra.checked} strike onPress={() => toggleExtra(extra)} />
              </View>
              <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${extra.name}`} hitSlop={12} onPress={() => removeExtra(extra)}>
                <Text style={[styles.remove, { color: theme.muted }]}>×</Text>
              </Pressable>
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
