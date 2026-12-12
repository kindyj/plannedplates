// Days are calendar dates chosen by the person's device, sent as YYYY-MM-DD.
// The server never decides what "today" is for a plan.

export function isDate(text) {
  if (typeof text !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const time = Date.parse(`${text}T00:00:00Z`);
  if (Number.isNaN(time)) return false;
  const year = Number(text.slice(0, 4));
  return year >= 2000 && year <= 2100 && new Date(time).toISOString().slice(0, 10) === text;
}

export function addDays(date, days) {
  const time = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(time).toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function weekdayName(date) {
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
}

export function weekDates(start) {
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

// The first date of the week `date` is in, for a household whose weeks start
// on `startsOn`, numbered as JavaScript does: 0 is Sunday.
export function weekStartOf(date, startsOn) {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((day - startsOn + 7) % 7));
}
