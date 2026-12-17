// How a unit is printed beside an amount. Kept in plain JavaScript with no
// imports so the app and the server print a line the same way and one test
// covers both. Only what is printed changes; stored units stay as they are.
const PLURAL_UNITS = new Map(Object.entries({
  cup: "cups",
  can: "cans",
  clove: "cloves",
  pinch: "pinches",
  slice: "slices",
  bunch: "bunches",
  package: "packages",
  head: "heads",
}));

// The unit as written beside `quantity`. A spelled-out unit takes its plural
// when the amount, rounded to two places as it is printed, is above 1.
// Abbreviations (tsp, tbsp, oz, lb, g, kg, ml, l) and unknown units never change.
export function pluralUnit(unit, quantity) {
  if (quantity == null || Math.round(quantity * 100) / 100 <= 1) return unit;
  return PLURAL_UNITS.get(unit) ?? unit;
}
