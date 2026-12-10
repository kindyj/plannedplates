import { Link } from 'expo-router';
import { useState } from 'react';

import { Button, Field, Notice } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { useSession } from '@/lib/session';

// The email and password fields, for signing in or creating an account.
export function SignInForm({ startWith = '', create = false }: { startWith?: string; create?: boolean }) {
  const theme = useTheme();
  const { signIn, signUp } = useSession();
  const [creating, setCreating] = useState(create);
  const [email, setEmail] = useState(startWith);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setProblem(null);
    try {
      await (creating ? signUp : signIn)(email, password);
    } catch (err) {
      setProblem((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <Field
        label="Email"
        value={email}
        onChangeText={setEmail}
        autoCapitalize="none"
        autoComplete="email"
        keyboardType="email-address"
        inputMode="email"
      />
      <Field
        label={creating ? 'Password (10 characters or more)' : 'Password'}
        value={password}
        onChangeText={setPassword}
        secureTextEntry
        autoComplete={creating ? 'new-password' : 'current-password'}
        onSubmitEditing={submit}
      />
      <Notice text={problem} danger />
      <Button title={creating ? 'Create account' : 'Sign in'} busy={busy} disabled={!email || !password} onPress={submit} />
      <Button
        title={creating ? 'I already have an account' : 'Create an account'}
        kind="quiet"
        onPress={() => {
          setCreating(!creating);
          setProblem(null);
        }}
      />
      {!creating && (
        <Link href="/forgot" style={{ color: theme.accent, fontSize: 17, textAlign: 'center', padding: 12 }}>
          Forgot your password?
        </Link>
      )}
    </>
  );
}
