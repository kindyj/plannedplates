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

// A week starts on the day the household chose, numbered as getDay() does: 0 is Sunday.
export function weekStartOf(date: string, startsOn: number) {
  const day = toDate(date).getDay();
  return addDays(date, -((day - startsOn + 7) % 7));
}

// The seven day names, Sunday first, in the phone's language. 2023-01-01 was a Sunday.
export const WEEKDAY_NAMES = Array.from({ length: 7 }, (_, i) => dayName(`2023-01-0${i + 1}`));

export const weekDates = (start: string) => Array.from({ length: 7 }, (_, i) => addDays(start, i));

export function dayName(date: string) {
  return toDate(date).toLocaleDateString(undefined, { weekday: 'long' });
}

export const shortDate = (date: string) => toDate(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export function weekLabel(start: string, startsOn: number) {
  const thisWeek = weekStartOf(today(), startsOn);
  if (start === thisWeek) return 'This week';
  if (start === addDays(thisWeek, 7)) return 'Next week';
  if (start === addDays(thisWeek, -7)) return 'Last week';
  return `Week of ${shortDate(start)}`;
}
