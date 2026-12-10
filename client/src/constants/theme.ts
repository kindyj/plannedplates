import '@/global.css';

import { Platform } from 'react-native';

export const Colors = {
  light: {
    background: '#FAF6EF',
    card: '#FFFFFF',
    text: '#1E2A23',
    muted: '#6B7469',
    line: '#E7DFD2',
    accent: '#2F6B4F',
    onAccent: '#FFFFFF',
    accentSoft: '#E3EFE7',
    danger: '#B3361B',
  },
  dark: {
    background: '#141815',
    card: '#1E2420',
    text: '#F1EEE6',
    muted: '#9AA39A',
    line: '#2E3630',
    accent: '#7FC8A0',
    onAccent: '#10231A',
    accentSoft: '#22342B',
    danger: '#F08A70',
  },
} as const;

export type Theme = { [K in keyof typeof Colors.light]: string };

export const Fonts = Platform.select({
  ios: { sans: 'system-ui', serif: 'ui-serif' },
  web: { sans: 'var(--font-display)', serif: 'var(--font-serif)' },
  default: { sans: 'normal', serif: 'serif' },
});

export const Spacing = { half: 2, one: 4, two: 8, three: 16, four: 24, five: 32 } as const;

// Phones get the full width; a desktop browser gets a phone-like column.
export const MaxContentWidth = 560;
