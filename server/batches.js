import { groceryKey } from "./ingredients.js";

// Splits a week's grocery list into orders that each reach a delivery
// minimum, so food arrives close to the day it is cooked. Touches neither the
// clock nor the database.

// The name a remembered price or kind is stored under: the item's name as the
// grocery list matches names, so "Eggs" and "egg" share one price.
export function factKey(name) {
  return groceryKey(name, "").slice(0, -1).slice(0, 120);
}

const cents = (amount) => Math.round(amount * 100) / 100;

// One thing bought for several days is one purchase in an order: lines that
// share a `group` become one line, with the amounts added up.
export function mergeLines(items) {
  const merged = new Map();
  for (const item of items) {
    const known = merged.get(item.group);
    if (!known) {
      merged.set(item.group, { ...item, keys: [...item.keys] });
    } else {
      known.keys.push(...item.keys);
      // One line for several days is covered only when every day of it is.
      if (known.covered !== undefined) known.covered = known.covered && item.covered === true;
      // A day with no amount adds nothing to the amount shown.
      if (item.quantity != null) known.quantity = (known.quantity ?? 0) + item.quantity;
    }
  }
  return [...merged.values()];
}

// Whether an order already placed holds what a line buys. Something bought
// once for the week is held by a placed line of its name; fresh food only by a
// placed line of its name for the same day, since fresh food for another day
// is a second purchase.
function holds(bought, item) {
  return item.fresh ? bought.get(item.fact)?.has(item.day) === true : bought.has(item.fact);
}

// A line that counts as nothing in an order's total: one an order already
// placed holds, unless it was added by hand.
function covered(bought, item) {
  return !item.added && holds(bought, item);
}

// A remembered price is the price of buying the thing once, and it is kept
// per name (`fact`). So within an order a name is counted once, however many
// days or units it is listed in, and what an order already placed holds counts
// as nothing, unless the line was added by hand: that is a second purchase.
// That can only undercount an order, which makes it take more food, never
// leaves it short.
function total(items, bought) {
  const counted = new Set();
  let sum = 0;
  for (const item of items) {
    if (counted.has(item.fact) || covered(bought, item)) continue;
    counted.add(item.fact);
    sum += item.price ?? 0;
  }
  return cents(sum);
}

// `days` are the week's dates in order. Each item has a `price` (null when not
// known yet), a `kind` ("food" or "household"), the `day` it is needed (null
// when it belongs to no day), a `group` shared by lines for the same thing on
// different days, the `fact` its price is remembered under, the `keys` it is
// marked as ordered by, a `quantity`, `fresh` when it is fresh food bought for
// its own day, and `added` when it was added by hand. Each line comes back
// with `covered`: whether it counts as nothing in its order's total. An
// order's `days` are the days of its dated lines that do count. `bought` is what orders
// already placed hold: each name, with the days it is held for as fresh food.
//
// The first order holds the first day's food, every household item and
// everything that belongs to no day. An order below `target` takes the next
// day's food as well, and so on; the next order starts where that one stopped.
// What is left at the end below `target` joins the order before it, so no
// order is left short when another could have carried it.
export function buildOrders({ days, items, bought = new Map(), minimum, target }) {
  const inWeek = new Set(days);
  const dated = (item) => item.kind !== "household" && item.day != null && inWeek.has(item.day);
  const anyDay = items.filter((item) => !dated(item));
  const byDay = days
    .map((day) => ({ day, items: items.filter((item) => item.day === day && dated(item)) }))
    .filter((group) => group.items.length > 0);

  const orders = [];
  let open = { days: [], items: [...anyDay] };
  for (const group of byDay) {
    open.days.push(group.day);
    open.items.push(...group.items);
    if (total(open.items, bought) >= target) {
      orders.push(open);
      open = { days: [], items: [] };
    }
  }
  if (open.items.length > 0) {
    const last = orders.at(-1);
    if (last) {
      last.days.push(...open.days);
      last.items.push(...open.items);
    } else {
      orders.push(open);
    }
  }
  return orders.map((order) => {
    const sum = total(order.items, bought);
    const items = order.items.map((item) => ({ ...item, covered: covered(bought, item) }));
    const days = order.days.filter((day) => items.some((item) => dated(item) && item.day === day && !item.covered));
    return { days, items: mergeLines(items), total: sum, short: sum < minimum };
  });
}
