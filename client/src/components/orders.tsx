import { useCallback, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Body, Button, Card, Chip, Field, Label, Loading, Notice, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { useTheme } from '@/hooks/use-theme';
import { api, type OrderItem, type Orders } from '@/lib/api';
import { dayName } from '@/lib/dates';
import { useSession } from '@/lib/session';

const dollars = (amount: number) => `$${amount.toFixed(2)}`;
const daysOf = (days: string[]) => days.map((day) => dayName(day).slice(0, 3)).join(', ');

// The week's list split into orders that each reach the delivery minimum.
export function OrdersView({ week }: { week: string }) {
  const { user } = useSession();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const { data, error, reload } = useLoad(useCallback(() => api<Orders>('GET', `/weeks/${week}/orders`), [week]));

  async function run(request: () => Promise<unknown>) {
    setBusy(true);
    setProblem(null);
    try {
      await request();
      await reload();
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  const place = (items: OrderItem[], placed: boolean) =>
    run(() => api('PUT', `/weeks/${week}/orders/placed`, { keys: items.flatMap((item) => item.keys), placed }));

  if (data === null) return error ? <Notice text={error} danger /> : <Loading />;

  // An order made only of lines a placed order holds has nothing left to place.
  const toPlace = data.orders.filter((order) => order.items.some((item) => !item.covered));
  const held = data.orders.flatMap((order) => (order.items.some((item) => !item.covered) ? [] : order.items));
  const nothing = data.orders.length === 0 && data.ordered.length === 0;
  return (
    <>
      <Notice text={problem ?? error} danger />
      {nothing && (
        <Card>
          <Body>Nothing to order yet.</Body>
          <Body muted>Plan meals or add items to the list, and they are split into orders here.</Body>
        </Card>
      )}

      {data.unknown > 0 && (
        <Card>
          <Body>
            {data.unknown} {data.unknown === 1 ? 'item has' : 'items have'} no price yet.
          </Body>
          <Body muted>Prices are estimates. Tap any item to put in what you actually pay; your price is kept.</Body>
          {!user?.email_verified && <Notice text="Confirm your email address first (see the Account tab)." />}
          <Button
            title="Estimate prices"
            busy={busy}
            disabled={!user?.email_verified}
            onPress={() => run(() => api('POST', `/weeks/${week}/orders/estimate`))}
          />
        </Card>
      )}

      {toPlace.map((order, index) => (
        <Card key={order.items[0].key}>
          <View>
            <Label>
              Order {index + 1} · about {dollars(order.total)}
            </Label>
            {order.days.length > 0 && <Body muted>Food for {daysOf(order.days)}</Body>}
          </View>
          {order.short && <Notice text={`Under the ${dollars(data.minimum)} needed for free delivery.`} />}
          {order.items.map((item) =>
            item.covered ? (
              <HeldRow key={item.key} item={item} />
            ) : (
              <ItemRow
                // A new price or kind from the server starts the editor afresh.
                key={`${item.key} ${item.price} ${item.kind}`}
                item={item}
                open={editing === item.key}
                onOpen={() => setEditing(editing === item.key ? null : item.key)}
                onSave={(change) => {
                  setEditing(null);
                  return run(() => api('PUT', '/items/fact', { name: item.name, ...change }));
                }}
              />
            ),
          )}
          <Button title="Mark as ordered" kind="quiet" busy={busy} onPress={() => place(order.items, true)} />
        </Card>
      ))}

      {held.length > 0 && (
        <Card>
          <Label>Already ordered</Label>
          {held.map((item) => (
            <HeldRow key={item.key} item={item} />
          ))}
        </Card>
      )}

      {data.ordered.length > 0 && (
        <Card>
          <Label>Ordered</Label>
          {data.ordered.map((item) => (
            <View key={item.key} style={ui.between}>
              <Body muted>{item.label}</Body>
              <Body muted>{item.price == null ? '' : dollars(item.price)}</Body>
            </View>
          ))}
          <Button title="Move these back" kind="quiet" busy={busy} onPress={() => place(data.ordered, false)} />
        </Card>
      )}
    </>
  );
}

// A line an order already placed holds: shown with no price, as it adds nothing to its order.
function HeldRow({ item }: { item: OrderItem }) {
  return (
    <View style={ui.between}>
      <Body muted>{item.label}</Body>
      <Body muted>already ordered</Body>
    </View>
  );
}

type Change = { price?: number; kind?: 'food' | 'household' };

function ItemRow({ item, open, onOpen, onSave }: { item: OrderItem; open: boolean; onOpen: () => void; onSave: (change: Change) => void }) {
  const theme = useTheme();
  const [price, setPrice] = useState(item.price == null ? '' : item.price.toFixed(2));
  const [kind, setKind] = useState(item.kind);
  // A comma is how a price is typed on some keyboards.
  const amount = Number(price.replace(',', '.'));
  const changedPrice = price.trim() !== '' && amount !== item.price;
  const valid = (price.trim() === '' || (Number.isFinite(amount) && amount > 0 && amount <= 1000)) && (changedPrice || kind !== item.kind);

  return (
    <View>
      <Pressable accessibilityRole="button" accessibilityLabel={`Change ${item.label}`} onPress={onOpen} style={[ui.between, styles.row]}>
        <View style={ui.grow}>
          <Text style={[ui.body, { color: theme.text }]}>{item.label}</Text>
          {item.kind === 'household' && <Text style={[ui.detail, { color: theme.muted }]}>Household</Text>}
        </View>
        <Text style={[ui.body, { color: item.price_set ? theme.text : theme.muted }]}>
          {item.price == null ? 'no price' : `${item.price_set ? '' : '~'}${dollars(item.price)}`}
        </Text>
      </Pressable>
      {open && (
        <View style={ui.stack}>
          <Field label="What you pay" value={price} onChangeText={setPrice} keyboardType="decimal-pad" placeholder="4.99" maxLength={7} />
          <View style={ui.wrap}>
            <Chip title="Food" selected={kind === 'food'} onPress={() => setKind('food')} />
            <Chip title="Household" selected={kind === 'household'} onPress={() => setKind('household')} />
          </View>
          <Button title="Save" kind="quiet" disabled={!valid} onPress={() => onSave({ ...(changedPrice && { price: amount }), ...(kind !== item.kind && { kind }) })} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { minHeight: 44, paddingVertical: 4 },
});
