// Counts attempts per key in a fixed window, in memory. A restart forgets the
// counts, which is acceptable for slowing password guessing on one process.
export function createThrottle({ limit, windowMs, now = Date.now }) {
  const windows = new Map();

  return {
    // Records one attempt and returns true while the key is within its limit.
    take(key) {
      const time = now();
      const current = windows.get(key);
      if (!current || time >= current.resetAt) {
        if (windows.size > 50_000) {
          for (const [k, w] of windows) if (time >= w.resetAt) windows.delete(k);
        }
        windows.set(key, { count: 1, resetAt: time + windowMs });
        return true;
      }
      current.count += 1;
      return current.count <= limit;
    },
    clear(key) {
      windows.delete(key);
    },
    // Forgets the keys whose window is over, so that a key not seen again is not kept.
    prune() {
      const time = now();
      for (const [k, w] of windows) if (time >= w.resetAt) windows.delete(k);
    },
    // How many keys are held.
    size() {
      return windows.size;
    },
  };
}
