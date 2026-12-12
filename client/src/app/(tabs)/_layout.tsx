import { Redirect, usePathname } from 'expo-router';

import AppTabs from '@/components/app-tabs';
import { Landing } from '@/components/landing';
import { useSession } from '@/lib/session';

// Signed in, the four tabs, with the week's plan at the root. Signed out, the
// root is the landing page, and any tab's address goes to sign-in.
export default function TabsLayout() {
  const { user } = useSession();
  const pathname = usePathname();
  if (user) return <AppTabs />;
  return pathname === '/' ? <Landing /> : <Redirect href="/sign-in" />;
}
