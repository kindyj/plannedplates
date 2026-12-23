import { useCallback, useState } from 'react';
import { View } from 'react-native';

import { Body, Button, Card, Chip, Field, Label, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { api, formatIngredient, SLOTS, type Entry, type Idea, type IdeasFrom, type Slot } from '@/lib/api';
import { dayName, today, weekDates, weekLabel } from '@/lib/dates';
import { leave } from '@/lib/nav';
import { useSession } from '@/lib/session';

// Where the person put an idea. An idea with no day is left out.
type Place = { date: string | null; slot: Slot };
// The ideas on screen, what they were asked from, and the days they can go on.
type Shortlist = { from: IdeasFrom; ideas: Idea[]; days: string[] };

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export default function SuggestScreen() {
  const { week, weekStartsOn, user } = useSession();
  const [from, setFrom] = useState<IdeasFrom>('on_hand');
  const [onHand, setOnHand] = useState('');
  const [tastes, setTastes] = useState('');
  const [shortlist, setShortlist] = useState<Shortlist | null>(null);
  const [places, setPlaces] = useState<Place[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { data } = useLoad(useCallback(() => api<{ entries: Entry[] }>('GET', `/weeks/${week}`), [week]));

  // The days from today to the end of the week with no main dish planned for
  // dinner, counted as the server counts them.
  const now = today();
  const open = data
    ? weekDates(week).filter((date) => date >= now && !data.entries.some((e) => e.date === date && e.slot === 'dinner' && e.role === 'main'))
    : [];
  const label = weekLabel(week, weekStartsOn).toLowerCase();

  async function suggest() {
    setBusy(true);
    setProblem(null);
    try {
      const { ideas } =
        from === 'on_hand'
          ? await api<{ ideas: Idea[] }>('POST', `/weeks/${week}/suggest`, { on_hand: onHand })
          : await api<{ ideas: Idea[] }>('POST', `/weeks/${week}/suggest/dinners`, { tastes, today: now });
      setShortlist({ from, ideas, days: from === 'on_hand' ? weekDates(week) : open });
      setPlaces(ideas.map(() => ({ date: null, slot: 'dinner' })));
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  function choose(next: IdeasFrom) {
    setFrom(next);
    setProblem(null);
  }

  if (shortlist) {
    const { ideas, days } = shortlist;
    const fromTastes = shortlist.from === 'tastes';
    const place = (index: number, change: Partial<Place>) => setPlaces(places.map((p, i) => (i === index ? { ...p, ...change } : p)));
    // A recipe the household already keeps is placed by its id, with the names of
    // its ingredients on hand and the place of each in the recipe.
    const placed = ideas.flatMap((idea, i): object[] => {
      const { date, slot } = places[i] ?? {};
      if (!date) return [];
      if (idea.recipe_id == null) return [{ ...idea, date, slot }];
      const have = idea.ingredients.flatMap((row, at) => (row.on_hand ? [{ name: row.name, at }] : []));
      return [{ date, slot, recipe_id: idea.recipe_id, have: have.map((row) => row.name), have_at: have.map((row) => row.at) }];
    });

    const accept = async () => {
      setBusy(true);
      setProblem(null);
      try {
        await api('POST', '/plan/accept', { week, from: shortlist.from, meals: placed });
        leave('/');
      } catch (err) {
        setProblem((err as Error).message);
        setBusy(false);
      }
    };

    return (
      <Screen>
        {ideas.length === 0 ? (
          <Notice
            text={
              fromTastes
                ? 'No dinners came back for that. Try saying it another way.'
                : 'Nothing there makes a meal yet. Add a few more things you have and ask again.'
            }
          />
        ) : (
          <Body muted>
            {fromTastes
              ? 'Pick a day for the ones you want. Each is saved as a recipe, and what it needs goes on the grocery list.'
              : `Pick a day for the ones you want in ${label}. New ones are saved as recipes, and only what you still need goes on the grocery list.`}
          </Body>
        )}
        {ideas.map((idea, i) => {
          const have = idea.ingredients.filter((row) => row.on_hand);
          const need = idea.ingredients.filter((row) => !row.on_hand);
          return (
            <Card key={`${i} ${idea.title}`}>
              <Body>{idea.title}</Body>
              {idea.recipe_id != null && <Body muted>One of your recipes</Body>}
              {idea.ingredients.length > 0 &&
                (fromTastes ? (
                  <Body muted>Needs: {idea.ingredients.map(formatIngredient).join(', ')}</Body>
                ) : (
                  <>
                    <Body muted>Uses: {have.map((row) => row.name).join(', ') || 'nothing you listed'}</Body>
                    <Body muted>{need.length > 0 ? `To buy: ${need.map(formatIngredient).join(', ')}` : 'Nothing to buy'}</Body>
                  </>
                ))}
              <Label>Day</Label>
              <View style={ui.wrap}>
                {days.map((date) => (
                  <Chip
                    key={date}
                    title={dayName(date).slice(0, 3)}
                    selected={places[i]?.date === date}
                    onPress={() => place(i, { date: places[i]?.date === date ? null : date })}
                  />
                ))}
              </View>
              {!fromTastes && places[i]?.date != null && (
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
        <Button
          title="Start over"
          kind="quiet"
          onPress={() => {
            setShortlist(null);
            setProblem(null);
          }}
        />
      </Screen>
    );
  }

  return (
    <Screen>
      <View style={ui.wrap}>
        <Chip title="What I have" selected={from === 'on_hand'} onPress={() => choose('on_hand')} />
        <Chip title="Fill open dinners" selected={from === 'tastes'} onPress={() => choose('tastes')} />
      </View>
      {from === 'on_hand' ? (
        <>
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
        </>
      ) : (
        <>
          <Body muted>
            Dinner ideas for the days in {label} with no dinner planned yet, keeping to what you like and what you avoid. Nothing is planned until you pick a
            day for one.
          </Body>
          <Field
            label="What do you like, or need to avoid?"
            placeholder="Quick, vegetarian, no mushrooms"
            value={tastes}
            onChangeText={setTastes}
            maxLength={300}
            autoFocus
          />
          {data && open.length === 0 && <Notice text="Every dinner left in this week is planned." />}
        </>
      )}
      {!user?.email_verified && <Notice text="Confirm your email address first (see the Account tab)." />}
      <Notice text={problem} danger />
      {from === 'on_hand' ? (
        <Button title="What can I make?" busy={busy} disabled={!onHand.trim() || !user?.email_verified} onPress={suggest} />
      ) : (
        <Button
          title={open.length > 0 ? `Suggest ${count(open.length, 'dinner')}` : 'Suggest dinners'}
          busy={busy}
          disabled={!tastes.trim() || !user?.email_verified || open.length === 0}
          onPress={suggest}
        />
      )}
      {busy && <Body muted>{from === 'on_hand' ? 'Working out what you can make.' : 'Thinking of dinners.'} This can take a little while.</Body>}
    </Screen>
  );
}
