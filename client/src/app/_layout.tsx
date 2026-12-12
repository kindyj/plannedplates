import { DarkTheme, DefaultTheme, Stack, ThemeProvider, usePathname } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';
import { Platform, useColorScheme } from 'react-native';

import { pageTitle } from '@/components/document';
import { useTheme } from '@/hooks/use-theme';
import { SessionProvider, useSession } from '@/lib/session';

SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const scheme = useColorScheme();
  return (
    <ThemeProvider value={scheme === 'dark' ? DarkTheme : DefaultTheme}>
      <SessionProvider>
        <Screens />
      </SessionProvider>
    </ThemeProvider>
  );
}

function Screens() {
  const { user } = useSession();
  const theme = useTheme();
  const pathname = usePathname();
  const ready = user !== undefined;

  useEffect(() => {
    if (ready) SplashScreen.hideAsync();
  }, [ready]);

  // A page loaded at /privacy keeps its title in the tab otherwise.
  useEffect(() => {
    if (Platform.OS === 'web' && ready) document.title = pageTitle(pathname, user !== null);
  }, [pathname, ready, user]);

  if (!ready) return null;

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        headerTintColor: theme.accent,
        headerStyle: { backgroundColor: theme.background },
        headerTitleStyle: { color: theme.text },
        headerShadowVisible: false,
        contentStyle: { backgroundColor: theme.background },
      }}>
      {/* The tabs when signed in; signed out, the landing page at the root
          (see (tabs)/_layout.tsx). */}
      <Stack.Screen name="(tabs)" />
      <Stack.Protected guard={user !== null} redirectTo="sign-in">
        <Stack.Screen name="meal" options={{ presentation: 'modal', headerShown: true, title: 'Add a meal' }} />
        <Stack.Screen name="suggest" options={{ presentation: 'modal', headerShown: true, title: 'Meal ideas' }} />
        <Stack.Screen name="recipe/[id]" options={{ headerShown: true, title: 'Recipe' }} />
      </Stack.Protected>
      <Stack.Protected guard={user === null} redirectTo="(tabs)">
        <Stack.Screen name="sign-in" />
        <Stack.Screen name="forgot" options={{ headerShown: true, title: 'Reset password' }} />
      </Stack.Protected>
      {/* Links from email open these whether or not the person is signed in. */}
      <Stack.Screen name="verify" />
      <Stack.Screen name="reset" />
      <Stack.Screen name="invite" />
      <Stack.Screen name="privacy" options={{ headerShown: true, title: 'Privacy policy' }} />
      <Stack.Screen name="terms" options={{ headerShown: true, title: 'Terms of use' }} />
    </Stack>
  );
}
