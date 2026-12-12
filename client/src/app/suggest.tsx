import { useCallback, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';

import { Body, Button, Card, Chip, Field, Label, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { useTheme } from '@/hooks/use-theme';
import { api, formatIngredient, SLOTS, type Complexity, type Entry, type Idea, type IdeasFrom, type Slot } from '@/lib/api';
import { dayName, today, weekDates, weekLabel } from '@/lib/dates';
import { leave } from '@/lib/nav';
import { MOST_PHOTOS, pickPhotos, type Photo } from '@/lib/photos';
import { useSession } from '@/lib/session';

// Where the person put an idea. An idea with no day is left out.
type Place = { date: string | null; slot: Slot };
// The ideas on screen, what they were asked from, and the days they can go on.
type Shortlist = { from: IdeasFrom; ideas: Idea[]; days: string[] };

// The most the list of what is on hand holds, as the server allows.
const ON_HAND_CHARS = 2000;

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The list with the items read from photos added on lines of their own,
// leaving out any already on it, as far as the list has room.
function withItems(list: string, items: string[]) {
  const lines = list.split('\n').filter((line) => line.trim());
  const have = new Set(lines.map((line) => line.trim().toLowerCase()));
  let text = lines.join('\n');
  let full = false;
  for (const item of items) {
    if (have.has(item.toLowerCase())) continue;
    const next = text ? `${text}\n${item}` : item;
    if (next.length > ON_HAND_CHARS) {
      full = true;
      break;
    }
    text = next;
    have.add(item.toLowerCase());
  }
  return { text, full };
}

export default function SuggestScreen() {
  const theme = useTheme();
  const { week, weekStartsOn, user } = useSession();
  const [from, setFrom] = useState<IdeasFrom>('on_hand');
  const [onHand, setOnHand] = useState('');
  const [complexity, setComplexity] = useState<Complexity>('any');
  // Photos chosen and not yet read. They are dropped once read.
  const [photos, setPhotos] = useState<Photo[]>([]);
  // What came of choosing or reading photos, shown beside them.
  const [photoNote, setPhotoNote] = useState<{ text: string; danger?: boolean } | null>(null);
  const [tastes, setTastes] = useState('');
  const [shortlist, setShortlist] = useState<Shortlist | null>(null);
  const [places, setPlaces] = useState<Place[]>([]);
  const [busy, setBusy] = useState(false);
  // What is being done with photos: getting them ready, or reading them.
  const [photoWork, setPhotoWork] = useState<'preparing' | 'reading' | null>(null);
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
          ? await api<{ ideas: Idea[] }>('POST', `/weeks/${week}/suggest`, { on_hand: onHand, complexity })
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

  async function addPhotos(source: 'library' | 'camera') {
    setPhotoNote(null);
    setPhotoWork('preparing');
    try {
      const picked = await pickPhotos(source, MOST_PHOTOS - photos.length);
      setPhotos([...photos, ...picked.photos]);
      if (picked.more) setPhotoNote({ text: `Only ${MOST_PHOTOS} photos are read at a time; the rest were left out.` });
    } catch (err) {
      setPhotoNote({ text: (err as Error).message, danger: true });
    }
    setPhotoWork(null);
  }

  // Step one: the photos are read into the list, for the person to check
  // before asking for meals. The photos are dropped once read.
  async function readPhotos() {
    setPhotoNote(null);
    setPhotoWork('reading');
    try {
      const { items } = await api<{ items: string[] }>('POST', '/on-hand/photos', { photos: photos.map((photo) => photo.data) });
      const { text, full } = withItems(onHand, items);
      setOnHand(text);
      setPhotos([]);
      setPhotoNote({
        text:
          items.length === 0
            ? 'No food was found in those photos. Type what you have, or try closer photos.'
            : `${full ? 'The list is full, so some items were left off. ' : ''}Check the list: fix anything misread and add what the photos missed.`,
      });
    } catch (err) {
      setPhotoNote({ text: (err as Error).message, danger: true });
    }
    setPhotoWork(null);
  }

  if (shortlist) {
    const { ideas, days } = shortlist;
    const fromTastes = shortlist.from === 'tastes';
    const place = (index: number, change: Partial<Place>) => setPlaces(places.map((p, i) => (i === index ? { ...p, ...change } : p)));
    // A recipe the household already keeps is placed by its id, with what is on hand for it.
    const placed = ideas.flatMap((idea, i): object[] => {
      const { date, slot } = places[i] ?? {};
      if (!date) return [];
      if (idea.recipe_id == null) return [{ ...idea, date, slot }];
      return [{ date, slot, recipe_id: idea.recipe_id, have: idea.ingredients.filter((row) => row.on_hand).map((row) => row.name) }];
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
          <Body muted>
            List the food you already have, or add photos of it. You get back only the meals it can make, your own recipes first where they fit, with what each
            would still need.
          </Body>
          <Label>Photos</Label>
          <Body muted>
            Close-ups of one food or a few read best. They are read into the list below for you to check, then dropped. Reading them uses one of today&apos;s
            suggestions.
          </Body>
          {photos.length > 0 && (
            <View style={ui.wrap}>
              {photos.map((photo, i) => (
                <View key={i} style={local.thumb}>
                  <Image source={{ uri: photo.uri }} style={local.image} accessibilityLabel={`Photo ${i + 1}`} />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Remove photo ${i + 1}`}
                    onPress={() => setPhotos(photos.filter((_, n) => n !== i))}
                    style={{ ...local.remove, backgroundColor: theme.card, borderColor: theme.line }}>
                    <Text style={{ ...local.removeText, color: theme.text }}>×</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          )}
          <View style={ui.row}>
            <Button
              title="Add photos"
              kind="quiet"
              style={ui.grow}
              busy={photoWork === 'preparing'}
              disabled={photoWork != null || photos.length >= MOST_PHOTOS}
              onPress={() => addPhotos('library')}
            />
            <Button title="Take a photo" kind="quiet" style={ui.grow} disabled={photoWork != null || photos.length >= MOST_PHOTOS} onPress={() => addPhotos('camera')} />
          </View>
          {photos.length > 0 && (
            <Button
              title={`Read ${count(photos.length, 'photo')}`}
              busy={photoWork === 'reading'}
              disabled={photoWork != null || !user?.email_verified}
              onPress={readPhotos}
            />
          )}
          {photoWork === 'reading' && <Body muted>Reading the photos. This can take a little while.</Body>}
          <Notice text={photoNote?.text ?? null} danger={photoNote?.danger} />
          <Field
            label="What do you have?"
            placeholder={'Frozen pizza\nChicken thighs, rice\nHalf a bag of spinach'}
            value={onHand}
            onChangeText={setOnHand}
            maxLength={ON_HAND_CHARS}
            multiline
          />
          <Label>How much work?</Label>
          <View style={ui.wrap}>
            <Chip title="Simple" selected={complexity === 'simple'} onPress={() => setComplexity('simple')} />
            <Chip title="Any" selected={complexity === 'any'} onPress={() => setComplexity('any')} />
          </View>
          <Body muted>
            {complexity === 'simple' ? 'Meals of about 30 minutes, in a few steps, with common techniques.' : 'Meals that take as long as they take.'}
          </Body>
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
        <>
          {photos.length > 0 && <Body muted>Read the photos first, or remove them, to ask from the list.</Body>}
          <Button
            title="What can I make?"
            busy={busy}
            disabled={!onHand.trim() || !user?.email_verified || photos.length > 0 || photoWork != null}
            onPress={suggest}
          />
        </>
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

const local = StyleSheet.create({
  thumb: { width: 72, height: 72 },
  image: { width: 72, height: 72, borderRadius: 10 },
  remove: {
    position: 'absolute',
    top: -8,
    right: -8,
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  removeText: { fontSize: 18, lineHeight: 20, fontWeight: '600' },
});
