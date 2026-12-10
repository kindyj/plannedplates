import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';

// Loads data each time the screen comes into view, so a change made on another
// screen is on this one when the person returns.
// `load` must keep its identity between renders (wrap it in useCallback), since
// a new one starts a new request.
export function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const request = ++latest.current;
    try {
      const result = await load();
      // A slower, older request must not overwrite a newer one.
      if (request === latest.current) {
        setData(result);
        setError(null);
      }
    } catch (err) {
      if (request === latest.current) setError((err as Error).message);
    }
  }, [load]);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  // Drops the answer of a request already on its way, for when what it read is about to be out of date.
  const discard = useCallback(() => {
    latest.current += 1;
  }, []);

  return { data, setData, error, reload, discard };
}
