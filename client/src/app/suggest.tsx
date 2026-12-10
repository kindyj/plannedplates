import { useCallback, useState } from 'react';
import { View } from 'react-native';

import { Body, Button, Card, Check, Chip, Field, Label, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { api, formatIngredient, SLOTS, type Entry, type Slot, type SuggestedMeal } from '@/lib/api';
import { dayName, weekDates, weekLabel } from '@/lib/dates';
import { leave } from '@/lib/nav';
import { useSession } from '@/lib/session';

const MOST_AT_ONCE = 14;

export default function SuggestScreen() {
  const { week, user } = useSession();
  const [slots, setSlots] = useState<Slot[]>(['dinner']);
  const [preferences, setPreferences] = useState('');
  const [meals, setMeals] = useState<SuggestedMeal[] | null>(null);
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { data } = useLoad(useCallback(() => api<{ entries: Entry[] }>('GET', `/weeks/${week}`), [week]));

  // Only the slots with nothing planned are filled.
  const open = weekDates(week).flatMap((date) =>
    slots
      .filter((slot) => !data?.entries.some((e) => e.date === date && e.slot === slot))
      .map((slot) => ({ date, slot })),
  );

  function toggleSlot(slot: Slot) {
    setSlots(slots.includes(slot) ? slots.filter((s) => s !== slot) : [...slots, slot]);
  }

  async function suggest() {
    setBusy(true);
    setProblem(null);
    try {
      const result = await api<{ meals: SuggestedMeal[] }>('POST', `/weeks/${week}/suggest`, {
        slots: open.slice(0, MOST_AT_ONCE),
        preferences,
      });
      setMeals(result.meals);
      setChosen(new Set(result.meals.map((_, i) => i)));
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  async function accept() {
    if (!meals) return;
    setBusy(true);
    setProblem(null);
    try {
      await api('POST', '/plan/accept', { meals: meals.filter((_, i) => chosen.has(i)) });
      leave('/');
    } catch (err) {
      setProblem((err as Error).message);
      setBusy(false);
    }
  }

  function toggleMeal(index: number) {
    const next = new Set(chosen);
    if (!next.delete(index)) next.add(index);
    setChosen(next);
  }

  if (meals) {
    return (
      <Screen>
        <Body muted>Untick anything you do not want. The rest are saved as recipes and added to {weekLabel(week).toLowerCase()}.</Body>
        {meals.map((meal, i) => (
          <Card key={`${meal.date} ${meal.slot}`}>
            <Label>
              {dayName(meal.date)} · {meal.slot}
            </Label>
            <Check label={meal.title} detail={`Serves ${meal.servings}`} checked={chosen.has(i)} onPress={() => toggleMeal(i)} />
            <Body muted>{meal.ingredients.map(formatIngredient).join(', ')}</Body>
          </Card>
        ))}
        <Notice text={problem} danger />
        <Button title={`Add ${chosen.size} to the plan`} busy={busy} disabled={chosen.size === 0} onPress={accept} />
        <Button title="Start over" kind="quiet" onPress={() => setMeals(null)} />
      </Screen>
    );
  }

  return (
    <Screen>
      <Body muted>Fill the empty meals in {weekLabel(week).toLowerCase()}. Meals already planned stay as they are.</Body>
      <View style={ui.wrap}>
        {SLOTS.map((slot) => (
          <Chip key={slot} title={slot} selected={slots.includes(slot)} onPress={() => toggleSlot(slot)} />
        ))}
      </View>
      <Field
        label="Anything to keep in mind?"
        placeholder="Vegetarian on weekdays, no mushrooms, quick dinners, two kids…"
        value={preferences}
        onChangeText={setPreferences}
        maxLength={1000}
        multiline
      />
      {!user?.email_verified && <Notice text="Confirm your email address first (see the Account tab)." />}
      {open.length > MOST_AT_ONCE && <Notice text={`The first ${MOST_AT_ONCE} empty meals are filled. Ask again for the rest.`} />}
      {data && open.length === 0 && <Notice text="Every meal you picked is already planned this week." />}
      <Notice text={problem} danger />
      <Button
        title={`Suggest ${Math.min(open.length, MOST_AT_ONCE)} meals`}
        busy={busy}
        disabled={open.length === 0 || !user?.email_verified}
        onPress={suggest}
      />
      {busy && <Body muted>Planning your meals. This can take a little while.</Body>}
    </Screen>
  );
}
