import { Link } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { Body, Button, Field, Heading, Notice, Screen } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { useSession } from '@/lib/session';

export default function SignInScreen() {
  const theme = useTheme();
  const { signIn, signUp } = useSession();
  const [creating, setCreating] = useState(false);
  const [email, setEmail] = useState('');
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
    <Screen>
      <View style={{ marginTop: 48, gap: 8 }}>
        <Heading style={{ fontSize: 40, lineHeight: 46 }}>PlannedPlates</Heading>
        <Body muted>Plan the week’s meals, keep your recipes, and shop from one list.</Body>
      </View>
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
    </Screen>
  );
}
