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
      known.quantity = known.quantity == null || item.quantity == null ? null : known.quantity + item.quantity;
    }
  }
  return [...merged.values()];
}

// The price of an item is the price of buying it once, so a merged line
// counts once however many days it covers. That can only undercount an order,
// which makes it take more food, never leaves it short.
function total(items) {
  return cents(mergeLines(items).reduce((sum, item) => sum + (item.price ?? 0), 0));
}

// `days` are the week's dates in order. Each item has a `price` (null when not
// known yet), a `kind` ("food" or "household"), the `day` it is needed (null
// when it belongs to no day), a `group` shared by lines for the same thing on
// different days, the `keys` it is marked as ordered by, and a `quantity`.
//
// The first order holds the first day's food, every household item and
// everything that belongs to no day. An order below `target` takes the next
// day's food as well, and so on; the next order starts where that one stopped.
// What is left at the end below `target` joins the order before it, so no
// order is left short when another could have carried it.
export function buildOrders({ days, items, minimum, target }) {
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
    if (total(open.items) >= target) {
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
    const sum = total(order.items);
    return { days: order.days, items: mergeLines(order.items), total: sum, short: sum < minimum };
  });
}
