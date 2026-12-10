import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';
import { useColorScheme } from 'react-native';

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
  const ready = user !== undefined;

  useEffect(() => {
    if (ready) SplashScreen.hideAsync();
  }, [ready]);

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
      <Stack.Protected guard={user !== null} redirectTo="sign-in">
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="meal" options={{ presentation: 'modal', headerShown: true, title: 'Add a meal' }} />
        <Stack.Screen name="suggest" options={{ presentation: 'modal', headerShown: true, title: 'What can I make?' }} />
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
    </Stack>
  );
}
