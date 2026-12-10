import { useState } from 'react';

import { Body, Button, Field, Notice, Screen } from '@/components/ui';
import { api } from '@/lib/api';

export default function ForgotScreen() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setProblem(null);
    try {
      await api('POST', '/auth/forgot', { email });
      setSent(true);
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  if (sent) {
    return (
      <Screen>
        <Body>If {email.trim()} has an account, an email with a reset link is on its way. The link works for one hour.</Body>
      </Screen>
    );
  }

  return (
    <Screen>
      <Body muted>Enter your account’s email address and we will send a link to choose a new password.</Body>
      <Field
        label="Email"
        value={email}
        onChangeText={setEmail}
        autoCapitalize="none"
        autoComplete="email"
        keyboardType="email-address"
        inputMode="email"
        autoFocus
        onSubmitEditing={submit}
      />
      <Notice text={problem} danger />
      <Button title="Send the link" busy={busy} disabled={!email} onPress={submit} />
    </Screen>
  );
}
