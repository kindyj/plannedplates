import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { pluralUnit } from './plural.mjs';

// On the website the API is the page's own origin. The iPhone app has no
// origin, so it is built with the site's address.
const BASE = process.env.EXPO_PUBLIC_API_URL ?? (Platform.OS === 'web' ? '' : 'https://plannedplates.com');
const TOKEN_KEY = 'plannedplates.session';

export const SLOTS = ['breakfast', 'lunch', 'dinner', 'snack'] as const;
export type Slot = (typeof SLOTS)[number];
export const SECTIONS = ['produce', 'meat', 'dairy', 'bakery', 'pantry', 'frozen', 'other'] as const;

// week_starts_on is numbered as JavaScript numbers weekdays: 0 is Sunday.
// shared: someone else plans and shops from the same household.
export type User = { id: number; email: string; email_verified: boolean; week_starts_on: number; order_minimum: number; shared: boolean };
export type Household = {
  // first: the person who has been in the household longest, who may remove others.
  members: { id: number; email: string; first: boolean; me: boolean }[];
  invitations: { id: number; email: string; expires_at: number }[];
  can_remove: boolean;
};
export type Invitation = {
  from: string;
  email: string;
  for_me: boolean;
  already: boolean;
  // What the person has now, which is not brought along.
  leaving: { recipes: number; meals: number; others: number };
};
export type Ingredient = { quantity: number | null; unit: string; name: string; section?: string };
export type RecipeSummary = { id: number; title: string; servings: number | null; favorite: boolean };
export type Recipe = RecipeSummary & { steps: string; notes: string; ingredients: Ingredient[] };
export type Role = 'main' | 'side';
export type Entry = {
  id: number;
  date: string;
  slot: Slot;
  recipe_id: number | null;
  title: string;
  note: string;
  role: Role;
  // On the plan but off the grocery list.
  have: boolean;
};
// A meal name typed before without a recipe.
export type PastTitle = { title: string; role: Role };
export type GroceryItem = Ingredient & { key: string; section: string; checked: boolean; recipes: string[] };
export type GroceryExtra = { id: number; name: string; checked: boolean };
// How many weeks apart a staple comes back.
export type Every = 1 | 2 | 4;
// Something the household buys on a rhythm, as it is on one week's list.
// every: how often it comes back, as chosen for this week and the weeks after.
// skipped: left off this week's list and its orders.
export type Staple = { id: number; name: string; section: string; every: Every; checked: boolean; skipped: boolean };
// A line of the week's list as it is ordered. price_set means the person gave the price.
// keys are the list lines it stands for, which is what marking it as ordered sends.
// covered means an order already placed holds it, so it counts as nothing in its order's total.
export type OrderItem = { key: string; keys: string[]; name: string; label: string; day: string | null; price: number | null; price_set: boolean; kind: 'food' | 'household'; covered: boolean };
export type Orders = {
  minimum: number;
  // How many different things have no price or kind yet.
  unknown: number;
  orders: { days: string[]; items: OrderItem[]; total: number; short: boolean }[];
  ordered: OrderItem[];
};
// What meal ideas are asked from: the food on hand, or a line of tastes for
// the dinners not yet planned.
export type IdeasFrom = 'on_hand' | 'tastes';
// A suggested meal. It has no day or meal of the day until the person places
// it. Nothing is on hand for one suggested from tastes.
export type Idea = {
  // The saved recipe this meal is, or null for a new one.
  recipe_id: number | null;
  title: string;
  servings: number | null;
  ingredients: (Ingredient & { on_hand: boolean })[];
  steps: string[];
};

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

let token: string | null = null;
let onSignedOut: () => void = () => {};

export const tokenStore = {
  async load() {
    token = Platform.OS === 'web' ? localStorage.getItem(TOKEN_KEY) : await SecureStore.getItemAsync(TOKEN_KEY);
    return token;
  },
  async save(value: string | null) {
    token = value;
    if (Platform.OS === 'web') {
      if (value) localStorage.setItem(TOKEN_KEY, value);
      else localStorage.removeItem(TOKEN_KEY);
    } else if (value) await SecureStore.setItemAsync(TOKEN_KEY, value);
    else await SecureStore.deleteItemAsync(TOKEN_KEY);
  },
  // Called when the server no longer accepts the session.
  onSignedOut(handler: () => void) {
    onSignedOut = handler;
  },
};

export async function api<T = { ok: true }>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/api${path}`, {
      method,
      headers: {
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'No connection. Check your internet and try again.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && token) {
      await tokenStore.save(null);
      onSignedOut();
    }
    throw new ApiError(response.status, data.error ?? 'Something went wrong. Try again.');
  }
  return data as T;
}

export function formatIngredient(i: Ingredient) {
  if (i.quantity == null) return i.name;
  const whole = Math.floor(i.quantity);
  const fractions: Record<string, string> = { '0.25': '1/4', '0.33': '1/3', '0.5': '1/2', '0.67': '2/3', '0.75': '3/4' };
  const fraction = fractions[String(Math.round((i.quantity - whole) * 100) / 100)];
  const amount =
    i.quantity === whole ? String(whole) : fraction ? `${whole ? `${whole} ` : ''}${fraction}` : String(Math.round(i.quantity * 100) / 100);
  return [amount, pluralUnit(i.unit, i.quantity), i.name].filter(Boolean).join(' ');
}
