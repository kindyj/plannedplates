import { router, type Href } from 'expo-router';

// Leaves a screen when its job is done. A screen opened from a link or a page
// reload has nothing to go back to, so it names where to go instead.
export function leave(fallback: Href) {
  if (router.canGoBack()) router.back();
  else router.replace(fallback);
}
