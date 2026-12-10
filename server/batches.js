// Splits a week's grocery list into orders that each reach a delivery
// minimum, so food arrives close to the day it is cooked. Touches neither the
// clock nor the database.

// The name a remembered price or kind is stored under: how the item is
// written, ignoring case and spacing.
export function factKey(name) {
  return name.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 120);
}

const cents = (amount) => Math.round(amount * 100) / 100;

function total(items) {
  return cents(items.reduce((sum, item) => sum + (item.price ?? 0), 0));
}

// `days` are the week's dates in order. Each item has a `price` (null when not
// known yet), a `kind` ("food" or "household") and the first `day` it is
// needed (null when it belongs to no day).
//
// The first order holds the first day's food, every household item and
// everything that belongs to no day. An order below `target` takes the next
// day's food as well, and so on; the next order starts where that one stopped.
// What is left at the end below `target` joins the order before it, so no
// order is left short when another could have carried it.
export function buildOrders({ days, items, minimum, target }) {
  const anyDay = items.filter((item) => item.kind === "household" || item.day == null || !days.includes(item.day));
  const byDay = days
    .map((day) => ({ day, items: items.filter((item) => !anyDay.includes(item) && item.day === day) }))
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
    return { days: order.days, items: order.items, total: sum, short: sum < minimum };
  });
}
