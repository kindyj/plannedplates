import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { Body, Button, Card, Chip, Field, Label, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { api, SLOTS, type PastTitle, type RecipeSummary, type Role, type Slot } from '@/lib/api';
import { dayName, shortDate } from '@/lib/dates';
import { leave } from '@/lib/nav';

const loadRecipes = () => api<{ recipes: RecipeSummary[] }>('GET', '/recipes');
const loadTitles = () => api<{ titles: PastTitle[] }>('GET', '/plan/titles');

// What is in a picker: the words typed, and the recipe picked if there is one.
type Picked = { text: string; recipeId: number | null };
const NOTHING: Picked = { text: '', recipeId: null };

function mealOf(picked: Picked) {
  if (picked.recipeId != null) return { recipe_id: picked.recipeId };
  const title = picked.text.trim();
  return title ? { title } : null;
}

// A real day as YYYY-MM-DD, judged as the server judges it (server/dates.js).
// An address can hold anything, including nothing or the same name twice.
function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  const year = Number(value.slice(0, 4));
  return !Number.isNaN(time) && year >= 2000 && year <= 2100 && new Date(time).toISOString().slice(0, 10) === value;
}

// Without a day there is nothing to add to, so the week plan is shown instead.
export default function AddMealScreen() {
  const { date } = useLocalSearchParams();
  return isDay(date) ? <AddMeal date={date} /> : <Redirect href="/" />;
}

function AddMeal({ date }: { date: string }) {
  const [slot, setSlot] = useState<Slot>('dinner');
  const [main, setMain] = useState(NOTHING);
  const [side, setSide] = useState(NOTHING);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const recipes = useLoad(loadRecipes).data?.recipes ?? [];
  const titles = useLoad(loadTitles).data?.titles ?? [];

  const mainMeal = mealOf(main);
  const sideMeal = slot === 'dinner' ? mealOf(side) : null;

  async function add() {
    if (!mainMeal) return;
    setBusy(true);
    setProblem(null);
    try {
      // One request, so a dinner is never saved without the side picked with it.
      await api('POST', '/plan', { date, slot, ...mainMeal, ...(sideMeal && { side: sideMeal }) });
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

      <MealPicker
        label="What are you having?"
        placeholder="Type a meal, or pick one below"
        role="main"
        picked={main}
        onPick={setMain}
        recipes={recipes}
        titles={titles}
        autoFocus
        onSubmit={add}
      />
      {slot === 'dinner' && (
        <MealPicker
          label="Side (optional)"
          placeholder="Salad, garlic bread…"
          role="side"
          picked={side}
          onPick={setSide}
          recipes={recipes}
          titles={titles}
          onSubmit={add}
        />
      )}

      <Button title={sideMeal ? 'Add dinner and side' : 'Add'} busy={busy} disabled={!mainMeal} onPress={add} />
      <Notice text={problem} danger />
    </Screen>
  );
}

type PickerProps = {
  label: string;
  placeholder: string;
  role: Role;
  picked: Picked;
  onPick: (picked: Picked) => void;
  recipes: RecipeSummary[];
  titles: PastTitle[];
  autoFocus?: boolean;
  onSubmit: () => void;
};

// A text field with the household's earlier names and recipes offered under
// it. Tapping one fills the field; typing again lets go of a picked recipe.
function MealPicker({ label, placeholder, role, picked, onPick, recipes, titles, autoFocus, onSubmit }: PickerProps) {
  const words = picked.text.trim().toLowerCase();
  const settled = picked.recipeId != null;
  // The main dish lists every recipe before anything is typed. A side waits
  // for a letter, so the screen is not two long lists.
  const showRecipes = !settled && (role === 'main' || words !== '');
  const before = settled
    ? []
    : titles.filter((t) => t.role === role && t.title.toLowerCase().includes(words) && t.title.toLowerCase() !== words).slice(0, 6);
  const matches = showRecipes ? recipes.filter((r) => r.title.toLowerCase().includes(words)).slice(0, role === 'main' ? 30 : 8) : [];

  return (
    <View style={ui.stack}>
      <Field
        label={label}
        placeholder={placeholder}
        value={picked.text}
        onChangeText={(text) => onPick({ text, recipeId: null })}
        maxLength={120}
        autoFocus={autoFocus}
        returnKeyType="done"
        onSubmitEditing={onSubmit}
      />
      {settled && <Body muted>One of your recipes: its ingredients go on the grocery list.</Body>}
      {(before.length > 0 || matches.length > 0) && (
        <Card>
          {before.length > 0 && <Label>Had before</Label>}
          {before.map((t) => (
            <Pressable key={t.title} accessibilityRole="button" onPress={() => onPick({ text: t.title, recipeId: null })} style={ui.check}>
              <Body>{t.title}</Body>
            </Pressable>
          ))}
          {matches.length > 0 && <Label>Your recipes</Label>}
          {matches.map((recipe) => (
            <Pressable
              key={recipe.id}
              accessibilityRole="button"
              onPress={() => onPick({ text: recipe.title, recipeId: recipe.id })}
              style={ui.check}>
              <Body>
                {recipe.favorite ? '★ ' : ''}
                {recipe.title}
              </Body>
            </Pressable>
          ))}
        </Card>
      )}
    </View>
  );
}
