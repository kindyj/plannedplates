import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';

import { Body, Button, Field, Heading, Notice, Screen } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

export default function ResetScreen() {
  const { token } = useLocalSearchParams<{ token: string }>();
  const { signOut } = useSession();
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setProblem(null);
    try {
      await api('POST', '/auth/reset', { token, password });
      // The reset ended every session, this device's included.
      await signOut();
      setDone(true);
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  return (
    <Screen>
      <Heading style={{ marginTop: 48 }}>New password</Heading>
      {done ? (
        <>
          <Body>Your password is changed. Sign in with the new one.</Body>
          <Button title="Sign in" onPress={() => router.replace('/sign-in')} />
        </>
      ) : (
        <>
          <Field
            label="New password (10 characters or more)"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoComplete="new-password"
            autoFocus
            onSubmitEditing={submit}
          />
          <Notice text={problem} danger />
          <Button title="Change password" busy={busy} disabled={password.length < 10} onPress={submit} />
        </>
      )}
    </Screen>
  );
}
