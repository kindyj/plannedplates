import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useState } from 'react';

import { SignInForm } from '@/components/sign-in-form';
import { Body, Button, Card, Heading, Loading, Notice, Screen } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { api, type Invitation, type User } from '@/lib/api';
import { useSession } from '@/lib/session';

// Opened from the link in an invitation email.
export default function InviteScreen() {
  const { token } = useLocalSearchParams<{ token: string }>();
  const { user } = useSession();

  return (
    <Screen>
      <Heading style={{ marginTop: 48 }}>PlannedPlates</Heading>
      {user ? (
        <Answer token={token} />
      ) : (
        <>
          <Body>You are invited to share a meal plan, recipes and grocery list.</Body>
          <Body muted>Sign in, or create an account with the address the invitation was sent to.</Body>
          <SignInForm create />
        </>
      )}
    </Screen>
  );
}

function Answer({ token }: { token: string }) {
  const { user, refresh, signOut } = useSession();
  const { data, error } = useLoad(useCallback(() => api<Invitation>('POST', '/invitations/show', { token }), [token]));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const home = () => router.replace('/');

  async function join() {
    setBusy(true);
    setProblem(null);
    try {
      await api<{ user: User }>('POST', '/invitations/accept', { token });
      await refresh();
      home();
    } catch (err) {
      setProblem((err as Error).message);
      setBusy(false);
    }
  }

  if (error) {
    return (
      <>
        <Notice text={error} danger />
        <Button title="Continue" onPress={home} />
      </>
    );
  }
  if (!data) return <Loading />;

  if (data.already) {
    return (
      <>
        <Body>You are already in this household.</Body>
        <Button title="Continue" onPress={home} />
      </>
    );
  }
  if (!data.for_me) {
    return (
      <>
        <Body>
          This invitation was sent to {data.email}, and you are signed in as {user?.email}.
        </Body>
        <Body muted>Sign out and sign in with that address, or ask {data.from} to invite the address you use.</Body>
        <Button title="Sign out" onPress={signOut} />
        <Button title="Not now" kind="quiet" onPress={home} />
      </>
    );
  }

  const { recipes, meals, others } = data.leaving;
  const have = [recipes > 0 && `${recipes} ${recipes === 1 ? 'recipe' : 'recipes'}`, meals > 0 && `${meals} planned ${meals === 1 ? 'meal' : 'meals'}`]
    .filter(Boolean)
    .join(' and ');
  return (
    <>
      <Body>{data.from} invited you to share their meal plan, recipes and grocery list.</Body>
      <Card>
        <Body>After you join, you both see and change the same plan and list.</Body>
        {others > 0 ? (
          <Body muted>Your recipes, plans and lists now stay with the people you share them with, and you will no longer see them.</Body>
        ) : (
          <Body muted>
            What you have now is not brought along: your {have ? `${have}, grocery lists` : 'grocery lists'} and remembered prices will be deleted.
          </Body>
        )}
      </Card>
      <Notice text={problem} danger />
      <Button title={`Join ${data.from}`} busy={busy} onPress={join} />
      <Button title="Not now" kind="quiet" onPress={home} />
    </>
  );
}
