import { useState } from 'react';
import { View } from 'react-native';

import { SiteLinks } from '@/components/document';
import { Body, Button, Card, Chip, confirm, Field, Heading, Label, Notice, Screen, styles as ui } from '@/components/ui';
import { HouseholdCard } from '@/components/household';
import { api } from '@/lib/api';
import { WEEKDAY_NAMES } from '@/lib/dates';
import { useSession } from '@/lib/session';

export default function AccountScreen() {
  const { user, signOut, refresh, weekStartsOn, setWeekStartsOn } = useSession();
  const [minimum, setMinimum] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  if (!user) return null;

  async function resend() {
    setProblem(null);
    try {
      await api('POST', '/auth/resend-verification');
      setNotice(`Sent. Open the link in the email to ${user!.email}.`);
    } catch (err) {
      setProblem((err as Error).message);
    }
  }

  async function startWeekOn(day: number) {
    setProblem(null);
    try {
      await setWeekStartsOn(day);
    } catch (err) {
      setProblem((err as Error).message);
    }
  }

  // The delivery minimum as typed, or the saved one until the person types.
  const minimumText = minimum ?? String(user.order_minimum);
  const minimumValue = Number(minimumText);
  const minimumValid = Number.isFinite(minimumValue) && minimumValue >= 1 && minimumValue <= 1000;

  async function saveMinimum() {
    setProblem(null);
    try {
      await api('PUT', '/household', { order_minimum: minimumValue });
      await refresh();
      setMinimum(null);
    } catch (err) {
      setProblem((err as Error).message);
    }
  }

  async function deleteAccount() {
    const ok = await confirm('Delete your account?', user!.shared
        ? 'You leave the household you share. Its recipes, plans and lists stay with the others.'
        : 'Your recipes, plans and grocery lists are deleted for good.', 'Delete');
    if (!ok) return;
    setBusy(true);
    setProblem(null);
    try {
      await api('DELETE', '/account', { password });
      await signOut();
    } catch (err) {
      setProblem((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Screen>
      <Heading>Account</Heading>
      <Card>
        <Label>Signed in as</Label>
        <Body>{user.email}</Body>
        {!user.email_verified && (
          <>
            <Body muted>This address is not confirmed yet. Confirm it to use meal suggestions and price estimates.</Body>
            <Button title="Send the email again" kind="quiet" onPress={resend} />
          </>
        )}
        <Notice text={notice} />
      </Card>
      <HouseholdCard />
      <Card>
        <Label>Week starts on</Label>
        <Body muted>The first day of your plan and grocery list, such as the day you shop.</Body>
        <View style={ui.wrap}>
          {WEEKDAY_NAMES.map((name, day) => (
            <Chip key={name} title={name.slice(0, 3)} selected={weekStartsOn === day} onPress={() => startWeekOn(day)} />
          ))}
        </View>
      </Card>
      <Card>
        <Label>Free delivery from</Label>
        <Body muted>Orders on the Groceries tab are built to reach this amount.</Body>
        <View style={ui.row}>
          <View style={ui.grow}>
            <Field label="Dollars" value={minimumText} onChangeText={setMinimum} keyboardType="decimal-pad" maxLength={7} />
          </View>
          <Button title="Save" kind="quiet" disabled={!minimumValid || minimumValue === user.order_minimum} onPress={saveMinimum} />
        </View>
      </Card>
      <Button title="Sign out" kind="quiet" onPress={signOut} />

      <Card>
        <Label>Delete account</Label>
        {deleting ? (
          <>
            <Field
              label="Your password"
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              autoComplete="current-password"
            />
            <Button title="Delete my account" kind="danger" busy={busy} disabled={!password} onPress={deleteAccount} />
          </>
        ) : (
          <Button title="Delete my account…" kind="danger" onPress={() => setDeleting(true)} />
        )}
      </Card>
      <Notice text={problem} danger />
      <SiteLinks />
    </Screen>
  );
}
