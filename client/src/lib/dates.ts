// A day is the phone's local calendar date, as YYYY-MM-DD.

const pad = (n: number) => String(n).padStart(2, '0');
const toText = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Noon keeps date arithmetic clear of daylight-saving shifts at midnight.
const toDate = (text: string) => new Date(`${text}T12:00:00`);

export const today = () => toText(new Date());

export function addDays(date: string, days: number) {
  const d = toDate(date);
  d.setDate(d.getDate() + days);
  return toText(d);
}

// Weeks run Monday to Sunday.
export function weekStartOf(date: string) {
  const day = toDate(date).getDay();
  return addDays(date, -((day + 6) % 7));
}

export const weekDates = (start: string) => Array.from({ length: 7 }, (_, i) => addDays(start, i));

export const dayName = (date: string) => toDate(date).toLocaleDateString(undefined, { weekday: 'long' });

export const shortDate = (date: string) => toDate(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export function weekLabel(start: string) {
  const thisWeek = weekStartOf(today());
  if (start === thisWeek) return 'This week';
  if (start === addDays(thisWeek, 7)) return 'Next week';
  if (start === addDays(thisWeek, -7)) return 'Last week';
  return `Week of ${shortDate(start)}`;
}
