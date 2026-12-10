import { useState } from 'react';

import { Body, Button, Card, confirm, Field, Heading, Label, Notice, Screen } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

export default function AccountScreen() {
  const { user, signOut } = useSession();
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

  async function deleteAccount() {
    const ok = await confirm('Delete your account?', 'Your recipes, plans and grocery lists are deleted for good.', 'Delete');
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
            <Body muted>This address is not confirmed yet. Confirm it to use meal suggestions.</Body>
            <Button title="Send the email again" kind="quiet" onPress={resend} />
          </>
        )}
        <Notice text={notice} />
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
    </Screen>
  );
}
