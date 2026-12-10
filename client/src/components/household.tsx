import { useCallback, useState } from 'react';
import { View } from 'react-native';

import { Body, Button, Card, confirm, Field, Label, Notice, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { api, type Household } from '@/lib/api';
import { useSession } from '@/lib/session';

// Who shares the plan and list, and inviting someone to.
export function HouseholdCard() {
  const { user, refresh } = useSession();
  const { data, error, reload } = useLoad(useCallback(() => api<Household>('GET', '/household'), []));
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  // Runs a change, then reads the household and the signed-in person again.
  async function change(request: () => Promise<unknown>, done?: string) {
    setBusy(true);
    setProblem(null);
    setNotice(null);
    try {
      await request();
      if (done) setNotice(done);
      await Promise.all([reload(), refresh()]);
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  async function invite() {
    const to = email.trim();
    await change(() => api('POST', '/household/invitations', { email: to }).then(() => setEmail('')), `Invitation sent to ${to}.`);
  }

  async function remove(id: number, who: string) {
    const ok = await confirm(`Remove ${who}?`, 'They keep their account and start again with an empty plan.', 'Remove');
    if (ok) await change(() => api('DELETE', `/household/members/${id}`));
  }

  async function leave() {
    const ok = await confirm('Leave this household?', 'The recipes, plans and lists stay with the others. You start again with an empty plan.', 'Leave');
    if (ok) await change(() => api('POST', '/household/leave'));
  }

  const others = data?.members.filter((member) => !member.me) ?? [];

  return (
    <Card>
      <Label>Shared with</Label>
      {others.length === 0 && <Body muted>Nobody yet. Invite someone to plan and shop from the same list.</Body>}
      {others.map((member) => (
        <View key={member.id} style={ui.row}>
          <View style={ui.grow}>
            <Body>{member.email}</Body>
          </View>
          {data?.can_remove && <Button title="Remove" kind="quiet" onPress={() => remove(member.id, member.email)} />}
        </View>
      ))}
      {data?.invitations.map((invitation) => (
        <View key={invitation.id} style={ui.row}>
          <View style={ui.grow}>
            <Body>{invitation.email}</Body>
            <Body muted>Invited, not joined yet</Body>
          </View>
          <Button title="Withdraw" kind="quiet" onPress={() => change(() => api('DELETE', `/household/invitations/${invitation.id}`))} />
        </View>
      ))}
      {user?.email_verified ? (
        <View style={ui.row}>
          <View style={ui.grow}>
            <Field
              label="Their email"
              value={email}
              onChangeText={setEmail}
              autoCapitalize="none"
              autoComplete="off"
              keyboardType="email-address"
              inputMode="email"
              maxLength={254}
            />
          </View>
          <Button title="Invite" kind="quiet" busy={busy} disabled={!email.includes('@')} onPress={invite} />
        </View>
      ) : (
        <Body muted>Confirm your email address to invite someone.</Body>
      )}
      {others.length > 0 && <Button title="Leave this household" kind="quiet" onPress={leave} />}
      <Notice text={notice} />
      <Notice text={problem ?? error} danger />
    </Card>
  );
}
