import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { api, tokenStore, type User } from '@/lib/api';
import { today, weekStartOf } from '@/lib/dates';

type Session = {
  // undefined while the saved session is being read at start.
  user: User | null | undefined;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
  // The week on screen, shared by the Plan and Groceries tabs.
  week: string;
  setWeek: (start: string) => void;
};

const SessionContext = createContext<Session | null>(null);

export function useSession() {
  const session = use(SessionContext);
  if (!session) throw new Error('useSession needs a SessionProvider above it');
  return session;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [week, setWeek] = useState(() => weekStartOf(today()));

  const refresh = useCallback(async () => {
    const { user } = await api<{ user: User }>('GET', '/me');
    setUser(user);
  }, []);

  useEffect(() => {
    tokenStore.onSignedOut(() => setUser(null));
    tokenStore
      .load()
      .then((token) => (token ? refresh() : setUser(null)))
      // Offline at start: stay signed out on screen; the saved session is kept.
      .catch(() => setUser(null));
  }, [refresh]);

  const session = useMemo<Session>(() => {
    const enter = (path: string) => async (email: string, password: string) => {
      const result = await api<{ token: string; user: User }>('POST', path, { email, password });
      await tokenStore.save(result.token);
      setUser(result.user);
    };
    return {
      user,
      week,
      setWeek,
      refresh,
      signIn: enter('/auth/signin'),
      signUp: enter('/auth/signup'),
      signOut: async () => {
        await api('POST', '/auth/signout').catch(() => {});
        await tokenStore.save(null);
        setUser(null);
      },
    };
  }, [user, week, refresh]);

  return <SessionContext value={session}>{children}</SessionContext>;
}
