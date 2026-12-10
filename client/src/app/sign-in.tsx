import { View } from 'react-native';

import { SignInForm } from '@/components/sign-in-form';
import { Body, Heading, Screen } from '@/components/ui';

export default function SignInScreen() {
  return (
    <Screen>
      <View style={{ marginTop: 48, gap: 8 }}>
        <Heading style={{ fontSize: 40, lineHeight: 46 }}>PlannedPlates</Heading>
        <Body muted>Plan the week’s meals, keep your recipes, and shop from one list.</Body>
      </View>
      <SignInForm />
    </Screen>
  );
}
