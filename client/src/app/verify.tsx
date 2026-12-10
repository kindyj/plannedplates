import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';

import { Body, Button, Heading, Loading, Notice, Screen } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

export default function VerifyScreen() {
  const { token } = useLocalSearchParams<{ token: string }>();
  const { user, refresh } = useSession();
  const [state, setState] = useState<'working' | 'done' | string>('working');

  const asked = useRef(false);

  useEffect(() => {
    // A link works once, and React runs an effect twice in development.
    if (asked.current) return;
    asked.current = true;
    api('POST', '/auth/verify', { token })
      .then(() => {
        setState('done');
        // Shows the address as confirmed if this device is signed in.
        refresh().catch(() => {});
      })
      .catch((err) => setState(err.message));
    // The link is redeemed once, when the screen opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  return (
    <Screen>
      <Heading style={{ marginTop: 48 }}>PlannedPlates</Heading>
      {state === 'working' ? (
        <Loading />
      ) : state === 'done' ? (
        <Body>Your email address is confirmed.</Body>
      ) : (
        <Notice text={state} danger />
      )}
      {state !== 'working' && <Button title="Continue" onPress={() => router.replace(user ? '/' : '/sign-in')} />}
    </Screen>
  );
}
