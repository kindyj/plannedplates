import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { Body, Button, Card, Chip, Field, Label, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { api, SLOTS, type RecipeSummary, type Slot } from '@/lib/api';
import { dayName, shortDate } from '@/lib/dates';
import { leave } from '@/lib/nav';

const loadRecipes = () => api<{ recipes: RecipeSummary[] }>('GET', '/recipes');

export default function AddMealScreen() {
  const { date } = useLocalSearchParams<{ date: string }>();
  const [slot, setSlot] = useState<Slot>('dinner');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { data } = useLoad(loadRecipes);

  const words = title.trim().toLowerCase();
  const matches = (data?.recipes ?? []).filter((r) => r.title.toLowerCase().includes(words)).slice(0, 30);

  async function add(meal: { recipe_id: number } | { title: string }) {
    setBusy(true);
    setProblem(null);
    try {
      await api('POST', '/plan', { date, slot, ...meal });
      leave('/');
    } catch (err) {
      setProblem((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Screen>
      <Body muted>
        {dayName(date)}, {shortDate(date)}
      </Body>
      <View style={ui.wrap}>
        {SLOTS.map((s) => (
          <Chip key={s} title={s} selected={s === slot} onPress={() => setSlot(s)} />
        ))}
      </View>
      <Field
        label="What are you having?"
        placeholder="Type a meal, or pick a recipe below"
        value={title}
        onChangeText={setTitle}
        maxLength={120}
        autoFocus
        returnKeyType="done"
        onSubmitEditing={() => words && add({ title: title.trim() })}
      />
      <Button title={words ? `Add “${title.trim()}”` : 'Add'} busy={busy} disabled={!words} onPress={() => add({ title: title.trim() })} />
      <Notice text={problem} danger />

      {matches.length > 0 && (
        <Card>
          <Label>Your recipes</Label>
          {matches.map((recipe) => (
            <Pressable
              key={recipe.id}
              accessibilityRole="button"
              disabled={busy}
              onPress={() => add({ recipe_id: recipe.id })}
              style={ui.check}>
              <Body>
                {recipe.favorite ? '★ ' : ''}
                {recipe.title}
              </Body>
            </Pressable>
          ))}
        </Card>
      )}
    </Screen>
  );
}
