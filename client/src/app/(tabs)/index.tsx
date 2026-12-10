import { router } from 'expo-router';
import { useCallback, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Body, Button, Card, Chip, confirm, Heading, Label, Loading, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { useTheme } from '@/hooks/use-theme';
import { api, SLOTS, type Entry } from '@/lib/api';
import { addDays, dayName, shortDate, today, weekDates, weekLabel } from '@/lib/dates';
import { useSession } from '@/lib/session';

export default function PlanScreen() {
  const theme = useTheme();
  const { week, setWeek, weekStartsOn } = useSession();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { data, setData, error, reload } = useLoad(useCallback(() => api<{ entries: Entry[] }>('GET', `/weeks/${week}`), [week]));
  const entries = data?.entries ?? [];

  async function remove(entry: Entry) {
    setData({ entries: entries.filter((e) => e.id !== entry.id) });
    await api('DELETE', `/plan/${entry.id}`).catch((err) => setProblem(err.message));
    reload();
  }

  async function toggleHave(entry: Entry) {
    const have = !entry.have;
    setData({ entries: entries.map((e) => (e.id === entry.id ? { ...e, have } : e)) });
    await api('PUT', `/plan/${entry.id}/have`, { have }).catch((err) => setProblem(err.message));
    reload();
  }

  async function copyLastWeek() {
    if (entries.length > 0) {
      const ok = await confirm('Copy last week?', "Last week's meals are added to the meals already planned.", 'Copy');
      if (!ok) return;
    }
    setBusy(true);
    setProblem(null);
    try {
      setData(await api<{ entries: Entry[] }>('POST', `/weeks/${week}/copy`, { from: addDays(week, -7) }));
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  return (
    <Screen>
      <View style={ui.between}>
        <WeekArrow label="Previous week" glyph="‹" onPress={() => setWeek(addDays(week, -7))} />
        <View style={styles.center}>
          <Heading>{weekLabel(week, weekStartsOn)}</Heading>
          <Body muted>
            {shortDate(week)} – {shortDate(addDays(week, 6))}
          </Body>
        </View>
        <WeekArrow label="Next week" glyph="›" onPress={() => setWeek(addDays(week, 7))} />
      </View>

      <View style={ui.row}>
        <Button title="What can I make?" kind="quiet" style={ui.grow} onPress={() => router.push('/suggest')} />
        <Button title="Copy last week" kind="quiet" style={ui.grow} busy={busy} onPress={copyLastWeek} />
      </View>
      <Notice text={problem ?? error} danger />

      {data === null && !error ? (
        <Loading />
      ) : (
        weekDates(week).map((date) => {
          const meals = entries.filter((e) => e.date === date);
          const isToday = date === today();
          return (
            <Card key={date} style={isToday && { borderColor: theme.accent, borderWidth: 2 }}>
              <View style={ui.between}>
                <Text style={[styles.day, { color: theme.text }]}>
                  {dayName(date)} <Text style={{ color: theme.muted }}>{shortDate(date)}</Text>
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Add a meal on ${dayName(date)}`}
                  hitSlop={8}
                  onPress={() => router.push({ pathname: '/meal', params: { date } })}
                  style={[styles.add, { backgroundColor: theme.accentSoft }]}>
                  <Text style={[styles.addText, { color: theme.accent }]}>+ Add</Text>
                </Pressable>
              </View>
              {meals.length === 0 && <Body muted>Nothing planned</Body>}
              {SLOTS.map((slot) =>
                meals
                  .filter((e) => e.slot === slot)
                  // A side sits under the dish it goes with.
                  .sort((a, b) => Number(a.role === 'side') - Number(b.role === 'side'))
                  .map((entry) => (
                    <View key={entry.id} style={styles.meal}>
                      <View style={ui.grow}>
                        <Pressable
                          disabled={entry.recipe_id == null}
                          accessibilityRole={entry.recipe_id == null ? undefined : 'link'}
                          onPress={() => router.push(`/recipe/${entry.recipe_id}`)}>
                          <Label>{entry.role === 'side' ? 'side' : slot}</Label>
                          <Body muted={entry.have}>{entry.title}</Body>
                          {entry.note ? <Body muted>{entry.note}</Body> : null}
                        </Pressable>
                        {entry.recipe_id == null && (
                          <Pressable
                            accessibilityRole="link"
                            hitSlop={8}
                            onPress={() =>
                              router.push({ pathname: '/recipe/[id]', params: { id: 'new', title: entry.title, entry: String(entry.id) } })
                            }>
                            <Text style={[styles.link, { color: theme.accent }]}>Make a recipe</Text>
                          </Pressable>
                        )}
                      </View>
                      <Chip title="Have it" selected={entry.have} onPress={() => toggleHave(entry)} />
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Remove ${entry.title}`}
                        hitSlop={12}
                        onPress={() => remove(entry)}>
                        <Text style={[styles.remove, { color: theme.muted }]}>×</Text>
                      </Pressable>
                    </View>
                  )),
              )}
            </Card>
          );
        })
      )}
    </Screen>
  );
}

function WeekArrow({ label, glyph, onPress }: { label: string; glyph: string; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={[styles.arrow, { backgroundColor: theme.card, borderColor: theme.line }]}>
      <Text style={[styles.arrowText, { color: theme.accent }]}>{glyph}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', flex: 1 },
  arrow: { width: 48, height: 48, borderRadius: 24, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  arrowText: { fontSize: 30, lineHeight: 34, fontWeight: '500' },
  day: { fontSize: 19, fontWeight: '700' },
  add: { minHeight: 36, borderRadius: 18, paddingHorizontal: 14, justifyContent: 'center' },
  addText: { fontSize: 15, fontWeight: '700' },
  meal: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 8 },
  remove: { fontSize: 28, lineHeight: 30, paddingHorizontal: 4 },
  link: { fontSize: 14, fontWeight: '600', paddingTop: 2 },
});
