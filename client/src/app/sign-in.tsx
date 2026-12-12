import { useLocalSearchParams } from 'expo-router';
import { View } from 'react-native';

import { SiteLinks } from '@/components/document';
import { SignInForm } from '@/components/sign-in-form';
import { Body, Heading, Screen } from '@/components/ui';

export default function SignInScreen() {
  // create=1 opens the form for a new account, as the landing page's Sign up does.
  const { create } = useLocalSearchParams<{ create?: string }>();
  return (
    <Screen>
      <View style={{ marginTop: 48, gap: 8 }}>
        <Heading style={{ fontSize: 40, lineHeight: 46 }}>PlannedPlates</Heading>
        <Body muted>Plan the week’s meals, keep your recipes, and shop from one list.</Body>
      </View>
      <SignInForm create={create === '1'} />
      <SiteLinks />
    </Screen>
  );
}
