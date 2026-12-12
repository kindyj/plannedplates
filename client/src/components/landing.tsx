import { router } from 'expo-router';
import { Image, Platform, StyleSheet, View } from 'react-native';

import { Body, Button, Card, Heading, Screen } from '@/components/ui';
import { RichText, SiteLinks, Subheading, type Rich } from '@/components/document';
import content from '@/content/landing.json';
import { useTheme } from '@/hooks/use-theme';

type LandingContent = {
  tagline: string;
  features: { heading: string; text: string[]; images: { src: string; alt: string }[] }[];
  // web: a question about the website, left out of the phone app.
  faq: { q: string; a: Rich; web?: boolean }[];
};
const landing = content as LandingContent;

// What a signed-out visitor sees at the root: what PlannedPlates does, with
// pictures of it, a few questions, and the way in.
export function Landing() {
  const theme = useTheme();
  return (
    <Screen>
      <View style={styles.hero}>
        <Heading style={styles.title}>PlannedPlates</Heading>
        <Body muted>{landing.tagline}</Body>
      </View>
      <WayIn />
      {landing.features.map((feature) => (
        <Card key={feature.heading}>
          <Subheading>{feature.heading}</Subheading>
          {feature.text.map((text) => (
            <Body key={text}>{text}</Body>
          ))}
          {/* The website shows the app as it looks; the phone app is the app. */}
          {Platform.OS === 'web' && (
            <View style={styles.pictures}>
              {feature.images.map((image) => (
                <Image
                  key={image.src}
                  source={{ uri: image.src }}
                  accessibilityLabel={image.alt}
                  resizeMode="contain"
                  style={[styles.picture, { borderColor: theme.line }]}
                />
              ))}
            </View>
          )}
        </Card>
      ))}
      <Subheading>Questions</Subheading>
      {landing.faq
        .filter((item) => !item.web || Platform.OS === 'web')
        .map(({ q, a }) => (
          <View key={q} style={styles.question}>
            <Body style={styles.strong}>{q}</Body>
            <Body muted>
              <RichText value={a} />
            </Body>
          </View>
        ))}
      <WayIn />
      <SiteLinks />
    </Screen>
  );
}

// Sign-in takes the landing page's place rather than going on top of it. The
// landing page is the tabs screen, and signing in replaces sign-in with the
// tabs (redirectTo in app/_layout.tsx), so a landing page left underneath
// would stay in the stack as a second copy of the tabs.
function WayIn() {
  return (
    <View style={styles.buttons}>
      <Button title="Sign up" onPress={() => router.replace({ pathname: '/sign-in', params: { create: '1' } })} />
      <Button title="Sign in" kind="quiet" onPress={() => router.replace('/sign-in')} />
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { marginTop: 48, gap: 8 },
  title: { fontSize: 40, lineHeight: 46 },
  buttons: { gap: 8 },
  pictures: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 12 },
  // Screenshots are 390 by 844, a phone's screen.
  picture: { width: 240, aspectRatio: 390 / 844, borderRadius: 16, borderWidth: 1 },
  question: { gap: 4 },
  strong: { fontWeight: '600' },
});
