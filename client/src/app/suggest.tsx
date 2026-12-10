import { useState } from 'react';
import { View } from 'react-native';

import { Body, Button, Card, Chip, Field, Label, Notice, Screen, styles as ui } from '@/components/ui';
import { api, formatIngredient, SLOTS, type Idea, type Slot } from '@/lib/api';
import { dayName, weekDates, weekLabel } from '@/lib/dates';
import { leave } from '@/lib/nav';
import { useSession } from '@/lib/session';

// Where the person put an idea. An idea with no day is left out.
type Place = { date: string | null; slot: Slot };

export default function SuggestScreen() {
  const { week, weekStartsOn, user } = useSession();
  const [onHand, setOnHand] = useState('');
  const [ideas, setIdeas] = useState<Idea[] | null>(null);
  const [places, setPlaces] = useState<Place[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function suggest() {
    setBusy(true);
    setProblem(null);
    try {
      const result = await api<{ ideas: Idea[] }>('POST', `/weeks/${week}/suggest`, { on_hand: onHand });
      setIdeas(result.ideas);
      setPlaces(result.ideas.map(() => ({ date: null, slot: 'dinner' })));
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  const place = (index: number, change: Partial<Place>) => setPlaces(places.map((p, i) => (i === index ? { ...p, ...change } : p)));
  // A recipe the household already keeps is placed by its id, with what is on hand for it.
  const placed = (ideas ?? []).flatMap((idea, i): object[] => {
    const { date, slot } = places[i] ?? {};
    if (!date) return [];
    if (idea.recipe_id == null) return [{ ...idea, date, slot }];
    return [{ date, slot, recipe_id: idea.recipe_id, have: idea.ingredients.filter((row) => row.on_hand).map((row) => row.name) }];
  });

  async function accept() {
    setBusy(true);
    setProblem(null);
    try {
      await api('POST', '/plan/accept', { week, meals: placed });
      leave('/');
    } catch (err) {
      setProblem((err as Error).message);
      setBusy(false);
    }
  }

  if (ideas) {
    return (
      <Screen>
        {ideas.length === 0 ? (
          <Notice text="Nothing there makes a meal yet. Add a few more things you have and ask again." />
        ) : (
          <Body muted>
            Pick a day for the ones you want in {weekLabel(week, weekStartsOn).toLowerCase()}. New ones are saved as recipes, and only what you still need
            goes on the grocery list.
          </Body>
        )}
        {ideas.map((idea, i) => {
          const have = idea.ingredients.filter((row) => row.on_hand);
          const need = idea.ingredients.filter((row) => !row.on_hand);
          return (
            <Card key={`${i} ${idea.title}`}>
              <Body>{idea.title}</Body>
              {idea.recipe_id != null && <Body muted>One of your recipes</Body>}
              {idea.ingredients.length > 0 && (
                <>
                  <Body muted>Uses: {have.map((row) => row.name).join(', ') || 'nothing you listed'}</Body>
                  <Body muted>{need.length > 0 ? `To buy: ${need.map(formatIngredient).join(', ')}` : 'Nothing to buy'}</Body>
                </>
              )}
              <Label>Day</Label>
              <View style={ui.wrap}>
                {weekDates(week).map((date) => (
                  <Chip
                    key={date}
                    title={dayName(date).slice(0, 3)}
                    selected={places[i]?.date === date}
                    onPress={() => place(i, { date: places[i]?.date === date ? null : date })}
                  />
                ))}
              </View>
              {places[i]?.date != null && (
                <View style={ui.wrap}>
                  {SLOTS.map((slot) => (
                    <Chip key={slot} title={slot} selected={places[i].slot === slot} onPress={() => place(i, { slot })} />
                  ))}
                </View>
              )}
            </Card>
          );
        })}
        <Notice text={problem} danger />
        {ideas.length > 0 && (
          <Button title={`Add ${placed.length} to the plan`} busy={busy} disabled={placed.length === 0} onPress={accept} />
        )}
        <Button title="Start over" kind="quiet" onPress={() => {
            setIdeas(null);
            setProblem(null);
          }}
        />
      </Screen>
    );
  }

  return (
    <Screen>
      <Body muted>List the food you already have. You get back only the meals it can make, your own recipes first where they fit, with what each would still need.</Body>
      <Field
        label="What do you have?"
        placeholder={'Frozen pizza\nChicken thighs, rice\nHalf a bag of spinach'}
        value={onHand}
        onChangeText={setOnHand}
        maxLength={2000}
        multiline
        autoFocus
      />
      {!user?.email_verified && <Notice text="Confirm your email address first (see the Account tab)." />}
      <Notice text={problem} danger />
      <Button title="What can I make?" busy={busy} disabled={!onHand.trim() || !user?.email_verified} onPress={suggest} />
      {busy && <Body muted>Working out what you can make. This can take a little while.</Body>}
    </Screen>
  );
}
