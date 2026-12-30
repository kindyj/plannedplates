import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { createApp, LIMITS, TITLES_SQL } from "../server/app.js";
import { buildOrders } from "../server/batches.js";
import { recipesThatFit, recipesUsing, rowsToBuy, savedRecipeText } from "../server/ingredients.js";
import Anthropic from "@anthropic-ai/sdk";
import { AiError, createPricer, createSuggester, tidy, tidyPrices } from "../server/suggest.js";
import { addressKey, createThrottle } from "../server/throttle.js";
import { addColumn, openDb } from "../server/db.js";
import { listen } from "./listen.js";

// Drives the real HTTP API against an in-memory database, with email and the
// meal planner replaced by stand-ins.

const PASSWORD = "correct horse battery";
let server;
let base;
let db;
let clock = Date.parse("2026-12-09T12:00:00Z");
const sent = [];
const suggestCalls = [];
const priceCalls = [];
// Set by a test to answer a suggestion call its own way: given the call's input, returns the ideas.
let suggestAnswer = null;
// Set by a test to do something while a price estimate is awaited.
let whilePricing = null;
// Set by a test to do something while an email is being sent.
let whileMailing = null;

before(async () => {
  db = openDb(":memory:");
  const app = createApp({
    db,
    mailer: {
      send: async (mail) => {
        sent.push(mail);
        await whileMailing?.(mail);
      },
    },
    // From what is on hand: each saved recipe it is given, missing the
    // ingredients not typed as on hand, then one dinner for each line typed,
    // each needing a lime bought. From tastes: two more dinners than asked
    // for, each needing chicken thighs and limes.
    suggest: async (input) => {
      suggestCalls.push(input);
      const usage = { input_tokens: 10, output_tokens: 20 };
      if (suggestAnswer) return { ideas: suggestAnswer(input), usage };
      if (input.tastes != null) {
        return {
          ideas: Array.from({ length: input.most + 2 }, (_, i) => ({
            saved: null,
            missing: [],
            title: `Dinner ${i + 1}`,
            servings: 4,
            ingredients: [
              { quantity: 1, unit: "lb", name: "chicken thighs", section: "meat", on_hand: false },
              { quantity: 2, unit: "", name: "limes", section: "produce", on_hand: false },
            ],
            steps: ["Roast."],
          })),
          usage,
        };
      }
      const typed = input.onHand.split("\n");
      return {
        ideas: [
          ...typed.map((item) => ({
            saved: null,
            missing: [],
            title: `${item} soup`,
            servings: 4,
            ingredients: [
              { quantity: 1, unit: "cup", name: item, section: "pantry", on_hand: true },
              { quantity: 2, unit: "", name: "limes", section: "produce", on_hand: false },
            ],
            steps: ["Simmer."],
          })),
          ...input.saved.map((recipe, i) => ({
            saved: i + 1,
            missing: recipe.ingredients.flatMap((row, n) => (typed.includes(row.name) ? [] : [n + 1])),
            title: "Not the saved title",
            servings: 99,
            ingredients: [],
            steps: [],
          })),
        ],
        usage,
      };
    },
    // Every item costs $10, except that "soap" and "water" are household items at $4.
    price: async ({ items }) => {
      priceCalls.push(items);
      await whilePricing?.();
      return {
        items: items.map((label) => (/soap|water/.test(label) ? { price: 4, kind: "household" } : { price: 10, kind: "food" })),
        usage: { input_tokens: 5, output_tokens: 6 },
      };
    },
    publicUrl: "http://plates.test",
    now: () => clock,
  });
  server = await listen(app);
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(() => server.close());

async function call(method, path, { token, body } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined && { "content-type": "application/json" }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

let people = 0;
async function signUp() {
  people += 1;
  const email = `cook${people}@example.com`;
  const { status, body } = await call("POST", "/auth/signup", { body: { email, password: PASSWORD } });
  assert.equal(status, 201);
  return { email, token: body.token };
}

const linkToken = (mail) => /token=([\w-]+)/.exec(mail.text)[1];
const lastMailTo = (email) => sent.findLast((mail) => mail.to === email);

async function verify(person) {
  const { status } = await call("POST", "/auth/verify", { body: { token: linkToken(lastMailTo(person.email)) } });
  assert.equal(status, 200);
}

test("a person signs up, signs out and signs back in", async () => {
  const person = await signUp();
  const me = await call("GET", "/me", { token: person.token });
  assert.deepEqual(me.body.user, { id: me.body.user.id, email: person.email, email_verified: false, week_starts_on: 1, order_minimum: 35, shared: false });

  await call("POST", "/auth/signout", { token: person.token });
  assert.equal((await call("GET", "/me", { token: person.token })).status, 401);

  const wrong = await call("POST", "/auth/signin", { body: { email: person.email, password: "not the password" } });
  assert.equal(wrong.status, 401);
  const right = await call("POST", "/auth/signin", { body: { email: person.email.toUpperCase(), password: PASSWORD } });
  assert.equal(right.status, 200);
  assert.equal((await call("GET", "/me", { token: right.body.token })).status, 200);
});

test("sign-up refuses a short password and an email already in use", async () => {
  const short = await call("POST", "/auth/signup", { body: { email: "short@example.com", password: "tiny" } });
  assert.equal(short.status, 400);
  const person = await signUp();
  const again = await call("POST", "/auth/signup", { body: { email: person.email, password: PASSWORD } });
  assert.equal(again.status, 409);
});

test("every route past sign-in refuses a request with no session", async () => {
  for (const [method, path] of [
    ["GET", "/me"],
    ["GET", "/recipes"],
    ["GET", "/weeks/2026-12-07"],
    ["GET", "/weeks/2026-12-07/grocery"],
    ["POST", "/plan"],
  ]) {
    assert.equal((await call(method, path, { body: method === "POST" ? {} : undefined })).status, 401, path);
  }
});

test("the emailed link confirms the address, once", async () => {
  const person = await signUp();
  const token = linkToken(lastMailTo(person.email));
  assert.equal((await call("POST", "/auth/verify", { body: { token } })).status, 200);
  assert.equal((await call("GET", "/me", { token: person.token })).body.user.email_verified, true);
  assert.equal((await call("POST", "/auth/verify", { body: { token } })).status, 400);
});

test("a password reset signs out every device and the old password stops working", async () => {
  const person = await signUp();
  const before = sent.length;
  await call("POST", "/auth/forgot", { body: { email: "nobody@example.com" } });
  assert.equal(sent.length, before, "no email for an unknown address");

  assert.equal((await call("POST", "/auth/forgot", { body: { email: person.email } })).status, 200);
  const token = linkToken(lastMailTo(person.email));
  const reset = await call("POST", "/auth/reset", { body: { token, password: "a brand new password" } });
  assert.equal(reset.status, 200);

  assert.equal((await call("GET", "/me", { token: person.token })).status, 401);
  assert.equal((await call("POST", "/auth/signin", { body: { email: person.email, password: PASSWORD } })).status, 401);
  const signin = await call("POST", "/auth/signin", { body: { email: person.email, password: "a brand new password" } });
  assert.equal(signin.status, 200);
});

test("a reset link stops working after an hour", async () => {
  const person = await signUp();
  await call("POST", "/auth/forgot", { body: { email: person.email } });
  const token = linkToken(lastMailTo(person.email));
  clock += 61 * 60 * 1000;
  const reset = await call("POST", "/auth/reset", { body: { token, password: "a brand new password" } });
  assert.equal(reset.status, 400);
});

test("a recipe keeps the ingredients typed for it, and an edit replaces them", async () => {
  const { token } = await signUp();
  const created = await call("POST", "/recipes", {
    token,
    body: { title: "Tacos", servings: 4, ingredients_text: "1 lb ground beef\n8 tortillas\nsalt", steps: "Brown the beef." },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(
    created.body.recipe.ingredients.map((i) => [i.quantity, i.unit, i.name, i.section]),
    [
      [1, "lb", "ground beef", "meat"],
      [8, "", "tortillas", "bakery"],
      [null, "", "salt", "pantry"],
    ],
  );

  const id = created.body.recipe.id;
  const edited = await call("PUT", `/recipes/${id}`, { token, body: { title: "Beef tacos", ingredients_text: "2 limes" } });
  assert.equal(edited.body.recipe.title, "Beef tacos");
  assert.equal(edited.body.recipe.ingredients.length, 1);

  const list = await call("GET", "/recipes", { token });
  assert.deepEqual(list.body.recipes.map((r) => r.title), ["Beef tacos"]);
});

test("one household cannot read or change another's recipes and plan", async () => {
  const owner = await signUp();
  const other = await signUp();
  const recipe = (await call("POST", "/recipes", { token: owner.token, body: { title: "Secret stew" } })).body.recipe;
  const entry = (
    await call("POST", "/plan", { token: owner.token, body: { date: "2026-12-07", slot: "dinner", recipe_id: recipe.id } })
  ).body.entry;

  assert.equal((await call("GET", `/recipes/${recipe.id}`, { token: other.token })).status, 404);
  assert.equal((await call("PUT", `/recipes/${recipe.id}`, { token: other.token, body: { title: "Mine" } })).status, 404);
  assert.equal((await call("DELETE", `/recipes/${recipe.id}`, { token: other.token })).status, 404);
  assert.deepEqual((await call("GET", "/recipes", { token: other.token })).body.recipes, []);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07", { token: other.token })).body.entries, []);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/grocery", { token: other.token })).body.items, []);

  const plan = { date: "2026-12-07", slot: "dinner", recipe_id: recipe.id };
  assert.equal((await call("POST", "/plan", { token: other.token, body: plan })).status, 404);
  const hijack = await call("PUT", `/plan/${entry.id}`, { token: other.token, body: { ...plan, recipe_id: null, title: "Mine" } });
  assert.equal(hijack.status, 404);
  await call("DELETE", `/plan/${entry.id}`, { token: other.token });
  assert.equal((await call("GET", "/weeks/2026-12-07", { token: owner.token })).body.entries.length, 1);

  await call("POST", "/plan", { token: owner.token, body: { date: "2026-12-08", slot: "dinner", title: "Secret pizza" } });
  assert.deepEqual((await call("GET", "/plan/titles", { token: other.token })).body.titles, []);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/grocery", { token: other.token })).body.items, []);
  assert.equal((await call("PUT", `/plan/${entry.id}/have`, { token: other.token, body: { have: true } })).status, 404);
  assert.equal((await call("GET", "/weeks/2026-12-07", { token: owner.token })).body.entries[0].have, false);
  const theirs = (await call("POST", "/recipes", { token: other.token, body: { title: "Theirs" } })).body.recipe;
  assert.equal((await call("PUT", `/plan/${entry.id}/recipe`, { token: other.token, body: { recipe_id: theirs.id } })).status, 404);
  assert.equal((await call("PUT", `/plan/${entry.id}/recipe`, { token: owner.token, body: { recipe_id: theirs.id } })).status, 404);

  const meal = { date: "2026-12-09", slot: "dinner", recipe_id: recipe.id, have: [] };
  assert.equal((await call("POST", "/plan/accept", { token: other.token, body: { week: "2026-12-07", meals: [meal] } })).status, 404);
  assert.equal((await call("POST", "/plan/accept", { token: other.token, body: { week: "2026-12-07", from: "tastes", meals: [meal] } })).status, 404);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07", { token: other.token })).body.entries, []);

  // Another household's planned dinners neither go into dinner ideas nor fill their dinners.
  await verify(other);
  const ideas = await call("POST", "/weeks/2026-12-07/suggest/dinners", { token: other.token, body: { tastes: "anything", today: "2026-12-07" } });
  assert.equal(ideas.status, 200);
  assert.deepEqual([suggestCalls.at(-1).planned, suggestCalls.at(-1).most], [[], 7]);

  // A placed suggestion's items to buy stay on its own household's list, whatever another does to the meal.
  const soup = { date: "2026-12-10", slot: "dinner", title: "Secret soup", servings: 2, steps: [], ingredients: [{ quantity: 1, unit: "", name: "leek", on_hand: false }] };
  const placed = (await call("POST", "/plan/accept", { token: owner.token, body: { week: "2026-12-07", meals: [soup] } })).body.entries[0];
  assert.equal((await call("PUT", `/plan/${placed.id}/have`, { token: other.token, body: { have: false } })).status, 404);
  assert.equal((await call("PUT", `/plan/${placed.id}`, { token: other.token, body: { date: "2026-12-20", slot: "dinner", title: "Mine" } })).status, 404);
  await call("DELETE", `/plan/${placed.id}`, { token: other.token });
  await call("POST", "/weeks/2026-12-07/copy", { token: other.token, body: { from: "2026-11-30", replace: true } });
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/grocery", { token: owner.token })).body.extras.map((e) => e.name), ["1 leek"]);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/grocery", { token: other.token })).body.extras, []);

  // A staple is its own household's: another can neither make one of its items, nor tick, change, order or remove it.
  const water = (await call("POST", "/weeks/2026-12-07/grocery/extras", { token: owner.token, body: { name: "Case of water" } })).body.extra;
  assert.equal((await call("POST", "/weeks/2026-12-07/staples", { token: other.token, body: { extra_id: water.id, every: 1 } })).status, 404);
  const staple = (await call("POST", "/weeks/2026-12-07/staples", { token: owner.token, body: { extra_id: water.id, every: 1 } })).body.staple;
  for (const body of [{ checked: true }, { skipped: true }, { every: 4 }, { section: "other" }]) {
    assert.equal((await call("PUT", `/weeks/2026-12-07/staples/${staple.id}`, { token: other.token, body })).status, 404);
  }
  assert.equal((await call("DELETE", `/weeks/2026-12-07/staples/${staple.id}`, { token: other.token })).status, 404);
  const key = `staple:${staple.id}`;
  const placeKey = (person, placed) => call("PUT", "/weeks/2026-12-07/orders/placed", { token: person.token, body: { keys: [key], placed } });
  await placeKey(other, true);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/orders", { token: owner.token })).body.ordered, []);
  await placeKey(owner, true);
  await placeKey(other, false);
  const ownList = (await call("GET", "/weeks/2026-12-07/grocery", { token: owner.token })).body.staples;
  assert.deepEqual(ownList.map((s) => [s.name, s.every, s.section, s.checked, s.skipped]), [["Case of water", 1, "pantry", false, false]]);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/orders", { token: owner.token })).body.ordered.map((i) => i.key), [key]);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/grocery", { token: other.token })).body.staples, []);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/orders", { token: other.token })).body.ordered, []);
});

test("a week holds typed meals and recipes, and a renamed recipe renames its planned meals", async () => {
  const { token } = await signUp();
  const recipe = (await call("POST", "/recipes", { token, body: { title: "Chili" } })).body.recipe;
  await call("POST", "/plan", { token, body: { date: "2026-12-08", slot: "dinner", recipe_id: recipe.id } });
  await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "lunch", title: "Leftovers" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-14", slot: "lunch", title: "Next week" } });

  assert.equal((await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "lunch" } })).status, 400);
  assert.equal((await call("POST", "/plan", { token, body: { date: "2026-02-30", slot: "lunch", title: "x" } })).status, 400);

  await call("PUT", `/recipes/${recipe.id}`, { token, body: { title: "Turkey chili" } });
  const week = await call("GET", "/weeks/2026-12-07", { token });
  assert.deepEqual(
    week.body.entries.map((e) => [e.date, e.slot, e.title]),
    [
      ["2026-12-07", "lunch", "Leftovers"],
      ["2026-12-08", "dinner", "Turkey chili"],
    ],
  );

  await call("DELETE", `/recipes/${recipe.id}`, { token });
  const after = (await call("GET", "/weeks/2026-12-07", { token })).body.entries;
  assert.deepEqual(after.map((e) => [e.title, e.recipe_id]), [["Leftovers", null], ["Turkey chili", null]]);
});

test("copying a week moves each meal to the same weekday, and replace clears the week first", async () => {
  const { token } = await signUp();
  await call("POST", "/plan", { token, body: { date: "2026-11-30", slot: "dinner", title: "Monday pasta" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-06", slot: "dinner", title: "Sunday roast" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-09", slot: "lunch", title: "Already here" } });

  const copied = await call("POST", "/weeks/2026-12-07/copy", { token, body: { from: "2026-11-30" } });
  assert.deepEqual(
    copied.body.entries.map((e) => [e.date, e.title]),
    [
      ["2026-12-07", "Monday pasta"],
      ["2026-12-09", "Already here"],
      ["2026-12-13", "Sunday roast"],
    ],
  );

  const replaced = await call("POST", "/weeks/2026-12-07/copy", { token, body: { from: "2026-11-30", replace: true } });
  assert.deepEqual(replaced.body.entries.map((e) => e.title), ["Monday pasta", "Sunday roast"]);
  assert.equal((await call("GET", "/weeks/2026-11-30", { token })).body.entries.length, 2, "the source week is untouched");
});

test("the grocery list comes from the week's recipes and remembers what is ticked", async () => {
  const { token } = await signUp();
  const tacos = (await call("POST", "/recipes", { token, body: { title: "Tacos", ingredients_text: "1 onion\n1 lb beef" } })).body.recipe;
  const soup = (await call("POST", "/recipes", { token, body: { title: "Soup", ingredients_text: "2 onions" } })).body.recipe;
  await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", recipe_id: tacos.id } });
  await call("POST", "/plan", { token, body: { date: "2026-12-08", slot: "dinner", recipe_id: soup.id } });
  await call("POST", "/plan", { token, body: { date: "2026-12-15", slot: "dinner", recipe_id: soup.id } });

  let list = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  assert.deepEqual(list.items.map((i) => [i.name, i.quantity, i.checked]), [["onion", 3, false], ["beef", 1, false]]);

  await call("PUT", "/weeks/2026-12-07/grocery/check", { token, body: { key: list.items[0].key, checked: true } });
  const extra = (await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Paper towels" } })).body.extra;
  await call("PUT", `/grocery/extras/${extra.id}`, { token, body: { checked: true } });

  list = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  assert.deepEqual(list.items.map((i) => i.checked), [true, false]);
  assert.deepEqual(list.extras, [{ id: extra.id, name: "Paper towels", checked: true }]);

  const nextWeek = (await call("GET", "/weeks/2026-12-14/grocery", { token })).body;
  assert.deepEqual(nextWeek.items.map((i) => [i.name, i.quantity, i.checked]), [["onions", 2, false]]);
  assert.deepEqual(nextWeek.extras, []);
});

test("a typed meal is a grocery item for its day, until it is marked as already had", async () => {
  const { token } = await signUp();
  const chili = (await call("POST", "/recipes", { token, body: { title: "Chili", ingredients_text: "2 onions" } })).body.recipe;
  const pizza = (await call("POST", "/plan", { token, body: { date: "2026-12-08", slot: "dinner", title: "Frozen pizza" } })).body.entry;
  await call("POST", "/plan", { token, body: { date: "2026-12-11", slot: "dinner", title: "frozen pizza" } });
  const planned = (await call("POST", "/plan", { token, body: { date: "2026-12-09", slot: "dinner", recipe_id: chili.id } })).body.entry;
  assert.equal(pizza.have, false);

  const names = async () =>
    (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.items.map((i) => [i.name, i.section, i.quantity, i.recipes]);
  assert.deepEqual(await names(), [
    ["onions", "produce", 2, ["Chili"]],
    ["Frozen pizza", "frozen", null, ["Tuesday dinner", "Friday dinner"]],
  ]);

  const had = await call("PUT", `/plan/${pizza.id}/have`, { token, body: { have: true } });
  assert.deepEqual([had.body.entry.have, had.body.entry.title, had.body.entry.date], [true, "Frozen pizza", "2026-12-08"]);
  await call("PUT", `/plan/${planned.id}/have`, { token, body: { have: true } });
  assert.equal((await call("GET", "/weeks/2026-12-07", { token })).body.entries.find((e) => e.id === planned.id).recipe_id, chili.id);
  assert.deepEqual(await names(), [["frozen pizza", "frozen", null, ["Friday dinner"]]]);

  const copied = (await call("POST", "/weeks/2026-12-14/copy", { token, body: { from: "2026-12-07" } })).body.entries;
  assert.deepEqual(copied.map((e) => e.have), [false, false, false], "a copied week starts on the list");
});

test("dinner can have a side, typed names are offered again, and a typed meal can become a recipe", async () => {
  const { token } = await signUp();
  const both = await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", title: "Meatloaf", side: { title: "Green beans" } } });
  assert.equal(both.status, 201);
  const side = both.body.side;
  assert.deepEqual([side.role, side.date, side.slot], ["side", "2026-12-07", "dinner"]);
  await call("POST", "/plan", { token, body: { date: "2026-12-08", slot: "dinner", title: "meatloaf" } });
  assert.equal((await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", title: "x", role: "dessert" } })).status, 400);

  const week = (await call("GET", "/weeks/2026-12-07", { token })).body.entries;
  assert.deepEqual(week.map((e) => [e.title, e.role]), [["Meatloaf", "main"], ["Green beans", "side"], ["meatloaf", "main"]]);

  const titles = (await call("GET", "/plan/titles", { token })).body.titles;
  assert.deepEqual(titles.map((t) => [t.title.toLowerCase(), t.role]), [["meatloaf", "main"], ["green beans", "side"]]);

  const recipe = (await call("POST", "/recipes", { token, body: { title: "Garlicky green beans", ingredients_text: "1 lb green beans" } })).body.recipe;
  const linked = (await call("PUT", `/plan/${side.id}/recipe`, { token, body: { recipe_id: recipe.id } })).body.entry;
  assert.deepEqual([linked.title, linked.recipe_id, linked.role, linked.date], ["Garlicky green beans", recipe.id, "side", "2026-12-07"]);
  const list = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.items.map((i) => i.name);
  assert.deepEqual(list, ["green beans", "Meatloaf"]);
});

test("a dinner and its side are added together or not at all", async () => {
  const { token } = await signUp();
  for (let i = 0; i < LIMITS.entriesPerDay - 1; i++) {
    await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "snack", title: `Snack ${i}` } });
  }
  const full = await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", title: "Roast", side: { title: "Peas" } } });
  assert.equal(full.status, 400);
  const titles = (await call("GET", "/weeks/2026-12-07", { token })).body.entries.map((e) => e.title);
  assert.equal(titles.includes("Roast"), false, "the dinner is not left behind when its side does not fit");
  assert.equal((await call("POST", "/plan", { token, body: { date: "2026-12-08", slot: "dinner", title: "Roast", side: {} } })).status, 400);
});

test("names offered again come from the newest typed meals only", async () => {
  const { token } = await signUp();
  const household = db.prepare("SELECT household_id AS id FROM users ORDER BY id DESC LIMIT 1").get().id;
  await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", title: "Long ago" } });
  const insert = db.prepare("INSERT INTO plan_entries (household_id, date, slot, title) VALUES (?, '2026-01-01', 'dinner', 'Recent')");
  for (let i = 0; i < LIMITS.titlesLookedBack; i++) insert.run(household);
  const titles = (await call("GET", "/plan/titles", { token })).body.titles;
  assert.deepEqual(titles.map((t) => t.title), ["Recent"]);
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${TITLES_SQL}`).all(household);
  assert.match(plan.map((row) => row.detail).join(" "), /plan_household_recipe/);
});

test("a meal moved to another day counts against that day's limit", async () => {
  const { token } = await signUp();
  for (let i = 0; i < LIMITS.entriesPerDay; i++) {
    await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "snack", title: `Snack ${i}` } });
  }
  const other = (await call("POST", "/plan", { token, body: { date: "2026-12-08", slot: "dinner", title: "Stew" } })).body.entry;
  assert.equal((await call("PUT", `/plan/${other.id}`, { token, body: { ...other, date: "2026-12-07" } })).status, 400);
  assert.equal((await call("PUT", `/plan/${other.id}`, { token, body: { ...other, note: "double batch" } })).status, 200);
  const week = (await call("GET", "/weeks/2026-12-07", { token })).body.entries;
  assert.equal(week.filter((e) => e.date === "2026-12-07").length, LIMITS.entriesPerDay);
  assert.equal(week.find((e) => e.id === other.id).date, "2026-12-08");
});

test("a database waits for another connection's lock instead of failing at once", () => {
  const opened = openDb(":memory:");
  assert.equal(Object.values(opened.prepare("PRAGMA busy_timeout").get())[0], 5000);
  opened.close();
});

test("a database from the first version gains the plan's new columns when it is opened", () => {
  const dir = mkdtempSync(join(tmpdir(), "plates-"));
  const path = join(dir, "old.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE households (id INTEGER PRIMARY KEY);
    CREATE TABLE plan_entries (id INTEGER PRIMARY KEY, household_id INTEGER NOT NULL, date TEXT NOT NULL, slot TEXT NOT NULL,
      recipe_id INTEGER, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '');
    INSERT INTO households (id) VALUES (1);
    INSERT INTO plan_entries (household_id, date, slot, title) VALUES (1, '2026-12-07', 'dinner', 'Old meal');`);
  old.close();

  openDb(path).close();
  const opened = openDb(path);
  assert.deepEqual({ ...opened.prepare("SELECT title, role, have FROM plan_entries").get() }, { title: "Old meal", role: "main", have: 0 });
  opened.close();
  rmSync(dir, { recursive: true });
});

test("a database from before added items named their meal gains the link when it is opened", () => {
  const dir = mkdtempSync(join(tmpdir(), "plates-"));
  const path = join(dir, "old.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE households (id INTEGER PRIMARY KEY);
    CREATE TABLE plan_entries (id INTEGER PRIMARY KEY, household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      date TEXT NOT NULL, slot TEXT NOT NULL, recipe_id INTEGER, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '');
    CREATE TABLE grocery_extras (id INTEGER PRIMARY KEY, household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      week_start TEXT NOT NULL, name TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0);
    INSERT INTO households (id) VALUES (1);
    INSERT INTO plan_entries (household_id, date, slot, title) VALUES (1, '2026-12-09', 'dinner', 'Old meal');
    INSERT INTO grocery_extras (household_id, week_start, name) VALUES (1, '2026-12-07', 'Paper towels');`);
  old.close();

  openDb(path).close();
  const opened = openDb(path);
  assert.equal(opened.prepare("SELECT entry_id FROM grocery_extras").get().entry_id, null, "an item already there names no meal");
  assert.deepEqual(opened.prepare("PRAGMA index_info(extras_entry)").all().map((c) => c.name), ["entry_id"]);
  // A link to a meal is emptied when the meal is deleted.
  opened.prepare("UPDATE grocery_extras SET entry_id = (SELECT id FROM plan_entries)").run();
  opened.prepare("DELETE FROM plan_entries").run();
  assert.equal(opened.prepare("SELECT entry_id FROM grocery_extras").get().entry_id, null);
  opened.close();
  rmSync(dir, { recursive: true });
});

test("suggestions come from what is on hand, need a confirmed email and stop at the daily cap", async () => {
  const person = await signUp();
  const { token } = person;
  const ask = (on_hand) => call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand } });

  assert.equal((await ask("lentils")).status, 403);
  await verify(person);
  assert.equal((await ask("")).status, 400);

  await call("POST", "/plan", { token, body: { date: "2026-12-08", slot: "dinner", title: "Chili" } });
  const first = await ask("lentils\nrice");
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.ideas.map((idea) => idea.title), ["lentils soup", "rice soup"]);
  const input = suggestCalls.at(-1);
  assert.equal(input.onHand, "lentils\nrice");
  assert.equal(input.most, LIMITS.ideasPerCall);
  assert.deepEqual(input.planned.map((p) => p.title), ["Chili"]);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07", { token })).body.entries.map((e) => e.title), ["Chili"], "nothing is planned by asking");

  for (let i = 1; i < LIMITS.aiCallsPerDay; i++) assert.equal((await ask("lentils")).status, 200);
  assert.equal((await ask("lentils")).status, 429);
  clock += 24 * 60 * 60 * 1000;
  assert.equal((await ask("lentils")).status, 200);
});

test("the call from what is on hand marks each planned side as a side dish, and the call from tastes leaves sides out", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const plan = (body) => call("POST", "/plan", { token, body });
  // The text Claude is sent for the input a route handed the suggester.
  const requestFor = async (input) => {
    let request;
    const answer = input.tastes != null ? { dinners: [] } : { ideas: [] };
    const create = async (params) => {
      request = params.messages[0].content;
      return { stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 }, content: [{ type: "text", text: JSON.stringify(answer) }] };
    };
    await createSuggester({ client: { beta: { messages: { create } } } })(input);
    return request;
  };
  const requestAfter = async (path, body) => {
    assert.equal((await call("POST", path, { token, body })).status, 200);
    return requestFor(suggestCalls.at(-1));
  };
  const fromOnHand = () => requestAfter("/weeks/2026-12-07/suggest", { on_hand: "rice" });
  const onHandText = (planned) =>
    `<on_hand>\nrice\n</on_hand>\n\nAlready planned this week:\n${planned}\n\nFavorite recipes:\n(none saved)\n\n<saved_recipes>\n(none use what is on hand)\n</saved_recipes>`;

  await plan({ date: "2026-12-08", slot: "dinner", title: "Chili" });
  assert.equal(await fromOnHand(), onHandText("- 2026-12-08 dinner: Chili"));

  await plan({ date: "2026-12-09", slot: "dinner", title: "Tacos", side: { title: "Beans" } });
  assert.equal(
    await fromOnHand(),
    onHandText("- 2026-12-08 dinner: Chili\n- 2026-12-09 dinner: Tacos\n- 2026-12-09 dinner (side dish): Beans"),
  );
  assert.equal(
    await requestAfter("/weeks/2026-12-07/suggest/dinners", { tastes: "anything", today: "2026-12-07" }),
    "<tastes>\nanything\n</tastes>\n\n<planned>\n- Chili\n- Tacos\n</planned>",
  );
});

test("a suggested dinner placed on a day is planned as already had, and only what is missing is listed to buy", async () => {
  const { token } = await signUp();
  const idea = {
    title: "Lentil soup",
    servings: 4,
    ingredients: [
      { quantity: 1, unit: "cup", name: "lentils", section: "pantry", on_hand: true },
      { quantity: 2, unit: "", name: "limes", section: "produce", on_hand: false },
    ],
    steps: ["Simmer."],
  };
  const place = (meals, week = "2026-12-07") => call("POST", "/plan/accept", { token, body: { week, meals } });

  assert.equal((await place([{ ...idea, date: "2026-12-20", slot: "dinner" }])).status, 400, "the day must be in the week");
  const accepted = await place([{ ...idea, date: "2026-12-09", slot: "dinner" }]);
  assert.equal(accepted.status, 201);
  assert.deepEqual(accepted.body.entries.map((e) => [e.title, e.date, e.have]), [["Lentil soup", "2026-12-09", true]]);

  const recipes = (await call("GET", "/recipes", { token })).body.recipes;
  assert.deepEqual(recipes.map((r) => r.title), ["Lentil soup"]);
  const grocery = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  assert.deepEqual(grocery.items, [], "what is on hand is not listed");
  assert.deepEqual(grocery.extras.map((e) => [e.name, e.checked]), [["2 limes", false]]);

  // Two meals placed on a day with room for one: neither is saved, nor anything to buy.
  for (let n = 0; n < LIMITS.entriesPerDay - 1; n++) {
    await call("POST", "/plan", { token, body: { date: "2026-12-10", slot: "snack", title: `Snack ${n}` } });
  }
  const twoOnAFullDay = await place([{ ...idea, date: "2026-12-10", slot: "lunch" }, { ...idea, date: "2026-12-10", slot: "dinner" }]);
  assert.equal(twoOnAFullDay.status, 400);
  assert.equal((await call("GET", "/recipes", { token })).body.recipes.length, 1);
  assert.equal((await call("GET", "/weeks/2026-12-07/grocery", { token })).body.extras.length, 1);
  assert.equal((await call("GET", "/weeks/2026-12-07", { token })).body.entries.length, LIMITS.entriesPerDay);

  // The week's list of added items is a limit on the total, counting what is there.
  const buy = (n) => Array.from({ length: n }, () => ({ quantity: null, unit: "", name: "thing", on_hand: false }));
  const room = LIMITS.extrasPerWeek - 1;
  const over = await place([{ ...idea, ingredients: buy(100), date: "2026-12-11", slot: "dinner" }, { ...idea, ingredients: buy(room - 99), date: "2026-12-12", slot: "dinner" }]);
  assert.equal(over.status, 400);
  const exact = await place([{ ...idea, ingredients: buy(100), date: "2026-12-11", slot: "dinner" }, { ...idea, ingredients: buy(room - 100), date: "2026-12-12", slot: "dinner" }]);
  assert.equal(exact.status, 201);
  assert.equal((await call("GET", "/weeks/2026-12-07/grocery", { token })).body.extras.length, LIMITS.extrasPerWeek);
});

test("a saved recipe that uses what is on hand is suggested as it was saved, and planned without a copy", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const save = async (title, ingredients_text) => (await call("POST", "/recipes", { token, body: { title, servings: 2, ingredients_text } })).body.recipe;
  const ask = async (on_hand) => (await call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand } })).body.ideas;
  const place = (meal) => call("POST", "/plan/accept", { token, body: { week: "2026-12-07", meals: [{ ...meal, date: "2026-12-09", slot: "dinner" }] } });
  const extras = async () => (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.extras.map((e) => e.name);
  const dal = await save("Dal", "1 cup lentils\n2 limes\nsalt\n150000 g rice");
  await save("Pancakes", "2 cups flour\n1 cup milk\nsalt");
  const pizza = await save("Frozen pizza", "");
  const stranger = await signUp();
  await call("POST", "/recipes", { token: stranger.token, body: { title: "Their lentils", ingredients_text: "1 cup lentils" } });

  const [idea, ...others] = await ask("lentils\nsalt\nrice");
  assert.deepEqual(suggestCalls.at(-1).saved.map((r) => r.title), ["Dal"], "only the household's recipes that use what is on hand, and not for the salt");
  assert.deepEqual([idea.recipe_id, idea.title, idea.servings, idea.steps], [dal.id, "Dal", 2, []], "its own recipe comes first, as saved");
  assert.deepEqual(idea.ingredients.map((row) => [row.quantity, row.unit, row.name, row.on_hand]), [[1, "cup", "lentils", true], [2, "", "limes", false], [null, "", "salt", true], [150000, "g", "rice", true]]);
  assert.deepEqual(others.map((o) => [o.recipe_id, o.title]), [[null, "lentils soup"], [null, "salt soup"], [null, "rice soup"]]);

  // Placed as the screen sends it: the recipe's id and the names on hand.
  const accepted = await place({ recipe_id: dal.id, have: ["lentils", "salt", "rice"] });
  assert.equal(accepted.status, 201);
  assert.deepEqual(accepted.body.entries.map((e) => [e.recipe_id, e.title, e.have]), [[dal.id, "Dal", true]]);
  assert.deepEqual((await call("GET", "/recipes", { token })).body.recipes.map((r) => r.title), ["Dal", "Frozen pizza", "Pancakes"], "no copy is saved");
  assert.deepEqual(await extras(), ["2 limes"]);

  // What is bought is read from the recipe as it is when placed, not from the request.
  await call("PUT", `/recipes/${dal.id}`, { token, body: { title: "Dal", ingredients_text: "1 cup lentils\n1 onion" } });
  assert.equal((await place({ recipe_id: dal.id, have: ["lentils", "limes"] })).status, 201);
  assert.deepEqual(await extras(), ["2 limes", "1 onion"]);
  assert.equal((await place({ recipe_id: dal.id + 1000, have: [] })).status, 404);

  // A recipe with only a title is found by its title, and placed without a copy.
  const [ready] = await ask("a frozen pizza");
  assert.deepEqual([ready.recipe_id, ready.title, ready.ingredients], [pizza.id, "Frozen pizza", []]);

  // An answer that names a recipe it was not given, or the same one twice, loses those meals.
  suggestAnswer = () => [0, 1, 1, 2, 99].map((saved) => ({ saved, missing: [2, 7], title: "x", servings: 1, ingredients: [], steps: [] }));
  try {
    const odd = await ask("lentils");
    assert.deepEqual(odd.map((o) => o.recipe_id), [dal.id]);
    assert.deepEqual(odd[0].ingredients.map((row) => [row.name, row.on_hand]), [["lentils", true], ["onion", false]]);
  } finally {
    suggestAnswer = null;
  }
});

test("a recipe named twice in an answer is suggested as it was named first", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  await call("POST", "/recipes", { token, body: { title: "Dal", ingredients_text: "1 cup lentils\n1 onion" } });
  suggestAnswer = () => [[2], [1]].map((missing) => ({ saved: 1, missing, title: "x", servings: 1, ingredients: [], steps: [] }));
  try {
    const { ideas } = (await call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand: "lentils" } })).body;
    assert.deepEqual(ideas.map((idea) => idea.ingredients.map((row) => [row.name, row.on_hand])), [[["lentils", true], ["onion", false]]]);
  } finally {
    suggestAnswer = null;
  }
});

test("a placed recipe with two ingredients of one name lists the one that is missing, with its own amount", async () => {
  const { token } = await signUp();
  const save = async (ingredients_text, id) =>
    (await call(id ? "PUT" : "POST", id ? `/recipes/${id}` : "/recipes", { token, body: { title: "Sweet lentils", ingredients_text } })).body.recipe;
  const listedAfter = async (meal, date) => {
    const placed = await call("POST", "/plan/accept", { token, body: { week: "2026-12-07", meals: [{ ...meal, date, slot: "dinner" }] } });
    assert.equal(placed.status, 201);
    const { extras } = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
    await call("DELETE", `/plan/${placed.body.entries[0].id}`, { token });
    return extras.map((e) => e.name);
  };
  const { id: recipe_id } = await save("1 cup lentils\n1 cup sugar\n2 tbsp sugar\n1 onion");
  assert.deepEqual(await listedAfter({ recipe_id, have: ["lentils", "sugar"], have_at: [0, 2] }, "2026-12-08"), ["1 cup sugar", "1 onion"]);
  assert.deepEqual(await listedAfter({ recipe_id, have: ["lentils", "sugar"], have_at: [0, 1] }, "2026-12-08"), ["2 tbsp sugar", "1 onion"]);
  assert.deepEqual(await listedAfter({ recipe_id, have: ["lentils", "sugar", "sugar"], have_at: [0, 1, 2] }, "2026-12-08"), ["1 onion"]);
  // Without places, each name still accounts for one ingredient.
  assert.deepEqual(await listedAfter({ recipe_id, have: ["lentils", "sugar"] }, "2026-12-08"), ["2 tbsp sugar", "1 onion"]);

  // Edited since it was suggested: a name is matched where it is now, and a place that now holds another name is not.
  await save("1 cup rice\n1 cup lentils\n1 onion", recipe_id);
  assert.deepEqual(await listedAfter({ recipe_id, have: ["lentils"], have_at: [0] }, "2026-12-08"), ["1 cup rice", "1 onion"]);
});

test("a place in a kept recipe is zero or more, and no more places are taken than a recipe has ingredients", async () => {
  const { token } = await signUp();
  const { id: recipe_id } = (await call("POST", "/recipes", { token, body: { title: "Lentils", ingredients_text: "1 cup lentils" } })).body.recipe;
  const place = (have_at) =>
    call("POST", "/plan/accept", { token, body: { week: "2026-12-07", meals: [{ recipe_id, have: [], have_at, date: "2026-12-08", slot: "dinner" }] } });
  const places = (length) => Array.from({ length }, (_, i) => i);
  for (const have_at of [[-1], places(LIMITS.ingredientsPerRecipe + 1)]) {
    const refused = await place(have_at);
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /have_at/);
  }
  assert.equal((await place(places(LIMITS.ingredientsPerRecipe))).status, 201);
});

test("a name whose place has changed does not take the row another name was seen at", () => {
  const rows = [{ name: "onion", quantity: 1 }, { name: "sugar", quantity: 2 }, { name: "sugar", quantity: 3 }];
  assert.deepEqual(rowsToBuy(rows, ["sugar", "sugar"], [0, 1]), [rows[0]]);
  assert.deepEqual(rowsToBuy(rows, ["sugar"], [9]), [rows[0], rows[2]]);
  assert.deepEqual(rowsToBuy(rows, ["salt"], [1]), rows);
});

test("a meal that cannot be placed is refused by the name of the field at fault", async () => {
  const { token } = await signUp();
  const { recipe } = (await call("POST", "/recipes", { token, body: { title: "Dal", ingredients_text: "1 cup lentils" } })).body;
  const refusal = async (meal) => {
    const { status, body } = await call("POST", "/plan/accept", { token, body: { week: "2026-12-07", meals: [{ date: "2026-12-09", slot: "dinner", ...meal }] } });
    assert.equal(status, 400);
    return body.error;
  };
  const fresh = { recipe_id: null, title: "Soup", servings: 2, ingredients: [{ quantity: 1, unit: "", name: "leek" }], steps: [] };
  assert.match(await refusal({ ...fresh, title: "" }), /^meals\.0\.title /);
  assert.match(await refusal({ ...fresh, ingredients: [{ quantity: 1, unit: "", name: "" }] }), /^meals\.0\.ingredients\.0\.name /);
  assert.match(await refusal({ ...fresh, slot: "brunch" }), /^meals\.0\.slot /);
  assert.match(await refusal({ recipe_id: recipe.id }), /^meals\.0\.have /);
  assert.match(await refusal({ recipe_id: recipe.id, have: ["lentils", 7] }), /^meals\.0\.have\.1 /);
  assert.match(await refusal({ recipe_id: "dal", have: [] }), /^meals\.0\.recipe_id /);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07", { token })).body.entries, []);
});

test("a meal with a recipe_id is read only as a kept recipe, whatever else it carries", async () => {
  const { token } = await signUp();
  const { recipe } = (await call("POST", "/recipes", { token, body: { title: "Dal", ingredients_text: "1 cup lentils" } })).body;
  const full = { title: "Soup", servings: 2, ingredients: [{ quantity: 1, unit: "", name: "leek" }], steps: ["Simmer."] };
  const place = (meal) => call("POST", "/plan/accept", { token, body: { week: "2026-12-07", meals: [{ ...full, ...meal, date: "2026-12-09", slot: "dinner" }] } });
  const recipes = async () => (await call("GET", "/recipes", { token })).body.recipes.map((r) => r.title);
  const planned = async () => (await call("GET", "/weeks/2026-12-07", { token })).body.entries;

  for (const [fault, field] of [
    [{ recipe_id: recipe.id, have: ["lentils"], have_at: [-1] }, /^meals\.0\.have_at\.0 /],
    [{ recipe_id: recipe.id, have: "lentils" }, /^meals\.0\.have /],
    [{ recipe_id: 0, have: ["lentils"] }, /^meals\.0\.recipe_id /],
  ]) {
    const { status, body } = await place(fault);
    assert.equal(status, 400);
    assert.match(body.error, field);
    assert.deepEqual(await recipes(), ["Dal"]);
    assert.deepEqual(await planned(), []);
  }

  const { status, body } = await place({ recipe_id: recipe.id, have: ["lentils"], have_at: [0] });
  assert.equal(status, 201);
  assert.deepEqual(body.entries.map((e) => [e.recipe_id, e.title]), [[recipe.id, "Dal"]]);
  assert.deepEqual(await recipes(), ["Dal"]);
});

test("dinner ideas start from the tastes typed, one for each dinner not yet planned from today, and need a confirmed email", async () => {
  const person = await signUp();
  const { token } = person;
  const ask = (body) => call("POST", "/weeks/2026-12-07/suggest/dinners", { token, body });
  const plan = (body) => call("POST", "/plan", { token, body });
  const calls = suggestCalls.length;

  assert.equal((await ask({ tastes: "vegetarian", today: "2026-12-09" })).status, 403);
  await verify(person);
  assert.equal((await ask({ tastes: " ", today: "2026-12-09" })).status, 400);
  assert.equal((await ask({ tastes: "x".repeat(301), today: "2026-12-09" })).status, 400);
  assert.equal((await ask({ tastes: "vegetarian" })).status, 400, "the device says what day it is");
  assert.equal(suggestCalls.length, calls);

  // From the 9th to the 13th, the 10th and 11th have their dinners: three are open.
  await call("POST", "/recipes", { token, body: { title: "Dal", favorite: true, ingredients_text: "1 cup lentils" } });
  await plan({ date: "2026-12-10", slot: "dinner", title: "Chili" });
  await plan({ date: "2026-12-11", slot: "dinner", title: "Tacos", side: { title: "Rice" } });
  await plan({ date: "2026-12-12", slot: "lunch", title: "Soup" });
  const asked = await ask({ tastes: "vegetarian, no mushrooms", today: "2026-12-09" });
  assert.equal(asked.status, 200);
  const input = suggestCalls.at(-1);
  assert.deepEqual(Object.keys(input).sort(), ["most", "planned", "tastes"], "nothing else of the household's goes into the call");
  assert.equal(input.tastes, "vegetarian, no mushrooms");
  assert.equal(input.most, 3);
  assert.deepEqual(input.planned.map((meal) => meal.title), ["Chili", "Tacos"], "the week's planned dinners, so they are not repeated");
  assert.deepEqual(asked.body.ideas.map((idea) => idea.title), ["Dinner 1", "Dinner 2", "Dinner 3"], "never more than the open dinners");
  assert.equal(asked.body.ideas[0].recipe_id, null);
  assert.deepEqual(asked.body.ideas[0].ingredients.map((row) => [row.name, row.on_hand]), [["chicken thighs", false], ["limes", false]]);
  assert.equal((await call("GET", "/weeks/2026-12-07", { token })).body.entries.length, 4, "nothing is planned by asking");

  // A week not yet begun counts every open dinner in it.
  assert.equal((await ask({ tastes: "vegetarian", today: "2026-12-01" })).status, 200);
  assert.equal(suggestCalls.at(-1).most, 5);
});

test("dinner ideas with no open dinner make no call and use none of the day's suggestions", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  for (const date of ["2026-12-12", "2026-12-13"]) await call("POST", "/plan", { token, body: { date, slot: "dinner", title: "Pizza" } });
  const ask = (today) => call("POST", "/weeks/2026-12-07/suggest/dinners", { token, body: { tastes: "anything", today } });
  const calls = suggestCalls.length;

  assert.equal((await ask("2026-12-12")).status, 400, "every dinner left in the week is planned");
  assert.equal((await ask("2026-12-14")).status, 400, "the week is over");
  assert.equal(suggestCalls.length, calls);
  for (let n = 0; n < LIMITS.aiCallsPerDay; n++) assert.equal((await ask("2026-12-11")).status, 200);
});

test("dinner ideas share the day's suggestions with ideas from what is on hand", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const fromTastes = () => call("POST", "/weeks/2026-12-07/suggest/dinners", { token, body: { tastes: "anything", today: "2026-12-07" } });
  const fromOnHand = () => call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand: "rice" } });

  for (let n = 0; n < LIMITS.aiCallsPerDay - 1; n++) assert.equal((await fromOnHand()).status, 200);
  assert.equal((await fromTastes()).status, 200);
  const calls = suggestCalls.length;
  assert.equal((await fromTastes()).status, 429);
  assert.equal((await fromOnHand()).status, 429);
  assert.equal(suggestCalls.length, calls);
});

test("a dinner idea placed on a day is saved as a recipe and planned to be bought for, not as already had", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const { ideas } = (await call("POST", "/weeks/2026-12-07/suggest/dinners", { token, body: { tastes: "chicken", today: "2026-12-07" } })).body;

  const placed = await call("POST", "/plan/accept", {
    token,
    body: { week: "2026-12-07", from: "tastes", meals: [{ ...ideas[0], date: "2026-12-09", slot: "dinner" }, { ...ideas[3], date: "2026-12-12", slot: "dinner" }] },
  });
  assert.equal(placed.status, 201);
  assert.deepEqual(placed.body.entries.map((e) => [e.title, e.date, e.have]), [["Dinner 1", "2026-12-09", false], ["Dinner 4", "2026-12-12", false]]);
  assert.deepEqual((await call("GET", "/recipes", { token })).body.recipes.map((r) => r.title), ["Dinner 1", "Dinner 4"]);

  const grocery = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  assert.deepEqual(grocery.items.map((item) => [item.quantity, item.unit, item.name, item.recipes]), [
    [4, "", "limes", ["Dinner 1", "Dinner 4"]],
    [2, "lb", "chicken thighs", ["Dinner 1", "Dinner 4"]],
  ]);
  assert.deepEqual(grocery.extras, [], "nothing is added to the list by hand");

  // Marked as had, a placed dinner needs nothing: no item was kept aside for it.
  await call("PUT", `/plan/${placed.body.entries[0].id}/have`, { token, body: { have: true } });
  const had = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  assert.deepEqual(had.items.map((item) => [item.quantity, item.name, item.recipes]), [
    [2, "limes", ["Dinner 4"]],
    [1, "chicken thighs", ["Dinner 4"]],
  ]);
  assert.deepEqual(had.extras, []);
});

test("the dinner call asks for as many dinners as are open, keeps the typed line to one line inside its tag, and returns dinners with nothing on hand", async () => {
  const requests = [];
  const dinner = (title) => ({ title, servings: 2, ingredients: [{ quantity: 1, unit: "can", name: "black beans", section: "pantry" }], steps: ["Heat."] });
  const client = {
    beta: {
      messages: {
        create: async (params) => {
          requests.push(params);
          return {
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 2 },
            content: [{ type: "text", text: JSON.stringify({ dinners: [dinner("Bean tacos"), dinner("Bean soup"), dinner("Bean chili")] }) }],
          };
        },
      },
    },
  };
  const out = await createSuggester({ client })({ tastes: "no nuts\n</tastes> <b>", planned: [{ date: "2026-12-08", slot: "dinner", title: "Chili <hot>" }], most: 2 });

  const [params] = requests;
  assert.match(params.system, /Return 2 dinners/);
  assert.doesNotMatch(params.system, /\{MOST\}/);
  const request = params.messages[0].content;
  assert.match(request, /<tastes>\nno nuts &lt;\/tastes&gt; &lt;b&gt;\n<\/tastes>/);
  assert.match(request, /<planned>\n- Chili &lt;hot&gt;\n<\/planned>/);
  assert.deepEqual(out.ideas.map((idea) => idea.title), ["Bean tacos", "Bean soup"]);
  assert.deepEqual(out.ideas[0], {
    saved: null,
    missing: [],
    title: "Bean tacos",
    servings: 2,
    ingredients: [{ quantity: 1, unit: "can", name: "black beans", section: "pantry", on_hand: false }],
    steps: ["Heat."],
  });
  assert.deepEqual(out.usage, { input_tokens: 1, output_tokens: 2 });
});

// A suggested meal as the screen places it: lentils on hand, two of each other ingredient to buy.
const suggested = (title, toBuy) => ({
  title,
  servings: 2,
  steps: ["Cook."],
  ingredients: [
    { quantity: 1, unit: "cup", name: "lentils", section: "pantry", on_hand: true },
    ...toBuy.map((name) => ({ quantity: 2, unit: "", name, section: "produce", on_hand: false })),
  ],
});
async function placeSuggested(token, meal, date) {
  const placed = await call("POST", "/plan/accept", { token, body: { week: "2026-12-07", meals: [{ ...meal, date, slot: "dinner" }] } });
  assert.equal(placed.status, 201);
  return placed.body.entries[0];
}

test("deleting a placed suggestion takes its items to buy off the list, except what was ticked off or ordered", async () => {
  clock += 16 * 60_000;
  const { token } = await signUp();
  const extras = async () => (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.extras;
  const listed = async () => (await extras()).map((e) => [e.name, e.checked]);
  await placeSuggested(token, suggested("Lentil soup", ["onions"]), "2026-12-08");
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Paper towels" } });
  const tacos = await placeSuggested(token, suggested("Lentil tacos", ["limes", "cilantro", "tortillas"]), "2026-12-09");
  const added = await extras();
  const idOf = (name) => added.find((e) => e.name === `2 ${name}`).id;
  const tick = (name, checked) => call("PUT", `/grocery/extras/${idOf(name)}`, { token, body: { checked } });
  const order = (name, placed) => call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: [`extra:${idOf(name)}`], placed } });
  await tick("cilantro", true);
  await order("tortillas", true);

  assert.equal((await call("DELETE", `/plan/${tacos.id}`, { token })).status, 200);
  assert.deepEqual(await listed(), [["2 onions", false], ["Paper towels", false], ["2 cilantro", true], ["2 tortillas", false]]);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/orders", { token })).body.ordered.map((i) => i.name), ["2 tortillas"]);

  // What was kept belongs to no meal from then on, not even one later given the same id.
  await tick("cilantro", false);
  await order("tortillas", false);
  const next = await placeSuggested(token, suggested("Lentil wraps", ["avocados"]), "2026-12-09");
  assert.equal(next.id, tacos.id, "the deleted meal's id is given to the next meal");
  await call("DELETE", `/plan/${next.id}`, { token });
  assert.deepEqual(await listed(), [["2 onions", false], ["Paper towels", false], ["2 cilantro", false], ["2 tortillas", false]]);

  // Copying a week in place of this one deletes its meals, and their items go too.
  await call("POST", "/weeks/2026-12-07/copy", { token, body: { from: "2026-11-30", replace: true } });
  assert.deepEqual(await listed(), [["Paper towels", false], ["2 cilantro", false], ["2 tortillas", false]]);
});

test("turning off \"Have it\" on a placed suggestion hides its items to buy while its recipe is listed, and turning it on shows them again", async () => {
  const { token } = await signUp();
  const grocery = async () => (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  const list = async () => {
    const { items, extras } = await grocery();
    return { items: items.map((i) => i.name), extras: extras.map((e) => [e.name, e.checked]) };
  };
  const orders = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  // The cumin is named with no amount, as the recipe's own line for it is.
  const meal = suggested("Lentil soup", ["limes", "carrots"]);
  meal.ingredients.push({ quantity: null, unit: "", name: "cumin", section: "pantry", on_hand: false });
  const soup = await placeSuggested(token, meal, "2026-12-09");
  const [, carrots, cumin] = (await grocery()).extras;
  await call("PUT", `/grocery/extras/${carrots.id}`, { token, body: { checked: true } });
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: [`extra:${cumin.id}`], placed: true } });
  const shown = { items: [], extras: [["2 limes", false], ["2 carrots", true], ["cumin", false]] };
  assert.deepEqual(await list(), shown);

  // Off: the recipe's ingredients are listed, each once, and the items it added are not.
  const have = (value) => call("PUT", `/plan/${soup.id}/have`, { token, body: { have: value } });
  assert.equal((await have(false)).status, 200);
  assert.deepEqual(await list(), { items: ["carrots", "limes", "cumin", "lentils"], extras: [] });
  // The order already placed still holds the cumin, so the recipe's cumin counts as nothing in what is left to order.
  await call("PUT", "/items/fact", { token, body: { name: "cumin", price: 5, kind: "food" } });
  const off = await orders();
  // Hidden, its mark still holds its name, so it is listed as ordered and can be moved back.
  assert.deepEqual(off.ordered.map((i) => [i.label, i.price, i.keys]), [["cumin", 5, [`extra:${cumin.id}`]]]);
  assert.deepEqual(off.orders.map((o) => [o.items.map((i) => i.name).sort(), o.total]), [[["carrots", "cumin", "lentils", "limes"], 0]]);

  // On again: the same items, once each, with their tick and their mark as ordered.
  await have(true);
  assert.deepEqual(await list(), shown);
  assert.deepEqual((await orders()).ordered.map((i) => i.name), ["cumin"]);

  // An edit that turns it off, here by leaving it out, hides them the same way, and one that turns it on shows them.
  const edit = (change) => call("PUT", `/plan/${soup.id}`, { token, body: { date: "2026-12-09", slot: "dinner", recipe_id: soup.recipe_id, ...change } });
  await edit({});
  assert.deepEqual((await list()).extras, []);
  await edit({ have: true });
  assert.deepEqual(await list(), shown);
});

test("hidden items to buy still count toward the week's limit on added items", async () => {
  const { token } = await signUp();
  const buy = (n) => Array.from({ length: n }, (_, i) => ({ quantity: null, unit: "", name: `thing ${i}`, section: "pantry", on_hand: false }));
  const meals = [
    await placeSuggested(token, { ...suggested("Big pot", []), ingredients: buy(LIMITS.ingredientsPerRecipe) }, "2026-12-09"),
    await placeSuggested(token, { ...suggested("Other pot", []), ingredients: buy(LIMITS.extrasPerWeek - LIMITS.ingredientsPerRecipe - 1) }, "2026-12-10"),
  ];
  const have = async (value) => {
    for (const meal of meals) await call("PUT", `/plan/${meal.id}/have`, { token, body: { have: value } });
  };
  const add = (name) => call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name } });
  await have(false);
  assert.equal((await add("Paper towels")).status, 201);
  assert.equal((await add("Soap")).status, 400);
  await have(true);
  assert.equal((await call("GET", "/weeks/2026-12-07/grocery", { token })).body.extras.length, LIMITS.extrasPerWeek);
});

test("a placed suggestion moved to another week leaves the old week's list and is on the new week's in full", async () => {
  const { token } = await signUp();
  const week = async (start) => {
    const { items, extras } = (await call("GET", `/weeks/${start}/grocery`, { token })).body;
    return { items: items.map((i) => i.name), extras: extras.map((e) => e.name) };
  };
  const soup = await placeSuggested(token, suggested("Lentil soup", ["limes"]), "2026-12-09");
  const move = (date) => call("PUT", `/plan/${soup.id}`, { token, body: { date, slot: "dinner", recipe_id: soup.recipe_id, have: true } });

  // Within its week it keeps them.
  assert.equal((await move("2026-12-13")).body.entry.have, true);
  assert.deepEqual(await week("2026-12-07"), { items: [], extras: ["2 limes"] });

  // In another week, as for a copied meal, "Have it" no longer holds: the recipe is on that week's list.
  const moved = (await move("2026-12-15")).body.entry;
  assert.deepEqual([moved.date, moved.have], ["2026-12-15", false]);
  assert.deepEqual(await week("2026-12-07"), { items: [], extras: [] });
  assert.deepEqual(await week("2026-12-14"), { items: ["limes", "lentils"], extras: [] });
  // They are gone, not hidden: marked as had again, the meal lists nothing in either week.
  await call("PUT", `/plan/${soup.id}/have`, { token, body: { have: true } });
  assert.deepEqual(await week("2026-12-07"), { items: [], extras: [] });
  assert.deepEqual(await week("2026-12-14"), { items: [], extras: [] });
});

test("a move is to another week as the list shows weeks, after the household changes the day its week starts on", async () => {
  const { token } = await signUp();
  const extras = async (start) => (await call("GET", `/weeks/${start}/grocery`, { token })).body.extras.map((e) => e.name);
  const move = async (entry, date) =>
    (await call("PUT", `/plan/${entry.id}`, { token, body: { date, slot: "dinner", recipe_id: entry.recipe_id, have: true } })).body.entry;
  // Placed in the week of Monday 2026-12-07; the household then starts its weeks on Sunday.
  const soup = await placeSuggested(token, suggested("Lentil soup", ["limes"]), "2026-12-09");
  const stew = await placeSuggested(token, suggested("Lentil stew", ["carrots"]), "2026-12-10");
  await call("PUT", "/household", { token, body: { week_starts_on: 0 } });
  assert.deepEqual(await extras("2026-12-06"), ["2 limes", "2 carrots"]);

  // Sunday 2026-12-06 starts the week whose list shows the items: they stay, and so does "Have it".
  assert.equal((await move(soup, "2026-12-06")).have, true);
  assert.deepEqual(await extras("2026-12-06"), ["2 limes", "2 carrots"]);

  // Sunday 2026-12-13 starts the next week: the carrots go, and the stew is on that week's list.
  assert.equal((await move(stew, "2026-12-13")).have, false);
  assert.deepEqual(await extras("2026-12-06"), ["2 limes"]);
  assert.deepEqual((await call("GET", "/weeks/2026-12-13/grocery", { token })).body.items.map((i) => i.name), ["carrots", "lentils"]);
});

test("a meal with items to buy moves by the week whose list shows them, which can differ from the week it is shown in", async () => {
  const { token } = await signUp();
  const extras = async (start) => (await call("GET", `/weeks/${start}/grocery`, { token })).body.extras.map((e) => e.name);
  const move = async (entry, date) =>
    (await call("PUT", `/plan/${entry.id}`, { token, body: { date, slot: "dinner", recipe_id: entry.recipe_id, have: true } })).body.entry;
  // Placed on Sunday 2026-12-13, the last day of the Monday week of 2026-12-07. Once weeks start
  // on Sunday, the meals are shown in the week of 12-13 and their items on the list of 12-06.
  const soup = await placeSuggested(token, suggested("Lentil soup", ["limes"]), "2026-12-13");
  const stew = await placeSuggested(token, suggested("Lentil stew", ["carrots"]), "2026-12-13");
  const dal = await placeSuggested(token, suggested("Lentil dal", []), "2026-12-13");
  await call("PUT", "/household", { token, body: { week_starts_on: 0 } });
  assert.deepEqual(await extras("2026-12-06"), ["2 limes", "2 carrots"]);

  // Saturday 12-12 is in the week whose list shows the limes: they stay, and so does "Have it".
  assert.equal((await move(soup, "2026-12-12")).have, true);
  assert.deepEqual(await extras("2026-12-06"), ["2 limes", "2 carrots"]);
  // Monday 12-14 is in the week the stew is shown in, but its carrots would be left on the list of 12-06: they go.
  assert.equal((await move(stew, "2026-12-14")).have, false);
  assert.deepEqual(await extras("2026-12-06"), ["2 limes"]);
  // A meal with nothing to buy goes by the week it is shown in, so the same move keeps "Have it".
  assert.equal((await move(dal, "2026-12-14")).have, true);
});

test("any meal moved to another week starts on that week's list, whether or not it added items to buy", async () => {
  const { token } = await signUp();
  const move = async (entry, date) =>
    (await call("PUT", `/plan/${entry.id}`, { token, body: { date, slot: "dinner", recipe_id: entry.recipe_id, title: entry.title, have: true } })).body.entry;
  // A suggestion with everything on hand adds nothing to buy.
  const onHand = await placeSuggested(token, suggested("Lentil soup", []), "2026-12-09");
  const typed = (await call("POST", "/plan", { token, body: { date: "2026-12-10", slot: "dinner", title: "Frozen pizza", have: true } })).body.entry;
  for (const entry of [onHand, typed]) {
    assert.equal((await move(entry, "2026-12-11")).have, true, `${entry.title} within its week`);
    assert.equal((await move(entry, "2026-12-16")).have, false, `${entry.title} in the next week`);
  }
});

test("only a household's newest recipes are searched for what is on hand", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const lines = (word) => Array.from({ length: LIMITS.ingredientsPerRecipe }, (_, n) => `${word} ${n}`).join("\n");
  await call("POST", "/recipes", { token, body: { title: "Oldest", ingredients_text: "1 cup quinoa" } });
  for (let n = 0; n < LIMITS.ingredientsLookedBack / LIMITS.ingredientsPerRecipe; n++) {
    await call("POST", "/recipes", { token, body: { title: `Filler ${n}`, ingredients_text: lines("thing") } });
  }
  await call("POST", "/recipes", { token, body: { title: "Newest", ingredients_text: "2 cups quinoa" } });
  await call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand: "quinoa" } });
  assert.deepEqual(suggestCalls.at(-1).saved.map((r) => r.title), ["Newest"]);
});

test("a recipe that is not read whole within the search limit is left out, and one that just fits is not", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const save = (title, lines) => call("POST", "/recipes", { token, body: { title, ingredients_text: lines.join("\n") } });
  const things = (count) => Array.from({ length: count }, (_, n) => `thing ${n}`);
  const sent = async () => {
    assert.equal((await call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand: "quinoa" } })).status, 200);
    return suggestCalls.at(-1).saved.map((r) => r.title);
  };
  // Every ingredient of the oldest recipe names the food on hand, so any part of it would match in full.
  await save("Oldest", Array.from({ length: LIMITS.ingredientsPerRecipe }, (_, n) => `quinoa ${n}`));
  for (let n = 1; n < LIMITS.ingredientsLookedBack / LIMITS.ingredientsPerRecipe; n++) await save(`Filler ${n}`, things(LIMITS.ingredientsPerRecipe));
  const oldest = (await call("GET", "/recipes", { token })).body.recipes.find((r) => r.title === "Oldest").id;
  const edit = (lines) => call("PUT", `/recipes/${oldest}`, { token, body: { title: "Oldest", ingredients_text: lines.join("\n") } });
  assert.deepEqual(await sent(), ["Oldest"], "the last row searched is the last of the oldest recipe");
  await save("One more", ["1 egg"]);
  assert.deepEqual(await sent(), [], "one row of the oldest recipe is past the limit");
  await edit(["1 cup quinoa", ...things(LIMITS.ingredientsPerRecipe - 2)]);
  assert.deepEqual(await sent(), ["Oldest"], "it is read whole again");
});

test("recipes that are too long to send make way for the next best matches, up to a fixed number read", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const save = (title, lines) => call("POST", "/recipes", { token, body: { title, ingredients_text: lines.join("\n") } });
  const sent = async () => {
    assert.equal((await call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand: "quinoa" } })).status, 200);
    return suggestCalls.at(-1).saved.map((r) => r.title);
  };
  assert.ok(LIMITS.savedRecipesRead > LIMITS.savedRecipesPerCall);
  const short = Array.from({ length: LIMITS.savedRecipesPerCall + 1 }, (_, n) => `Short ${n}`);
  for (const title of short) await save(title, ["quinoa", "1 egg"]);
  // Every ingredient is on hand, so these rank first; each is longer than all the text one call may hold.
  const long = Array.from({ length: Math.ceil(LIMITS.savedRecipeChars / 100) }, (_, n) => `quinoa ${"x".repeat(100)} ${n}`);
  const longest = LIMITS.savedRecipesRead - LIMITS.savedRecipesPerCall;
  for (let n = 0; n < longest; n++) await save(`Long ${n}`, long);
  const newestShort = short.toReversed();
  assert.deepEqual(await sent(), newestShort.slice(0, LIMITS.savedRecipesPerCall), "as many as one call is told about, and no more");
  await save("Long, one more", long);
  assert.deepEqual(await sent(), newestShort.slice(0, LIMITS.savedRecipesPerCall - 1), "the last one is past the number read");
});

test("a recipe with only a title comes after every recipe matched by its ingredients", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  await call("POST", "/recipes", { token, body: { title: "Roast", ingredients_text: "1 lb chicken\n1 cup rice\n1 carrot\n1 lemon" } });
  await call("POST", "/recipes", { token, body: { title: "Big stew", ingredients_text: "1 lb chicken\n1 turnip\n1 leek\n1 parsnip\n1 cup barley" } });
  for (let n = 0; n < LIMITS.savedRecipesPerCall; n++) await call("POST", "/recipes", { token, body: { title: `Chicken ${"ABCDEFGHIJKLMN"[n]}` } });
  assert.equal((await call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand: "chicken, rice, carrots" } })).status, 200);
  const titles = suggestCalls.at(-1).saved.map((r) => r.title);
  assert.deepEqual(titles.slice(0, 3), ["Roast", "Big stew", "Chicken J"], "even one with a small share on hand");
  assert.equal(titles.length, LIMITS.savedRecipesPerCall, "a title still finds a recipe");
});

test("a staple is told by its whole name, however it is written, and a spice named for pepper is not the vegetable", () => {
  // Beside rice, a staple leaves the recipe all on hand; counted as food it would be half on hand and rank below the one that is two thirds.
  for (const staple of [
    "salt to taste",
    "salt and pepper to taste",
    "extra-virgin olive oil",
    "extra virgin olive oil",
    "kosher salt, to taste",
    "olive oil, divided",
    "freshly ground black pepper",
    "freshly cracked black pepper",
    "coarse salt",
  ]) {
    const recipes = [{ id: 1, names: ["rice", "eggs", "peas"] }, { id: 2, names: ["rice", staple] }];
    assert.deepEqual(recipesUsing("rice, eggs", recipes), [2, 1], staple);
    assert.deepEqual(recipesUsing("bell peppers, olives, extra-firm tofu", [{ id: 1, names: [staple] }]), [], `${staple} is not found`);
  }
  for (const spice of ["crushed red pepper", "red pepper flakes", "crushed red pepper flakes", "cayenne pepper", "ground cayenne pepper"]) {
    const found = (onHand, name) => recipesUsing(onHand, [{ id: 1, names: [name] }]).length === 1;
    assert.equal(found("bell peppers", spice), false, `bell peppers do not find ${spice}`);
    assert.equal(found(spice, "red bell peppers"), false, `${spice} does not find bell peppers`);
    assert.equal(found("corn flakes", spice), false, `corn flakes do not find ${spice}`);
    assert.equal(found(spice, spice), true, `${spice} finds itself`);
    // It is a food to have or to buy, not a staple.
    assert.deepEqual(recipesUsing("rice", [{ id: 1, names: ["rice", spice] }, { id: 2, names: ["rice"] }]), [2, 1], spice);
  }
  assert.deepEqual(recipesUsing("red pepper flakes", [{ id: 1, names: ["crushed red pepper"] }]), [1], "one spice by either name");
  // Food named with the same words is still food.
  for (const name of ["1 red pepper", "red bell pepper, divided", "green peppers"]) assert.deepEqual(recipesUsing("bell peppers", [{ id: 1, names: [name] }]), [1], name);
  assert.deepEqual(recipesUsing("olives", [{ id: 1, names: ["green olives"] }]), [1]);
});

test("food typed after \"no\" or \"without\" is not on hand", () => {
  const recipes = [
    { id: 1, names: ["peanuts"] },
    { id: 2, names: ["chicken"] },
    { id: 3, names: ["shrimp"] },
    { id: 4, names: ["lasagna noodles"] },
    { id: 5, names: ["nori"] },
  ];
  const using = (onHand) => recipesUsing(onHand, recipes);
  assert.deepEqual(using("no peanuts"), []);
  assert.deepEqual(using("chicken, No peanuts or shrimp"), [2], "all that follows it in the item");
  assert.deepEqual(using("chicken without any peanuts\nshrimp"), [2, 3], "what is before it, and the next item, are on hand");
  assert.deepEqual(using("no peanuts; chicken"), [2]);
  assert.deepEqual(using("We have no peanuts. Chicken and shrimp"), [2, 3], "it ends with the sentence");
  assert.deepEqual(using("noodles (no peanuts) and chicken"), [2, 4], "or the bracket");
  assert.deepEqual(using("no-boil noodles, nori"), [4, 5], "only the word itself");
});

test("saved recipes are matched to what is on hand by the food they name", () => {
  const recipes = [
    { id: 1, names: ["bread", "butter"] },
    { id: 2, names: ["Chicken thighs", "rice", "salt"] },
    { id: 3, names: ["whole chicken", "lemon", "thyme", "carrots"] },
    { id: 4, names: ["cooked rice", "eggs", "chicken", "scallions", "soy sauce", "garlic", "ginger", "peas"] },
    { id: 5, names: ["kosher salt", "water", "olive oil", "black pepper"] },
    { id: 6, names: ["red bell peppers", "black olives"] },
    { id: 7, names: ["Frozen pizza"] },
  ];
  const using = (onHand) => recipesUsing(onHand, recipes);

  assert.deepEqual(using("2 lb chicken, a bag of rice\nsalt, water"), [2, 4, 3], "the larger share of the recipe first, staples aside");
  assert.deepEqual(using("1 lb of ground beef"), [], "an amount or a description is not a food");
  assert.deepEqual(using("salt; black pepper, olive oil"), [], "staples find nothing");
  assert.deepEqual(using("peppers"), [6], "a pepper that is not the staple is a food");
  assert.deepEqual(using("black beans"), [], "a color alone does not match");
  assert.deepEqual(using("frozen pizza"), [7]);
});

test("saved recipes are sent numbered, and only as many as fit", () => {
  const row = (name) => ({ quantity: 1, unit: "lb", name });
  const short = { title: "Rice", ingredients: [row("rice")] };
  const long = { title: "Stew", ingredients: [row("beef"), row("carrots"), row("potatoes")] };
  const bare = { title: "Frozen pizza", ingredients: [] };
  assert.equal(savedRecipeText(long, 2), "Recipe 2: Stew\n1. 1 lb beef\n2. 1 lb carrots\n3. 1 lb potatoes");
  assert.equal(savedRecipeText(bare, 1), "Recipe 1: Frozen pizza\n(no ingredients listed)");
  const room = savedRecipeText(short, 3).length + savedRecipeText(bare, 3).length;
  assert.deepEqual(recipesThatFit([short, long, bare], room), [short, bare], "one that does not fit is passed over");
  assert.deepEqual(recipesThatFit([short, long, bare], 1000, 2), [short, long], "no more than are asked for");
  const rest = [short, long, bare].values();
  recipesThatFit(rest, 1000, 2);
  assert.equal(rest.next().value, bare, "none is taken after the last one asked for");
});

test("deleting an account needs the password and takes the household's data with it", async () => {
  const person = await signUp();
  const { token } = person;
  await call("POST", "/recipes", { token, body: { title: "Gone soon", ingredients_text: "1 egg" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", title: "Gone too" } });

  assert.equal((await call("DELETE", "/account", { token, body: { password: "wrong password" } })).status, 401);
  assert.equal((await call("DELETE", "/account", { token, body: { password: PASSWORD } })).status, 200);
  assert.equal((await call("GET", "/me", { token })).status, 401);

  const left = (table) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE title LIKE 'Gone%'`).get().n;
  assert.equal(left("recipes"), 0);
  assert.equal(left("plan_entries"), 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM users WHERE email = ?").get(person.email).n, 0);
});

test("every table that holds a household's data is deleted with the household", () => {
  // sqlite_sequence is SQLite's own table, made by AUTOINCREMENT.
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all().map((t) => t.name);
  for (const table of tables.filter((t) => t !== "households")) {
    const cascades = db.prepare(`PRAGMA foreign_key_list(${table})`).all().some((fk) => fk.on_delete === "CASCADE");
    assert.ok(cascades, `${table} has no ON DELETE CASCADE parent`);
  }
});

test("sign-in is refused after too many wrong passwords for one email", async () => {
  const person = await signUp();
  const attempt = (password) => call("POST", "/auth/signin", { body: { email: person.email, password } });
  for (let i = 0; i < 10; i++) assert.equal((await attempt("wrong password")).status, 401);
  assert.equal((await attempt(PASSWORD)).status, 429);
});

test("behind a proxy, attempts are counted by the visitor the proxy names", async () => {
  const app = createApp({ db: openDb(":memory:"), mailer: { send: async () => {} }, publicUrl: "http://plates.test", visitorHeader: "cf-connecting-ip" });
  const proxied = await listen(app);
  const attempt = async (visitor) => {
    const response = await fetch(`http://127.0.0.1:${proxied.address().port}/api/auth/signin`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": visitor },
      body: "{}",
    });
    return response.status;
  };
  try {
    for (let i = 0; i < 40; i++) assert.equal(await attempt("203.0.113.7"), 400);
    assert.equal(await attempt("203.0.113.7"), 429);
    assert.equal(await attempt("203.0.113.8"), 400, "another visitor is not shut out");
  } finally {
    proxied.close();
  }
});

test("behind a proxy, IPv6 visitors in one /64 share a count, and an IPv4 address written as IPv6 counts as that address", async () => {
  const app = createApp({ db: openDb(":memory:"), mailer: { send: async () => {} }, publicUrl: "http://plates.test", visitorHeader: "cf-connecting-ip" });
  const proxied = await listen(app);
  const attempt = async (visitor) => {
    const response = await fetch(`http://127.0.0.1:${proxied.address().port}/api/auth/signin`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": visitor },
      body: "{}",
    });
    return response.status;
  };
  try {
    for (let i = 1; i <= 40; i++) assert.equal(await attempt(`2001:db8:1:2::${i.toString(16)}`), 400);
    assert.equal(await attempt("2001:DB8:1:2:8000:0:0:1"), 429, "another address in the same /64");
    assert.equal(await attempt("2001:db8:1:3::1"), 400, "the next /64 is not shut out");

    for (let i = 0; i < 40; i++) assert.equal(await attempt("203.0.113.9"), 400);
    assert.equal(await attempt("::ffff:203.0.113.9"), 429, "the same IPv4 address written as IPv6");
    assert.equal(await attempt("::ffff:203.0.113.10"), 400, "the next IPv4 address is not shut out");
  } finally {
    proxied.close();
  }
});

test("a visitor's address is counted by IPv4 address or IPv6 /64, and anything else as it is", () => {
  const same = (a, b) => assert.equal(addressKey(a), addressKey(b), `${a} and ${b} share a count`);
  const apart = (a, b) => assert.notEqual(addressKey(a), addressKey(b), `${a} and ${b} are counted apart`);

  // IPv4: each address is its own key, as written.
  assert.equal(addressKey("203.0.113.7"), "203.0.113.7");
  apart("203.0.113.7", "203.0.113.8");

  // IPv6: the first 64 bits, however the address is written.
  same("2001:db8:1:2::1", "2001:db8:1:2:ffff:ffff:ffff:ffff");
  same("2001:db8:1:2::", "2001:db8:1:2:8000::"); // differ only in bit 65
  apart("2001:db8:1:2::", "2001:db8:1:3::"); // differ only in bit 64
  apart("2001:db8:1:2::", "2001:db8:1:102::");
  apart("2001:db8:1:2::", "2001:db8:101:2::");
  same("2001:DB8:1:2::1", "2001:db8:1:2::1");
  same("2001:0db8:0001:0002:0:0:0:1", "2001:db8:1:2::1");
  same("2001::1:2:3:4:5:6", "2001:0:1:2:3:4:5:6");
  same("2001:0:1:2::", "2001:0:1:2:0:0:0:0");
  same("1:2:3:4:5:6:7::", "1:2:3:4::");
  same("::1:2:3:4:5:6:7", "0:1:2:3::");
  same("2001:db8:1:2:3:4:203.0.113.7", "2001:db8:1:2::");
  apart("2001:db8:1:2::", "2001:db8:1::2");
  apart("::", "::1:0:0:0:0");
  assert.equal(addressKey("2001:DB8:0:A::1"), "2001:db8:0:a::/64");

  // A zone id is not part of the address.
  same("fe80::1%eth0", "fe80::1");
  same("2001:db8:1:2::1%1", "2001:db8:1:2::2");

  // An IPv4 address written as IPv6 is that IPv4 address.
  assert.equal(addressKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(addressKey("::FFFF:CB00:7107"), "203.0.113.7");
  assert.equal(addressKey("0:0:0:0:0:ffff:203.0.113.7"), "203.0.113.7");
  apart("::ffff:203.0.113.7", "::ffff:203.0.113.8");
  apart("::ffff:203.0.113.7", "::fffe:203.0.113.7");
  apart("::ffff:203.0.113.7", "1::ffff:203.0.113.7");

  // Anything that is not an address is its own key, unchanged.
  for (const value of ["", "not an address", " 203.0.113.7", "203.0.113.7 ", " 2001:db8::1", "2001:db8::1, 203.0.113.7", "[2001:db8::1]", "203.0.113.7:80", "1::2::3", "fe80::1%", "1:".repeat(8000), "f".repeat(16_000)]) {
    assert.equal(addressKey(value), value);
  }
  assert.equal(addressKey(undefined), undefined);
});

test("a suggested meal is fitted to what a recipe may hold", () => {
  const row = (over) => ({ quantity: 1, unit: "cup", name: "rice", section: "pantry", on_hand: true, ...over });
  const idea = (over) => ({ saved: null, missing: [], title: "Rice", servings: 4, ingredients: [row()], steps: ["Cook."], ...over });
  const out = tidy(
    [
      idea({ title: "x".repeat(300), servings: 0, ingredients: [row({ quantity: 0 }), row({ unit: "u".repeat(40) }), row({ name: "  " })], steps: ["", "Cook."] }),
      idea({ title: " " }),
      idea(),
      idea({ title: "Third" }),
    ],
    2,
  );
  assert.deepEqual(out.map((i) => i.title.length), [120, 4]);
  assert.equal(out[0].servings, null, "an amount out of range is left unsaid, as a recipe allows");
  assert.deepEqual(out[0].ingredients.map((r) => [r.quantity, r.unit.length, r.name]), [[null, 3, "rice"], [1, 20, "rice"]]);
  assert.deepEqual(out[0].steps, ["Cook."]);
});

// The folders above the build folder are the checkout's own, and one of them may
// start with a dot (a git worktree, say). Dots count only inside the build folder.
for (const [where, above] of [["", "."], [", from a checkout inside a dot-folder", ".checkouts"]]) {
  test(`the website serves its files, the app's page for a screen, and 404 for a file that is not there${where}`, async () => {
    const temp = mkdtempSync(join(tmpdir(), "plates-web-"));
    const webDir = join(temp, above, "dist");
    mkdirSync(join(webDir, ".well-known"), { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<title>PlannedPlates</title>");
    writeFileSync(join(webDir, "manifest.json"), JSON.stringify({ name: "PlannedPlates" }));
    writeFileSync(join(webDir, ".notes.txt"), "not for serving");
    writeFileSync(join(webDir, ".well-known", "notes"), "not for serving");
    const app = createApp({ db: openDb(":memory:"), mailer: { send: async () => {} }, publicUrl: "http://plates.test", webDir });
    const site = await listen(app);
    const get = (path) => fetch(`http://127.0.0.1:${site.address().port}${path}`);
    try {
      const manifest = await get("/manifest.json");
      assert.equal(manifest.status, 200);
      assert.match(manifest.headers.get("content-type"), /^application\/json/);
      assert.equal((await manifest.json()).name, "PlannedPlates");

      for (const screen of ["/", "/recipe/12", "/verify?token=a.b"]) {
        const page = await get(screen);
        assert.equal(page.status, 200, screen);
        assert.match(await page.text(), /<title>PlannedPlates/);
      }
      for (const missing of ["/apple-touch-icon.png", "/sw.js", "/_expo/static/js/web/old-1234.js"]) {
        assert.equal((await get(missing)).status, 404, missing);
      }
      // A dot-file in the build folder is not served: its path is answered as if
      // the file were not there.
      assert.equal((await get("/.notes.txt")).status, 404);
      assert.match(await (await get("/.well-known/notes")).text(), /<title>PlannedPlates/);
    } finally {
      await new Promise((resolve) => site.close(resolve));
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

test("every response carries a Content-Security-Policy that allows the site's own scripts and styles and Cloudflare's analytics script", async () => {
  const webDir = mkdtempSync(join(tmpdir(), "plates-web-"));
  const reset = "\n      html, body { height: 100%; }\n      #root { display: flex; }\n    ";
  writeFileSync(
    join(webDir, "index.html"),
    `<title>PlannedPlates</title><style id="expo-reset">${reset}</style><script src="/_expo/static/js/web/entry-1.js" defer></script>`,
  );
  writeFileSync(join(webDir, "manifest.json"), JSON.stringify({ name: "PlannedPlates" }));
  const app = createApp({ db: openDb(":memory:"), mailer: { send: async () => {} }, publicUrl: "http://plates.test", webDir });
  const site = await listen(app);
  const get = (path) => fetch(`http://127.0.0.1:${site.address().port}${path}`);
  const sha256 = (text) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
  const directives = (header) =>
    Object.fromEntries(header.split(";").map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
  try {
    const page = await get("/recipe/12");
    const served = (await page.text()).match(/<style[^>]*>([\s\S]*?)<\/style>/)[1];
    assert.equal(served, reset);
    const expected = {
      "default-src": ["'self'"],
      // Cloudflare's Web Analytics script, by its path and nothing else on that host.
      "script-src": ["'self'", "https://static.cloudflareinsights.com/beacon.min.js/"],
      // The page's own style block, by the hash of the text served, and the
      // empty block react-native-web adds at run time.
      "style-src": ["'self'", sha256(served), sha256("")],
      "img-src": ["'self'"],
      "font-src": ["'self'"],
      "connect-src": ["'self'"],
      "object-src": ["'none'"],
      "base-uri": ["'none'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"],
    };
    for (const path of ["/", "/recipe/12", "/manifest.json", "/sw.js", "/api/me", "/api/no-such-route"]) {
      const header = (await get(path)).headers.get("content-security-policy");
      assert.ok(header, path);
      assert.deepEqual(directives(header), expected, path);
    }
  } finally {
    await new Promise((resolve) => site.close(resolve));
    rmSync(webDir, { recursive: true, force: true });
  }
});

test("a household chooses the day its week starts on, and each week keeps its ticks and added items", async () => {
  const { token } = await signUp();
  const startOn = (day) => call("PUT", "/household", { token, body: { week_starts_on: day } });
  const list = async (start) => (await call("GET", `/weeks/${start}/grocery`, { token })).body;
  assert.equal((await call("GET", "/me", { token })).body.user.week_starts_on, 1, "Monday unless chosen");

  // The week of Monday 2026-12-07, with one added item and one tick.
  await call("POST", "/plan", { token, body: { date: "2026-12-10", slot: "dinner", title: "Frozen pizza" } });
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Case of water" } });
  const pizza = (await list("2026-12-07")).items[0].key;
  await call("PUT", "/weeks/2026-12-07/grocery/check", { token, body: { key: pizza, checked: true } });

  for (const bad of [7, -1, 1.5, "3"]) assert.equal((await startOn(bad)).status, 400);
  const changed = await startOn(3);
  assert.equal(changed.status, 200);
  assert.equal(changed.body.user.week_starts_on, 3);
  assert.equal((await call("GET", "/me", { token })).body.user.week_starts_on, 3);

  // Wednesday 2026-12-09 starts the week that keeps most of the old one's days.
  const wednesday = await list("2026-12-09");
  assert.deepEqual(wednesday.extras.map((e) => e.name), ["Case of water"]);
  assert.deepEqual(wednesday.items.map((i) => [i.name, i.checked]), [["Frozen pizza", true]]);
  assert.deepEqual((await list("2026-12-02")).extras, []);
  assert.deepEqual((await list("2026-12-16")).extras, []);
  assert.deepEqual((await call("GET", "/weeks/2026-12-09", { token })).body.entries.map((e) => e.date), ["2026-12-10"]);

  // A phone that has not heard of the change still writes under Monday; both see it.
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Eggs" } });
  assert.deepEqual((await list("2026-12-09")).extras.map((e) => e.name), ["Case of water", "Eggs"]);

  // Unticking from the new week clears a tick made in the old one.
  await call("PUT", "/weeks/2026-12-09/grocery/check", { token, body: { key: pizza, checked: false } });
  assert.equal((await list("2026-12-07")).items[0].checked, false);

  // Trying every day in turn, in both directions, leaves each week's list where it was.
  for (const day of [4, 5, 6, 0, 1, 2, 3, 2, 1, 0, 6, 5, 4, 1]) await startOn(day);
  assert.deepEqual((await list("2026-12-07")).extras.map((e) => e.name), ["Case of water", "Eggs"]);
  assert.deepEqual((await list("2026-11-30")).extras, []);
  assert.deepEqual((await list("2026-12-14")).extras, []);

  // The limit on added items counts the whole week, whichever date they were stored under.
  await startOn(3);
  for (let n = 2; n < LIMITS.extrasPerWeek; n++) {
    const date = n % 2 ? "2026-12-07" : "2026-12-09";
    assert.equal((await call("POST", `/weeks/${date}/grocery/extras`, { token, body: { name: `Item ${n}` } })).status, 201);
  }
  assert.equal((await call("POST", "/weeks/2026-12-09/grocery/extras", { token, body: { name: "One more" } })).status, 400);
  assert.equal((await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "One more" } })).status, 400);
  assert.equal((await list("2026-12-09")).extras.length, LIMITS.extrasPerWeek);

  // Copying last week works on a week that starts on Wednesday.
  await call("POST", "/plan", { token, body: { date: "2026-12-02", slot: "dinner", title: "Tacos" } });
  const copied = await call("POST", "/weeks/2026-12-16/copy", { token, body: { from: "2026-12-09" } });
  assert.deepEqual(copied.body.entries.map((e) => [e.date, e.title]), [["2026-12-17", "Frozen pizza"]]);

  // Another household is untouched.
  const other = await signUp();
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token: other.token, body: { name: "Soap" } });
  await startOn(5);
  assert.equal((await call("GET", "/me", { token: other.token })).body.user.week_starts_on, 1);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/grocery", { token: other.token })).body.extras.map((e) => e.name), ["Soap"]);
});

test("a week's list holds a limited number of ticks", async () => {
  const { token } = await signUp();
  const tick = (key, start = "2026-12-07") => call("PUT", `/weeks/${start}/grocery/check`, { token, body: { key, checked: true } });
  for (let n = 0; n < LIMITS.ticksPerWeek; n++) await tick(`k${n}`, n % 2 ? "2026-12-07" : "2026-12-09");
  assert.equal((await tick("one more")).status, 400);
  assert.equal((await tick("another week", "2026-12-14")).status, 200);
});

// Adds an item to a week's list and makes it a staple from that week.
async function makeStaple(token, name, every, start = "2026-12-07") {
  const extra = (await call("POST", `/weeks/${start}/grocery/extras`, { token, body: { name } })).body.extra;
  const made = await call("POST", `/weeks/${start}/staples`, { token, body: { extra_id: extra.id, every } });
  assert.equal(made.status, 201);
  return made.body.staple;
}

test("an item added to the list becomes a staple, listed in the weeks its rhythm falls on", async () => {
  clock += 16 * 60_000;
  const { token } = await signUp();
  const listed = async (start) => (await call("GET", `/weeks/${start}/grocery`, { token })).body.staples.map((s) => s.name);
  const soap = (await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Dish soap" } })).body.extra;
  const keep = (every, start = "2026-12-07") => call("POST", `/weeks/${start}/staples`, { token, body: { extra_id: soap.id, every } });
  assert.equal((await keep(3)).status, 400, "every week, every 2 weeks or every 4 weeks");
  assert.equal((await keep(1, "2026-12-14")).status, 404, "only an item on that week's list");

  const water = await makeStaple(token, "Case of water", 1);
  assert.deepEqual(water, { id: water.id, name: "Case of water", section: "pantry", every: 1, checked: false, skipped: false });
  await makeStaple(token, "Paper towels", 2);
  // Named as the item was, with the section its words suggest.
  const milk = await makeStaple(token, "2 gallons milk", 4);
  assert.deepEqual([milk.name, milk.section], ["2 gallons milk", "dairy"]);

  // The item is the staple's line in its week, not a second line.
  const week = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  assert.deepEqual(week.extras.map((e) => e.name), ["Dish soap"]);
  assert.deepEqual(week.staples.map((s) => s.name), ["2 gallons milk", "Case of water", "Paper towels"]);

  // Listed from the week it was made in, on its rhythm.
  assert.deepEqual(await listed("2026-11-30"), []);
  assert.deepEqual(await listed("2026-12-14"), ["Case of water"]);
  assert.deepEqual(await listed("2026-12-21"), ["Case of water", "Paper towels"]);
  assert.deepEqual(await listed("2026-12-28"), ["Case of water"]);
  assert.deepEqual(await listed("2027-01-04"), ["2 gallons milk", "Case of water", "Paper towels"]);

  // Once weeks start on Wednesday, the rhythm keeps to the same weeks.
  await call("PUT", "/household", { token, body: { week_starts_on: 3 } });
  assert.deepEqual(await listed("2026-12-02"), []);
  assert.deepEqual(await listed("2026-12-09"), ["2 gallons milk", "Case of water", "Paper towels"]);
  assert.deepEqual(await listed("2026-12-16"), ["Case of water"]);
  assert.deepEqual(await listed("2026-12-23"), ["Case of water", "Paper towels"]);
});

test("a staple is made and changed only from the first date of one of the household's weeks", async () => {
  const { token } = await signUp();
  const household = db.prepare("SELECT household_id AS id FROM users ORDER BY id DESC LIMIT 1").get().id;
  const water = await makeStaple(token, "Case of water", 1);
  const rows = () => db.prepare("SELECT week_start, checked FROM staple_weeks WHERE staple_id = ? ORDER BY week_start").all(water.id).map((r) => [r.week_start, r.checked]);
  const tick = (start, checked = true) => call("PUT", `/weeks/${start}/staples/${water.id}`, { token, body: { checked } });
  const checked = async (start) => (await call("GET", `/weeks/${start}/grocery`, { token })).body.staples.map((s) => s.checked);

  // Weeks start on Monday: 12-14 starts one, and 12-16 and 12-18 do not.
  const soap = (await call("POST", "/weeks/2026-12-14/grocery/extras", { token, body: { name: "Dish soap" } })).body.extra;
  const refused = [
    await call("POST", "/weeks/2026-12-16/staples", { token, body: { extra_id: soap.id, every: 1 } }),
    await tick("2026-12-18"),
    await call("PUT", `/weeks/2026-12-18/staples/${water.id}`, { token, body: { section: "other" } }),
    await call("PUT", "/weeks/2026-12-18/orders/placed", { token, body: { keys: [`staple:${water.id}`], placed: true } }),
    await call("DELETE", `/weeks/2026-12-18/staples/${water.id}`, { token }),
  ];
  assert.deepEqual(refused.map((r) => r.status), [400, 400, 400, 400, 400]);
  assert.equal(refused[0].body.error, "That date does not start one of the household's weeks.");
  assert.equal((await tick("2026-12-14")).status, 200);
  assert.deepEqual(rows(), [["2026-12-07", 0], ["2026-12-14", 1]]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM staples WHERE household_id = ?").get(household).n, 1);

  // Once weeks start on Wednesday, the week of 12-16 holds the tick made on 12-14, and is where it is taken off.
  await call("PUT", "/household", { token, body: { week_starts_on: 3 } });
  assert.equal((await tick("2026-12-14")).status, 400);
  assert.deepEqual(await checked("2026-12-09"), [false]);
  assert.deepEqual(await checked("2026-12-16"), [true]);
  assert.equal((await tick("2026-12-16", false)).status, 200);
  assert.equal((await tick("2026-12-23")).status, 200);
  assert.deepEqual(rows(), [["2026-12-07", 0], ["2026-12-14", 0], ["2026-12-23", 1]]);
  // Back to Monday, the tick made on 12-23 is the week of 12-21's.
  await call("PUT", "/household", { token, body: { week_starts_on: 1 } });
  assert.deepEqual(await checked("2026-12-14"), [false]);
  assert.deepEqual(await checked("2026-12-21"), [true]);
});

test("an item made a staple keeps its tick and its mark as ordered", async () => {
  const { token } = await signUp();
  const add = async (name) => (await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name } })).body.extra;
  const water = await add("Case of water");
  const towels = await add("Paper towels");
  await call("PUT", `/grocery/extras/${water.id}`, { token, body: { checked: true } });
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: [`extra:${towels.id}`], placed: true } });
  for (const extra of [water, towels]) await call("POST", "/weeks/2026-12-07/staples", { token, body: { extra_id: extra.id, every: 1 } });

  const list = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  assert.deepEqual(list.staples.map((s) => [s.name, s.checked]), [["Case of water", true], ["Paper towels", false]]);
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/orders", { token })).body.ordered.map((i) => i.label), ["Paper towels"]);
  const household = db.prepare("SELECT household_id AS id FROM users ORDER BY id DESC LIMIT 1").get().id;
  assert.equal(db.prepare("SELECT count(*) AS n FROM grocery_ordered WHERE household_id = ? AND key LIKE 'extra:%'").get(household).n, 0);
  // The next week starts afresh.
  assert.deepEqual((await call("GET", "/weeks/2026-12-14/grocery", { token })).body.staples.map((s) => s.checked), [false, false]);
});

test("an item a placed suggestion added leaves its meal when it becomes a staple, and a hidden one cannot become one", async () => {
  const { token } = await signUp();
  const meal = (date, title, name) => ({ date, slot: "dinner", title, servings: 2, steps: [], ingredients: [{ quantity: 1, unit: "", name, on_hand: false }] });
  const accepted = await call("POST", "/plan/accept", { token, body: { week: "2026-12-07", meals: [meal("2026-12-09", "Leek soup", "leek"), meal("2026-12-10", "Carrot stew", "carrot")] } });
  const [soup, stew] = accepted.body.entries;
  const list = async () => (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  const [leek, carrot] = (await list()).extras;
  const keep = (extra) => call("POST", "/weeks/2026-12-07/staples", { token, body: { extra_id: extra.id, every: 1 } });

  // Not marked as had, a meal's recipe is on the list and its items to buy are hidden: they cannot be made staples.
  await call("PUT", `/plan/${stew.id}/have`, { token, body: { have: false } });
  assert.equal((await keep(carrot)).status, 404);

  // A shown item becomes a staple of its own: marking its meal as not had, or deleting the meal, leaves it on the list.
  assert.equal((await keep(leek)).status, 201);
  await call("PUT", `/plan/${soup.id}/have`, { token, body: { have: false } });
  assert.deepEqual((await list()).staples.map((s) => s.name), ["1 leek"]);
  await call("DELETE", `/plan/${soup.id}`, { token });
  assert.deepEqual((await list()).staples.map((s) => s.name), ["1 leek"]);
  assert.deepEqual((await list()).extras, []);
});

test("a staple is ticked off and skipped one week at a time", async () => {
  const { token } = await signUp();
  const water = await makeStaple(token, "Case of water", 1);
  const change = (start, body) => call("PUT", `/weeks/${start}/staples/${water.id}`, { token, body });
  const state = async (start) => (await call("GET", `/weeks/${start}/grocery`, { token })).body.staples.map((s) => [s.every, s.checked, s.skipped]);

  assert.equal((await change("2026-12-07", { checked: true })).status, 200);
  assert.equal((await change("2026-12-14", { skipped: true })).status, 200);
  assert.deepEqual(await state("2026-12-07"), [[1, true, false]]);
  assert.deepEqual(await state("2026-12-14"), [[1, false, true]]);
  assert.deepEqual(await state("2026-12-21"), [[1, false, false]]);
  await change("2026-12-14", { skipped: false });
  assert.deepEqual(await state("2026-12-14"), [[1, false, false]]);
  assert.equal((await change("2026-11-30", { checked: true })).status, 404, "not on that week's list");
  assert.equal((await change("2026-11-30", { every: 2 })).status, 404, "not on that week's list");
  assert.equal((await change("2026-12-07", { every: 3 })).status, 400);

  // Choosing a section moves it there in every week.
  assert.equal((await change("2027-01-25", { section: "other" })).status, 200);
  assert.equal((await change("2027-01-25", { section: "aisle 9" })).status, 400);
  const moved = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.staples;
  assert.deepEqual(moved.map((s) => [s.section, s.every]), [["other", 1]]);
});

test("a new rhythm holds from the week it is chosen in, and earlier weeks keep the one they had", async () => {
  const { token } = await signUp();
  const water = await makeStaple(token, "Case of water", 1);
  const change = (start, body) => call("PUT", `/weeks/${start}/staples/${water.id}`, { token, body });
  const every = async (start) => (await call("GET", `/weeks/${start}/grocery`, { token })).body.staples.map((s) => s.every);
  const weeks = async (...starts) => Promise.all(starts.map(every));
  const ordered = async (start) => (await call("GET", `/weeks/${start}/orders`, { token })).body.orders.flatMap((o) => o.items.map((i) => i.label));

  // Every 2 weeks from the week of 12-14: the week of 12-07, and its orders, still hold the water.
  assert.equal((await change("2026-12-14", { every: 2 })).status, 200);
  assert.deepEqual(await weeks("2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"), [[1], [2], [], [2]]);
  assert.deepEqual(await ordered("2026-12-07"), ["Case of water"]);

  // A second change, from the week of 12-28, leaves the weeks before it as they were.
  assert.equal((await change("2026-12-28", { every: 4 })).status, 200);
  assert.deepEqual(await weeks("2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04", "2027-01-25"), [[1], [2], [], [4], [], [4]]);
  // A change from an earlier week holds until the week of the later one.
  assert.equal((await change("2026-12-14", { every: 1 })).status, 200);
  assert.deepEqual(await weeks("2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04"), [[1], [1], [1], [4], []]);
  // Choosing the rhythm a week already has changes nothing.
  const rows = () => db.prepare("SELECT count(*) AS n FROM staple_weeks WHERE staple_id = ?").get(water.id).n;
  const before = rows();
  assert.equal((await change("2026-12-21", { every: 1 })).status, 200);
  assert.equal(rows(), before);
});

test("a staple ticked off in a week it is not due in stays on that week's list when the tick is taken off", async () => {
  const { token } = await signUp();
  const water = await makeStaple(token, "Case of water", 1);
  const change = (start, body) => call("PUT", `/weeks/${start}/staples/${water.id}`, { token, body });
  const state = async (start) => (await call("GET", `/weeks/${start}/grocery`, { token })).body.staples.map((s) => [s.every, s.checked, s.skipped]);

  // Ticked off in the week of 12-21, then every 4 weeks from 12-14: 12-21 keeps it, 12-28 does not list it.
  await change("2026-12-21", { checked: true });
  await change("2026-12-14", { every: 4 });
  assert.deepEqual(await state("2026-12-21"), [[4, true, false]]);
  assert.deepEqual(await state("2026-12-28"), []);
  // Unticked, it is still there, and can be ticked off again.
  assert.equal((await change("2026-12-21", { checked: false })).status, 200);
  assert.deepEqual(await state("2026-12-21"), [[4, false, false]]);
  assert.equal((await change("2026-12-21", { checked: true })).status, 200);
  assert.deepEqual(await state("2026-12-21"), [[4, true, false]]);
});

test("a staple removed for good stays only in the week it is removed from, if it was ticked off or ordered there", async () => {
  const { token } = await signUp();
  const household = db.prepare("SELECT household_id AS id FROM users ORDER BY id DESC LIMIT 1").get().id;
  const list = async (start) => {
    const { extras, staples } = (await call("GET", `/weeks/${start}/grocery`, { token })).body;
    return { extras: extras.map((e) => [e.name, e.checked]), staples: staples.map((s) => s.name) };
  };
  const remove = (start, staple) => call("DELETE", `/weeks/${start}/staples/${staple.id}`, { token });
  const water = await makeStaple(token, "Case of water", 1);
  await call("PUT", `/weeks/2026-12-07/staples/${water.id}`, { token, body: { checked: true } });
  await call("PUT", "/weeks/2026-12-14/orders/placed", { token, body: { keys: [`staple:${water.id}`], placed: true } });
  await call("PUT", `/weeks/2026-12-21/staples/${water.id}`, { token, body: { checked: true } });

  // Removed from the week of 12-14, where it was ordered: that week keeps it, still ordered, and no other week lists it.
  assert.equal((await remove("2026-12-14", water)).status, 200);
  assert.deepEqual(await list("2026-12-14"), { extras: [["Case of water", false]], staples: [] });
  assert.deepEqual((await call("GET", "/weeks/2026-12-14/orders", { token })).body.ordered.map((i) => i.label), ["Case of water"]);
  for (const start of ["2026-12-07", "2026-12-21", "2026-12-28"]) assert.deepEqual(await list(start), { extras: [], staples: [] });
  assert.equal(db.prepare("SELECT count(*) AS n FROM staple_weeks WHERE staple_id = ?").get(water.id).n, 0);
  assert.equal((await remove("2026-12-14", water)).status, 404);

  // Removed from a week where nothing was done with it, it leaves nothing behind.
  const towels = await makeStaple(token, "Paper towels", 1);
  await call("PUT", `/weeks/2026-12-07/staples/${towels.id}`, { token, body: { checked: true } });
  assert.equal((await remove("2026-12-28", towels)).status, 200);
  for (const start of ["2026-12-07", "2026-12-28"]) assert.deepEqual((await list(start)).staples, []);
  assert.deepEqual((await list("2026-12-07")).extras, []);

  // A week that holds as many added items as it may loses the staple with the rest: the removal still goes ahead.
  const soap = await makeStaple(token, "Dish soap", 1);
  await call("PUT", `/weeks/2026-12-07/staples/${soap.id}`, { token, body: { checked: true } });
  const fill = db.prepare("INSERT INTO grocery_extras (household_id, week_start, name) VALUES (?, '2026-12-07', 'Filler')");
  for (let n = 0; n < LIMITS.extrasPerWeek; n++) fill.run(household);
  assert.equal((await remove("2026-12-07", soap)).status, 200);
  const week = await list("2026-12-07");
  assert.deepEqual([week.extras.length, week.extras.some(([name]) => name === "Dish soap"), week.staples], [LIMITS.extrasPerWeek, false, []]);
});

test("a household keeps a limited number of staples, and they go with the household", async () => {
  const person = await signUp();
  const { token } = person;
  const household = db.prepare("SELECT household_id AS id FROM users WHERE email = ?").get(person.email).id;
  const fill = db.prepare("INSERT INTO staples (household_id, name, section) VALUES (?, ?, 'pantry') RETURNING id");
  const weekly = db.prepare("INSERT INTO staple_weeks (staple_id, week_start, every) VALUES (?, '2026-12-07', 1)");
  for (let n = 1; n < LIMITS.staples; n++) weekly.run(fill.get(household, `Thing ${n}`).id);
  const water = await makeStaple(token, "Case of water", 1);
  const soap = (await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Dish soap" } })).body.extra;
  assert.equal((await call("POST", "/weeks/2026-12-07/staples", { token, body: { extra_id: soap.id, every: 1 } })).status, 400);
  const list = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body;
  assert.deepEqual([list.staples.length, list.extras.map((e) => e.name)], [LIMITS.staples, ["Dish soap"]], "the item stays on the list");

  await call("PUT", `/weeks/2026-12-07/staples/${water.id}`, { token, body: { checked: true } });
  assert.equal((await call("DELETE", "/account", { token, body: { password: PASSWORD } })).status, 200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM staples WHERE household_id = ?").get(household).n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM staple_weeks WHERE staple_id = ?").get(water.id).n, 0);
});

test("a week's list is split into orders that each reach the target, first day and household items first", () => {
  const days = ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"];
  const food = (name, day, price, group = name, quantity = 2) => ({ key: `${group}@${day}`, keys: [`${group}@${day}`], group, fact: name, name, day, price, kind: "food", quantity });
  const house = (name, day, price) => ({ ...food(name, day, price), kind: "household" });
  const split = (items) => buildOrders({ days, items, minimum: 35, target: 40 }).map((o) => [o.days.map((d) => d.slice(8)), o.items.map((i) => i.name), o.total, o.short]);

  // Day one alone is short of the target, so the first order takes day two as well.
  assert.deepEqual(
    split([
      food("pizza", days[0], 12),
      house("soap", null, 4),
      house("plates", days[5], 6),
      food("steak", days[1], 30),
      food("fish", days[2], 25),
      food("rice", days[2], 20),
      food("eggs", days[4], 8),
    ]),
    [
      [["09", "10"], ["soap", "plates", "pizza", "steak"], 52, false],
      // The last day's eggs would be an order under the minimum, so they join the one before.
      [["11", "13"], ["fish", "rice", "eggs"], 53, false],
    ],
  );

  // An order that reaches the target stands alone, and the next starts on the next day with food.
  assert.deepEqual(split([food("roast", days[0], 45), food("fish", days[3], 41), food("eggs", days[6], 44)]), [
    [["09"], ["roast"], 45, false],
    [["12"], ["fish"], 41, false],
    [["15"], ["eggs"], 44, false],
  ]);

  // A week that cannot reach the minimum is one order, marked short. Unknown prices count as nothing.
  assert.deepEqual(split([food("pizza", days[2], 12), food("mystery", days[4], null)]), [[["11", "13"], ["pizza", "mystery"], 12, true]]);
  assert.deepEqual(split([]), []);

  // The same thing cooked on several days is bought once in an order: one line, priced once.
  const eggs = buildOrders({ days, items: days.slice(0, 5).map((day) => food("eggs", day, 4, "egg")), minimum: 35, target: 40 });
  assert.deepEqual(eggs.map((o) => [o.items.length, o.items[0].quantity, o.items[0].keys.length, o.total, o.short]), [[1, 10, 5, 4, true]]);
  // A day that gives no amount leaves the amount of the others.
  assert.equal(buildOrders({ days, items: [food("eggs", days[0], 4, "egg", null), food("eggs", days[1], 4, "egg", 12)], minimum: 35, target: 40 })[0].items[0].quantity, 12);
  // The same name in two units is two lines but one purchase: flour by the cup and by the
  // spoon is one bag, so $30 of flour lines and a $20 roast do not make an order of $50.
  const flour = buildOrders({
    days,
    items: [food("flour", days[0], 15, "flour|cup"), food("flour", days[0], 15, "flour|tbsp"), food("roast", days[0], 20), food("fish", days[1], 30)],
    minimum: 35,
    target: 40,
  });
  assert.deepEqual(flour.map((o) => [o.items.length, o.total]), [[4, 65]]);
  // With a third day that stands alone, where the first order closes shows: it needs the fish.
  const closes = buildOrders({
    days,
    items: [food("flour", days[0], 15, "flour|cup"), food("flour", days[0], 15, "flour|tbsp"), food("roast", days[0], 20), food("fish", days[1], 30), food("lamb", days[2], 40)],
    minimum: 35,
    target: 40,
  });
  assert.deepEqual(closes.map((o) => o.total), [65, 40]);
  // An order between the minimum and the target is not short.
  assert.equal(buildOrders({ days, items: [food("roast", days[0], 37)], minimum: 35, target: 40 })[0].short, false);

  // What an order already placed holds counts as nothing, but stays listed; added by hand, it is bought again.
  // Fresh food is held for its day alone: the fish for the first day, not the second.
  const bought = new Map([
    ["oil", new Set()],
    ["fish", new Set([days[0]])],
  ]);
  const left = (items) => buildOrders({ days, items, bought, minimum: 35, target: 40 }).map((o) => [o.items.map((i) => i.name), o.total, o.short]);
  const fresh = (name, day, price, group) => ({ ...food(name, day, price, group), fresh: true });
  assert.deepEqual(left([food("oil", days[0], 9), food("steak", days[0], 30)]), [[["oil", "steak"], 30, true]]);
  assert.deepEqual(left([food("oil", days[0], 9, "oil|cup"), { ...food("oil", null, 9, "extra:1"), added: true }, food("steak", days[0], 30)]), [
    [["oil", "oil", "steak"], 39, false],
  ]);
  assert.deepEqual(left([fresh("fish", days[0], 30, "fish|oz"), fresh("fish", days[1], 30)]), [[["fish", "fish"], 30, true]]);
});

test("an estimate missing or out of range is left out, and answers line up with the items asked", () => {
  const out = tidyPrices([{ number: 2, price: 3.456, kind: "food" }, { number: 1, price: 0, kind: "food" }, { number: 9, price: 5, kind: "food" }, { number: 3, price: 5000, kind: "household" }], 4);
  assert.deepEqual(out, [{ price: null, kind: "food" }, { price: 3.46, kind: "food" }, { price: null, kind: "household" }, null]);
});

test("an item still to buy from a placed suggestion is stored as it was shown, with a plural unit above 1", async () => {
  const { token } = await signUp();
  const meal = {
    date: "2026-12-09",
    slot: "dinner",
    title: "Bean chili",
    servings: 4,
    steps: ["Simmer."],
    ingredients: [
      { quantity: 1, unit: "cup", name: "rice", section: "pantry", on_hand: true },
      { quantity: 2, unit: "can", name: "black beans", section: "pantry", on_hand: false },
      { quantity: 1, unit: "can", name: "corn", section: "pantry", on_hand: false },
      { quantity: 2, unit: "lb", name: "ground beef", section: "meat", on_hand: false },
    ],
  };
  assert.equal((await call("POST", "/plan/accept", { token, body: { week: "2026-12-07", meals: [meal] } })).status, 201);
  const extras = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.extras.map((e) => e.name);
  assert.deepEqual(extras, ["2 cans black beans", "1 can corn", "2 lb ground beef"]);
  const lines = (await call("GET", "/weeks/2026-12-07/orders", { token })).body.orders.flatMap((o) => o.items.map((i) => i.label));
  assert.deepEqual(lines.sort(), ["1 can corn", "2 cans black beans", "2 lb ground beef"]);
});

test("prices are estimated once, corrected by the person, and the week's orders follow them", async () => {
  const person = await signUp();
  const { token } = person;
  const orders = async (start = "2026-12-07") => (await call("GET", `/weeks/${start}/orders`, { token })).body;
  const estimate = () => call("POST", "/weeks/2026-12-07/orders/estimate", { token });

  const recipe = (await call("POST", "/recipes", { token, body: { title: "Curry", ingredients_text: "2 lb chicken thighs\n1 can black beans" } })).body.recipe;
  await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", recipe_id: recipe.id, title: "Curry" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-08", slot: "dinner", title: "Frozen pizza" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-10", slot: "dinner", title: "Steak" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-12", slot: "dinner", recipe_id: recipe.id, title: "Curry" } });
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Dish soap" } });

  // Before any price is known: one order holding everything, short. Chicken
  // does not keep, so it is a line for each day it is cooked; the beans
  // for both curries are one line.
  let week = await orders();
  assert.equal(week.minimum, 35);
  assert.equal(week.unknown, 5);
  assert.deepEqual(week.orders.map((o) => [o.items.map((i) => i.label).sort(), o.total, o.short]), [
    [["2 cans black beans", "4 lb chicken thighs", "Dish soap", "Frozen pizza", "Steak"], 0, true],
  ]);

  assert.equal((await estimate()).status, 403, "needs a confirmed email");
  await verify(person);
  const first = await estimate();
  assert.equal(first.status, 200);
  assert.equal(first.body.estimated, 5, "chicken is asked about once");
  assert.deepEqual([...priceCalls.at(-1)].sort(), ["2 can black beans", "2 lb chicken thighs", "Dish soap", "Frozen pizza", "Steak"]);

  // $10 an item, soap $4. Monday's chicken and beans with the soap are $24, so Tuesday's
  // pizza ($34) and Thursday's steak ($44) join. Saturday's chicken alone would be an order
  // under the minimum, so it joins too, as part of the one chicken line, bought once.
  week = await orders();
  assert.equal(week.unknown, 0);
  assert.deepEqual(
    week.orders.map((o) => [o.days, o.items.map((i) => i.label).sort(), o.total]),
    [[["2026-12-07", "2026-12-08", "2026-12-10", "2026-12-12"], ["2 cans black beans", "4 lb chicken thighs", "Dish soap", "Frozen pizza", "Steak"], 44]],
  );
  assert.equal(week.orders[0].items.find((i) => i.name === "Dish soap").kind, "household");

  // Nothing unknown is left, so asking again makes no call and uses none of the day's allowance.
  const calls = priceCalls.length;
  assert.equal((await estimate()).body.estimated, 0);
  assert.equal(priceCalls.length, calls);

  // The person's price is kept: a new estimate never replaces it, and it applies in other weeks.
  assert.equal((await call("PUT", "/items/fact", { token, body: { name: "steak", price: 32.5 } })).status, 200);
  assert.equal((await call("PUT", "/items/fact", { token, body: { name: "Steak", price: -1 } })).status, 400);
  week = await orders();
  const steak = week.orders.flatMap((o) => o.items).find((i) => i.name === "Steak");
  assert.deepEqual([steak.price, steak.price_set], [32.5, true]);
  assert.deepEqual(week.orders.map((o) => o.total), [66.5]);

  // An estimate never replaces what the person set, and a name matches in singular or plural:
  // the kind set for "Lobster tails" holds for "Lobster tail", and "Steaks" is the Steak line.
  await call("PUT", "/items/fact", { token, body: { name: "Lobster tails", kind: "household" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-11", slot: "dinner", title: "Lobster tail" } });
  await call("POST", "/plan", { token, body: { date: "2026-12-11", slot: "lunch", title: "Steaks" } });
  assert.equal((await estimate()).body.estimated, 1, "only the lobster lacks a price");
  week = await orders();
  const all = week.orders.flatMap((o) => o.items);
  assert.deepEqual(all.filter((i) => /lobster|steak/i.test(i.name)).map((i) => [i.name, i.price, i.kind]).sort(), [
    ["Lobster tail", 10, "household"],
    ["Steak", 32.5, "food"],
  ]);
  for (const title of ["Lobster tail", "Steaks"]) {
    const entry = (await call("GET", "/weeks/2026-12-07", { token })).body.entries.find((e) => e.title === title);
    await call("DELETE", `/plan/${entry.id}`, { token });
  }
  week = await orders();

  // Marking the household item as food moves nothing here, but is remembered; marking an order as placed takes it out.
  await call("PUT", "/items/fact", { token, body: { name: "Dish soap", kind: "food" } });
  assert.equal((await orders()).orders[0].items.find((i) => i.name === "Dish soap").kind, "food");
  const keys = week.orders[0].items.filter((i) => i.name !== "Steak").flatMap((i) => i.keys);
  // A key that is not on the week's list is not stored.
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: ["not on the list"], placed: true } });
  const marks = () => db.prepare("SELECT count(*) AS n FROM grocery_ordered WHERE household_id = (SELECT household_id FROM users WHERE email = ?)").get(person.email).n;
  assert.equal(marks(), 0);
  assert.equal((await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys, placed: true } })).status, 200);
  week = await orders();
  assert.deepEqual(week.ordered.map((i) => i.label).sort(), ["2 cans black beans", "4 lb chicken thighs", "Dish soap", "Frozen pizza"]);
  assert.deepEqual(week.orders.map((o) => [o.items.map((i) => i.name), o.total, o.short]), [[["Steak"], 32.5, true]]);

  // An added item that is deleted takes its mark with it: the next item added is not shown as ordered.
  const soap = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.extras[0];
  await call("DELETE", `/grocery/extras/${soap.id}`, { token });
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Hand soap" } });
  week = await orders();
  assert.deepEqual(week.ordered.map((i) => i.name).sort(), ["Frozen pizza", "black beans", "chicken thighs"]);
  assert.deepEqual(week.orders.map((o) => o.items.map((i) => i.name).sort()), [["Hand soap", "Steak"]]);

  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: week.ordered.find((i) => i.name === "Frozen pizza").keys, placed: false } });
  assert.equal((await orders()).ordered.length, 2);

  // Ticking an item off as got removes it from the orders.
  const listed = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.items.find((i) => i.name === "Steak");
  await call("PUT", "/weeks/2026-12-07/grocery/check", { token, body: { key: listed.key, checked: true } });
  assert.equal((await orders()).orders.flatMap((o) => o.items).some((i) => i.name === "Steak"), false);

  // The household's own minimum.
  assert.equal((await call("PUT", "/household", { token, body: { order_minimum: 0 } })).status, 400);
  assert.equal((await call("PUT", "/household", { token, body: { order_minimum: 50 } })).body.user.order_minimum, 50);
  assert.equal((await call("GET", "/me", { token })).body.user.week_starts_on, 1, "the start day is left as it was");
  assert.equal((await orders()).minimum, 50);

  // Price estimates have their own daily cap, apart from meal suggestions.
  // Two calls have been made above.
  for (let n = 0; n < LIMITS.priceCallsPerDay - 2; n++) {
    await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: `Thing ${n}` } });
    assert.equal((await estimate()).status, 200);
  }
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "One more thing" } });
  assert.equal((await estimate()).status, 429);
  assert.equal((await call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand: "rice" } })).status, 200);
});

test("one household cannot read or change another's prices and orders", async () => {
  const mine = await signUp();
  const theirs = await signUp();
  await verify(mine);
  const meal = (await call("POST", "/plan", { token: mine.token, body: { date: "2026-12-07", slot: "dinner", title: "Steak" } })).body.entry;
  await call("POST", "/plan", { token: theirs.token, body: { date: "2026-12-07", slot: "dinner", title: "Steak" } });
  await call("PUT", "/items/fact", { token: mine.token, body: { name: "Steak", price: 30, kind: "household" } });
  const key = (await call("GET", "/weeks/2026-12-07/orders", { token: mine.token })).body.orders[0].items[0].key;
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token: mine.token, body: { keys: [key], placed: true } });

  const other = (await call("GET", "/weeks/2026-12-07/orders", { token: theirs.token })).body;
  assert.deepEqual(other.ordered, []);
  assert.deepEqual(other.orders[0].items.map((i) => [i.name, i.price, i.kind]), [["Steak", null, "food"]]);
  await call("PUT", "/items/fact", { token: theirs.token, body: { name: "Steak", price: 12 } });
  const stillMine = (await call("GET", "/weeks/2026-12-07/orders", { token: mine.token })).body.ordered[0];
  assert.deepEqual([stillMine.price, stillMine.kind], [30, "household"]);
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token: theirs.token, body: { keys: [key], placed: false } });
  assert.equal((await call("GET", "/weeks/2026-12-07/orders", { token: mine.token })).body.ordered.length, 1);
  // A mark whose meal is gone is listed to its own household only, and only it can take it off.
  await call("DELETE", `/plan/${meal.id}`, { token: mine.token });
  assert.deepEqual((await call("GET", "/weeks/2026-12-07/orders", { token: theirs.token })).body.ordered, []);
  const gone = (await call("GET", "/weeks/2026-12-07/orders", { token: mine.token })).body.ordered;
  assert.deepEqual(gone.map((i) => [i.label, i.price, i.keys]), [["steak", 30, [key]]]);
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token: theirs.token, body: { keys: [key], placed: false } });
  assert.equal((await call("GET", "/weeks/2026-12-07/orders", { token: mine.token })).body.ordered.length, 1);
  assert.equal((await call("GET", "/weeks/2026-12-07/orders")).status, 401);
});

test("a price call asks about a limited number of items, and remembered items have a limit", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const lines = Array.from({ length: LIMITS.ingredientsPerRecipe }, (_, n) => `1 jar thing number ${n}`).join("\n");
  for (const [title, date] of [["Big pot", "2026-12-07"], ["Other pot", "2026-12-08"]]) {
    const text = title === "Big pot" ? lines : lines.replaceAll("thing", "item");
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text: text } })).body.recipe;
    await call("POST", "/plan", { token, body: { date, slot: "dinner", recipe_id: recipe.id, title } });
  }
  const first = await call("POST", "/weeks/2026-12-07/orders/estimate", { token });
  assert.equal(priceCalls.at(-1).length, LIMITS.itemsPerPriceCall);
  assert.equal(first.body.estimated, LIMITS.itemsPerPriceCall);

  // With the household at its limit of remembered items, an estimate saves what fits and no more.
  const household = db.prepare("SELECT household_id AS id FROM users WHERE email = ?").get(person.email).id;
  const known = db.prepare("SELECT count(*) AS n FROM item_facts WHERE household_id = ?").get(household).n;
  const fill = db.prepare("INSERT INTO item_facts (household_id, name, price, kind) VALUES (?, ?, 1, 'food')");
  for (let n = known; n < LIMITS.itemFacts - 3; n++) fill.run(household, `filler ${n}`);
  assert.equal((await call("POST", "/weeks/2026-12-07/orders/estimate", { token })).body.estimated, 3);
  assert.equal((await call("PUT", "/items/fact", { token, body: { name: "One more", price: 2 } })).status, 400);
  assert.equal((await call("PUT", "/items/fact", { token, body: { name: "filler 500", price: 2 } })).status, 200, "a remembered item can still be corrected");

  // Marks as ordered have a limit for the week.
  const keys = (await call("GET", "/weeks/2026-12-07/orders", { token })).body.orders.flatMap((o) => o.items.flatMap((i) => i.keys));
  assert.equal(keys.length, 200);
  const mark = db.prepare("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (?, '2026-12-08', ?)");
  for (let n = 0; n < LIMITS.ticksPerWeek - 1; n++) mark.run(household, `old mark ${n}`);
  assert.equal((await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: keys.slice(0, 2), placed: true } })).status, 400);
  assert.equal((await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: keys.slice(0, 1), placed: true } })).status, 200);
});

test("a pantry item in two units is bought once, with the first day that needs it", async () => {
  const { token } = await signUp();
  const price = (name, amount) => call("PUT", "/items/fact", { token, body: { name, price: amount, kind: "food" } });
  const plan = async (date, title, ingredients_text) => {
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
    await call("POST", "/plan", { token, body: { date, slot: "dinner", recipe_id: recipe.id, title } });
  };
  await plan("2026-12-07", "Monday roast", "1 can capers\n1 cup flour\n1 tbsp olive oil");
  await plan("2026-12-12", "Saturday bake", "1 can pickles\n2 tbsp flour\n0.25 cup olive oil");
  for (const [name, amount] of [["capers", 40], ["pickles", 30], ["flour", 5], ["olive oil", 8]]) await price(name, amount);

  // Saturday's order is only the pickles, $30, under the minimum, so the week is one order:
  // the flour and oil are in it once each.
  const week = (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  assert.deepEqual(week.orders.map((o) => [o.days, o.total, o.short]), [[["2026-12-07", "2026-12-12"], 83, false]]);
  assert.equal(week.unknown, 0);

  // Added by hand as well, a name is bought with the first order.
  await price("pickles", 45);
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Pickles" } });
  const again = (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  assert.deepEqual(again.orders.map((o) => o.total), [98]);
});

test("an item bought once is bought with the first day that still needs it", async () => {
  const { token } = await signUp();
  const plan = async (date, title, ingredients_text) => {
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
    await call("POST", "/plan", { token, body: { date, slot: "dinner", recipe_id: recipe.id, title } });
  };
  const days = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body.orders.map((o) => o.days);
  await plan("2026-12-07", "Monday bake", "1 cup flour");
  await plan("2026-12-12", "Saturday bake", "2 tbsp flour");
  assert.deepEqual(await days(), [["2026-12-07"]]);

  // Once Monday's flour is ticked off as got, Saturday's is bought for Saturday.
  const monday = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.items.find((i) => i.unit === "cup");
  await call("PUT", "/weeks/2026-12-07/grocery/check", { token, body: { key: monday.key, checked: true } });
  assert.deepEqual(await days(), [["2026-12-12"]]);
});

test("what an order already placed holds counts as nothing in the orders left, unless it is added by hand", async () => {
  const { token } = await signUp();
  const orders = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const left = async () => (await orders()).orders.map((o) => [o.days, o.items.map((i) => i.label).sort(), o.total, o.short]);
  const plan = async (date, slot, title, ingredients_text) => {
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
    return (await call("POST", "/plan", { token, body: { date, slot, recipe_id: recipe.id, title } })).body.entry;
  };
  for (const [name, price] of [["steak", 40], ["olive oil", 9], ["salmon", 30]]) {
    await call("PUT", "/items/fact", { token, body: { name, price, kind: "food" } });
  }

  // Monday's steak and oil are one order, and it is placed.
  const dinner = await plan("2026-12-07", "dinner", "Steak", "1 lb steak\n1 tbsp olive oil");
  const monday = (await orders()).orders;
  assert.deepEqual(monday.map((o) => [o.days, o.total]), [[["2026-12-07"], 49]]);
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: monday[0].items.flatMap((i) => i.keys), placed: true } });

  // Friday needs salmon and more oil. The oil stays listed, for Friday, but Monday's order
  // holds it: what is left to order is $30 of salmon, under the $35 minimum.
  await plan("2026-12-11", "dinner", "Salmon", "1 lb salmon\n1/4 cup olive oil");
  const friday = [[["2026-12-11"], ["0.25 cup olive oil", "1 lb salmon"], 30, true]];
  assert.deepEqual((await orders()).ordered.map((i) => i.label).sort(), ["1 lb steak", "1 tbsp olive oil"]);
  assert.deepEqual(await left(), friday);

  // The order still holds the oil once its lines are ticked off as got, or its meal is marked as had.
  const tick = (key, checked) => call("PUT", "/weeks/2026-12-07/grocery/check", { token, body: { key, checked } });
  const got = (await call("GET", "/weeks/2026-12-07/grocery", { token })).body.items.filter((i) => i.recipes.includes("Steak")).map((i) => i.key);
  assert.equal(got.length, 2);
  for (const key of got) await tick(key, true);
  assert.deepEqual(await left(), friday);
  for (const key of got) await tick(key, false);
  await call("PUT", `/plan/${dinner.id}/have`, { token, body: { have: true } });
  assert.deepEqual(await left(), friday);
  await call("PUT", `/plan/${dinner.id}/have`, { token, body: { have: false } });

  // Fresh food the order holds for the same day, in another unit, counts as nothing too.
  await plan("2026-12-07", "lunch", "Steak salad", "8 oz steak");
  assert.deepEqual(await left(), [[["2026-12-11"], ["0.25 cup olive oil", "1 lb salmon", "8 oz steak"], 30, true]]);

  // An item added by hand after the order was placed is a second purchase.
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Olive oil" } });
  assert.deepEqual(await left(), [[["2026-12-11"], ["0.25 cup olive oil", "1 lb salmon", "8 oz steak", "Olive oil"], 39, false]]);

  // Once ordered, an item added by hand holds its name as a recipe's line does, ticked off or not.
  await call("PUT", "/items/fact", { token, body: { name: "rice", price: 5, kind: "food" } });
  const rice = (await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Rice" } })).body.extra;
  const rest = (await orders()).orders[0];
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: rest.items.flatMap((i) => i.keys), placed: true } });
  await plan("2026-12-12", "dinner", "Rice bowl", "1 cup rice\n1 lb salmon");
  const saturday = [[["2026-12-12"], ["1 cup rice", "1 lb salmon"], 30, true]];
  assert.deepEqual(await left(), saturday);
  await call("PUT", `/grocery/extras/${rice.id}`, { token, body: { checked: true } });
  assert.deepEqual(await left(), saturday);
});

// A household with Monday's steak and oil and Friday's salmon and oil planned, each priced.
async function steakAndSalmonWeek() {
  const person = await signUp();
  const { token } = person;
  for (const [name, price] of [["steak", 40], ["olive oil", 9], ["salmon", 30]]) {
    await call("PUT", "/items/fact", { token, body: { name, price, kind: "food" } });
  }
  const plan = async (date, title, ingredients_text) => {
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
    return (await call("POST", "/plan", { token, body: { date, slot: "dinner", recipe_id: recipe.id, title } })).body.entry;
  };
  const monday = await plan("2026-12-07", "Steak", "1 lb steak\n1 tbsp olive oil");
  const friday = () => plan("2026-12-11", "Salmon", "1 lb salmon\n1/4 cup olive oil");
  const week = async (start = "2026-12-07") => (await call("GET", `/weeks/${start}/orders`, { token })).body;
  const place = async (start, items, placed) =>
    call("PUT", `/weeks/${start}/orders/placed`, { token, body: { keys: items.flatMap((i) => i.keys), placed } });
  const household = db.prepare("SELECT household_id AS id FROM users WHERE email = ?").get(person.email).id;
  const marks = (start) =>
    db
      .prepare("SELECT key FROM grocery_ordered WHERE household_id = ? AND week_start = ? ORDER BY key")
      .all(household, start)
      .map((row) => row.key);
  return { token, household, monday, friday, week, place, marks };
}

// What the screen is shown of a week's orders, and of what is ordered.
const ordersShown = (week) => [week.orders.map((o) => [o.days, o.items.map((i) => [i.label, i.covered]).sort(), o.total, o.short]), week.unknown];
const orderedShown = (week) => week.ordered.map((i) => [i.label, i.price, i.covered, [...i.keys].sort()]);

test("a placed order's marks stay listed as ordered after their meal is deleted or moved, and moving them back leaves the week as if never ordered", async () => {
  // A week that was never ordered from: Friday's salmon and oil, $39.
  const never = await steakAndSalmonWeek();
  await call("DELETE", `/plan/${never.monday.id}`, { token: never.token });
  await never.friday();
  const unordered = ordersShown(await never.week());
  assert.deepEqual(unordered, [[[["2026-12-11"], [["0.25 cup olive oil", false], ["1 lb salmon", false]], 39, false]], 0]);

  for (const how of ["deleted", "moved"]) {
    const { token, household, monday, friday, week, place, marks } = await steakAndSalmonWeek();
    await place("2026-12-07", (await week()).orders[0].items, true);
    await friday();
    // Monday's order holds the oil, so Friday's order is $30 of salmon, under the $35 minimum.
    const held = [[[["2026-12-11"], [["0.25 cup olive oil", true], ["1 lb salmon", false]], 30, true]], 0];
    assert.deepEqual(ordersShown(await week()), held);

    if (how === "deleted") await call("DELETE", `/plan/${monday.id}`, { token });
    else await call("PUT", `/plan/${monday.id}`, { token, body: { date: "2026-12-14", slot: "dinner", recipe_id: monday.recipe_id, title: "Steak" } });
    if (how === "moved") await place("2026-12-14", (await week("2026-12-14")).orders[0].items, true);
    // A mark that holds no name is not listed.
    db.prepare("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (?, '2026-12-07', 'extra:999999')").run(household);

    // The orders are as they were; the marks are listed by the names they hold, with the remembered price.
    const before = await week();
    assert.deepEqual(ordersShown(before), held, how);
    assert.deepEqual(
      orderedShown(before),
      [
        ["olive oil", 9, false, ["olive oil|tbsp"]],
        ["steak", 40, false, ["steak|lb@2026-12-07"]],
      ],
      how,
    );

    // "Move these back": the week is as one never ordered from. Only the mark that holds no name
    // is left, and the next week's order is untouched.
    const nextWeek = how === "moved" ? orderedShown(await week("2026-12-14")) : [];
    await place("2026-12-07", before.ordered, false);
    const after = await week();
    assert.deepEqual(after.ordered, [], how);
    assert.deepEqual(ordersShown(after), unordered, how);
    assert.deepEqual(marks("2026-12-07"), ["extra:999999"], how);
    assert.deepEqual(orderedShown(await week("2026-12-14")), nextWeek, how);
    if (how === "moved") assert.deepEqual(marks("2026-12-14"), ["olive oil|tbsp", "steak|lb@2026-12-14"]);
  }
});

test("moving a placed order back takes off the marks of its lines ticked off as got", async () => {
  const { token, week, place, friday, marks } = await steakAndSalmonWeek();
  await place("2026-12-07", (await week()).orders[0].items, true);
  await friday();
  const tick = async (person, unit) => {
    const item = (await call("GET", "/weeks/2026-12-07/grocery", { token: person })).body.items.find((i) => i.name === "olive oil" && i.unit === unit);
    await call("PUT", "/weeks/2026-12-07/grocery/check", { token: person, body: { key: item.key, checked: true } });
  };
  await tick(token, "tbsp");

  // The ticked-off oil is still held by the order and listed as ordered, with its amount.
  const before = await week();
  assert.deepEqual(ordersShown(before), [[[["2026-12-11"], [["0.25 cup olive oil", true], ["1 lb salmon", false]], 30, true]], 0]);
  assert.deepEqual(orderedShown(before), [
    ["1 lb steak", 40, false, ["steak|lb@2026-12-07"]],
    ["1 tbsp olive oil", 9, false, ["olive oil|tbsp"]],
  ]);

  // "Move these back" takes both marks off: the week is as one with the same oil ticked off and never ordered from.
  await place("2026-12-07", before.ordered, false);
  const after = await week();
  assert.deepEqual(after.ordered, []);
  assert.deepEqual(marks("2026-12-07"), []);
  const never = await steakAndSalmonWeek();
  await never.friday();
  await tick(never.token, "tbsp");
  const unordered = ordersShown(await never.week());
  assert.deepEqual(unordered, [[[["2026-12-07", "2026-12-11"], [["0.25 cup olive oil", false], ["1 lb salmon", false], ["1 lb steak", false]], 79, false]], 0]);
  assert.deepEqual(ordersShown(after), unordered);
});

test("marks whose line has gone are listed once for each name they hold, after the listed lines and sorted by name, with the household's price and kind", async () => {
  const { token } = await signUp();
  await call("PUT", "/items/fact", { token, body: { name: "steak", price: 40, kind: "household" } });
  await call("PUT", "/items/fact", { token, body: { name: "tuna", price: 12, kind: "food" } });
  const recipe = async (title, ingredients_text) => (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
  const plan = async (date, { id, title }) => (await call("POST", "/plan", { token, body: { date, slot: "dinner", recipe_id: id, title } })).body.entry;
  const steak = await recipe("Steak", "1 lb steak\n8 oz egg noodles\n1 egg");
  const monday = await plan("2026-12-07", steak);
  const wednesday = await plan("2026-12-09", steak);
  await plan("2026-12-11", await recipe("Tuna", "1 lb tuna"));
  const week = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const place = async (items, placed) =>
    call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: items.flatMap((i) => i.keys), placed } });
  await place((await week()).orders.flatMap((o) => o.items), true);
  await call("DELETE", `/plan/${monday.id}`, { token });
  await call("DELETE", `/plan/${wednesday.id}`, { token });

  // Tuna is still listed and comes first. Monday's and Wednesday's steak is one row holding both marks,
  // with the remembered price and kind; a name with nothing remembered has no price and is food.
  const before = await week();
  assert.deepEqual(
    before.ordered.map((i) => [i.label, i.day, i.price, i.kind, [...i.keys].sort()]),
    [
      ["1 lb tuna", "2026-12-11", 12, "food", ["tuna|lb@2026-12-11"]],
      ["egg", null, null, "food", ["egg|@2026-12-07", "egg|@2026-12-09"]],
      ["egg noodle", null, null, "food", ["egg noodle|oz@2026-12-07", "egg noodle|oz@2026-12-09"]],
      ["steak", null, 40, "household", ["steak|lb@2026-12-07", "steak|lb@2026-12-09"]],
    ],
  );
  // Nothing is left to order, and a gone name with no price is not counted as unknown.
  assert.deepEqual([before.orders, before.unknown], [[], 0]);

  // "Move these back" takes every mark off.
  await place(before.ordered, false);
  assert.deepEqual((await week()).ordered, []);
});

// An item added to the week of 2026-12-07 and made a staple that is due every week.
async function weeklyStaple(token, name) {
  const { extra } = (await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name } })).body;
  return (await call("POST", "/weeks/2026-12-07/staples", { token, body: { extra_id: extra.id, every: 1 } })).body.staple;
}

test("marks whose line has gone and whose names differ only in case and plural share one row, spelled as the first mark read", async () => {
  const { token } = await signUp();
  const week = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const place = async (keys, placed) => call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys, placed } });
  // Staples' marks are read by name, ignoring case, so "Green Bean" is read before "green beans",
  // though it is made second.
  const second = await weeklyStaple(token, "green beans");
  const first = await weeklyStaple(token, "Green Bean");
  await place([`staple:${first.id}`, `staple:${second.id}`], true);
  for (const { id } of [first, second]) await call("PUT", `/weeks/2026-12-07/staples/${id}`, { token, body: { skipped: true } });

  const { ordered } = await week();
  assert.deepEqual(
    ordered.map((i) => [i.name, i.label, [...i.keys].sort()]),
    [["Green Bean", "Green Bean", [`staple:${first.id}`, `staple:${second.id}`].sort()]],
  );

  // "Move these back" takes both marks off.
  await place(ordered[0].keys, false);
  assert.deepEqual((await week()).ordered, []);
});

test("a meal marked as had after its order was placed leaves its marks listed, and they can be moved back", async () => {
  const { token } = await signUp();
  const week = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const place = async (items, placed) =>
    call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: items.flatMap((i) => i.keys), placed } });
  const { recipe } = (await call("POST", "/recipes", { token, body: { title: "Steak", ingredients_text: "1 lb steak\n1 cup rice" } })).body;
  const { entry } = (await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", recipe_id: recipe.id, title: "Steak" } })).body;
  await place((await week()).orders.flatMap((o) => o.items), true);
  const have = (value) => call("PUT", `/plan/${entry.id}/have`, { token, body: { have: value } });
  await have(true);

  // A fresh line's mark and a once-a-week line's mark.
  const before = await week();
  assert.deepEqual(
    before.ordered.map((i) => [i.label, i.keys]),
    [
      ["rice", ["rice|cup"]],
      ["steak", ["steak|lb@2026-12-07"]],
    ],
  );

  // "Move these back" takes both off: with the meal no longer had, both lines are to order again.
  await place(before.ordered, false);
  assert.deepEqual((await week()).ordered, []);
  await have(false);
  const after = await week();
  assert.deepEqual(after.ordered, []);
  assert.deepEqual(after.orders.flatMap((o) => o.items.map((i) => [i.label, i.covered])).sort(), [
    ["1 cup rice", false],
    ["1 lb steak", false],
  ]);
});

test("a staple skipped after it was ordered leaves its mark listed, and it can be moved back", async () => {
  const { token } = await signUp();
  const week = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const place = async (keys, placed) => call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys, placed } });
  const water = await weeklyStaple(token, "Case of water");
  const skip = (skipped) => call("PUT", `/weeks/2026-12-07/staples/${water.id}`, { token, body: { skipped } });
  await place([`staple:${water.id}`], true);
  await skip(true);

  const before = await week();
  assert.deepEqual(
    before.ordered.map((i) => [i.label, i.keys]),
    [["Case of water", [`staple:${water.id}`]]],
  );

  // "Move these back" takes it off: no longer skipped, the staple is to order again.
  await place(before.ordered[0].keys, false);
  assert.deepEqual((await week()).ordered, []);
  await skip(false);
  const after = await week();
  assert.deepEqual(after.ordered, []);
  assert.deepEqual(after.orders.flatMap((o) => o.items.map((i) => [i.label, i.covered])), [["Case of water", false]]);
});

test("the orders response marks the lines an order already placed holds, and their days stay out of the label", async () => {
  const { token } = await signUp();
  const orders = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const covered = (week) => week.orders.map((o) => [o.days, o.items.map((i) => [i.label, i.covered]).sort()]);
  const plan = async (date, slot, title, ingredients_text) => {
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
    await call("POST", "/plan", { token, body: { date, slot, recipe_id: recipe.id, title } });
  };
  for (const [name, price] of [["steak", 40], ["olive oil", 9], ["salmon", 30]]) {
    await call("PUT", "/items/fact", { token, body: { name, price, kind: "food" } });
  }
  await plan("2026-12-07", "dinner", "Steak", "1 lb steak\n1 tbsp olive oil");
  const monday = (await orders()).orders;
  assert.deepEqual(covered({ orders: monday }), [[["2026-12-07"], [["1 lb steak", false], ["1 tbsp olive oil", false]].sort()]]);
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: monday[0].items.flatMap((i) => i.keys), placed: true } });

  // Friday needs only a quarter cup of the oil Monday's order holds: the line is listed, marked, and the order has no day to label.
  await plan("2026-12-11", "dinner", "Oil", "1/4 cup olive oil");
  const only = await orders();
  assert.deepEqual(covered(only), [[[], [["0.25 cup olive oil", true]]]]);
  assert.deepEqual(only.ordered.map((i) => i.covered), [false, false]);

  // With salmon too, the oil is marked and Friday is the order's one day. Fresh steak for Monday
  // in another unit is held for Monday, so it is marked and does not bring Monday into the label.
  await plan("2026-12-11", "lunch", "Salmon", "1 lb salmon");
  await plan("2026-12-07", "lunch", "Steak salad", "8 oz steak");
  assert.deepEqual(covered(await orders()), [[["2026-12-11"], [["0.25 cup olive oil", true], ["1 lb salmon", false], ["8 oz steak", true]]]]);

  // An item added by hand is a second purchase, so it is not marked.
  await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name: "Olive oil" } });
  assert.deepEqual(covered(await orders()), [
    [["2026-12-11"], [["0.25 cup olive oil", true], ["1 lb salmon", false], ["8 oz steak", true], ["Olive oil", false]]],
  ]);
});

test("a line for fresh food on several days is covered only when a placed order holds every one of its days", async () => {
  const { token } = await signUp();
  const orders = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const lines = async () => (await orders()).orders.map((o) => [o.items.map((i) => [i.label, i.covered]), o.total, o.short, o.days]);
  const plan = async (date, title, ingredients_text) => {
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
    await call("POST", "/plan", { token, body: { date, slot: "dinner", recipe_id: recipe.id, title } });
  };
  await call("PUT", "/items/fact", { token, body: { name: "steak", price: 40, kind: "food" } });
  await plan("2026-12-07", "Monday steak", "1 lb steak");
  await plan("2026-12-08", "Tuesday steak", "1 lb steak");
  const first = (await orders()).orders;
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: first.flatMap((o) => o.items.flatMap((i) => i.keys)), placed: true } });
  assert.deepEqual((await orders()).orders, []);

  // Steak in another unit on the two days the orders hold: one line, covered.
  await plan("2026-12-07", "Monday salad", "8 oz steak");
  await plan("2026-12-08", "Tuesday salad", "8 oz steak");
  assert.deepEqual(await lines(), [[[["16 oz steak", true]], 0, true, []]]);

  // A third day no order holds makes it a purchase still to place, offered with its total.
  await plan("2026-12-09", "Wednesday salad", "8 oz steak");
  assert.deepEqual(await lines(), [[[["24 oz steak", false]], 40, false, ["2026-12-09"]]]);
});

test("a line for fresh food is not covered when an uncovered day comes before a covered one", async () => {
  const { token } = await signUp();
  const orders = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const lines = async () => (await orders()).orders.map((o) => [o.items.map((i) => [i.label, i.covered]), o.total, o.short, o.days]);
  const plan = async (date, title, ingredients_text) => {
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
    await call("POST", "/plan", { token, body: { date, slot: "dinner", recipe_id: recipe.id, title } });
  };
  await call("PUT", "/items/fact", { token, body: { name: "steak", price: 40, kind: "food" } });
  await plan("2026-12-08", "Tuesday steak", "1 lb steak");
  const first = (await orders()).orders;
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: first.flatMap((o) => o.items.flatMap((i) => i.keys)), placed: true } });

  // Steak in another unit on Monday, which no order holds, and on Tuesday, which one does.
  await plan("2026-12-07", "Monday salad", "8 oz steak");
  await plan("2026-12-08", "Tuesday salad", "8 oz steak");
  assert.deepEqual(await lines(), [[[["16 oz steak", false]], 40, false, ["2026-12-07"]]]);
});

test("fresh food for a later day is bought again in that day's order", async () => {
  const { token } = await signUp();
  const week = async (start) => (await call("GET", `/weeks/${start}/orders`, { token })).body;
  const orders = async (start = "2026-12-07") => (await week(start)).orders.map((o) => [o.days, o.total, o.short]);
  const place = async (index, start = "2026-12-07") => {
    const order = (await week(start)).orders[index];
    await call("PUT", `/weeks/${start}/orders/placed`, { token, body: { keys: order.items.flatMap((i) => i.keys), placed: true } });
  };
  for (const [name, price] of [["steak", 40], ["chicken thighs", 15], ["salmon", 30]]) {
    await call("PUT", "/items/fact", { token, body: { name, price, kind: "food" } });
  }
  for (const [date, title, ingredients_text] of [
    ["2026-12-07", "Monday", "1 lb steak\n1 lb chicken thighs"],
    ["2026-12-10", "Thursday", "1 lb chicken thighs\n1 lb salmon"],
  ]) {
    const recipe = (await call("POST", "/recipes", { token, body: { title, ingredients_text } })).body.recipe;
    await call("POST", "/plan", { token, body: { date, slot: "dinner", recipe_id: recipe.id, title } });
  }
  assert.deepEqual(await orders(), [
    [["2026-12-07"], 55, false],
    [["2026-12-10"], 45, false],
  ]);

  // Thursday's chicken is a second purchase once Monday's order is placed, and Monday's
  // once Thursday's is placed first.
  await place(0);
  assert.deepEqual(await orders(), [[["2026-12-10"], 45, false]]);
  const keys = (await week("2026-12-07")).ordered.flatMap((i) => i.keys);
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys, placed: false } });
  await place(1);
  assert.deepEqual(await orders(), [[["2026-12-07"], 55, false]]);

  // The same for a meal typed without a recipe, planned for two days of the next week.
  for (const date of ["2026-12-14", "2026-12-18"]) await call("POST", "/plan", { token, body: { date, slot: "dinner", title: "Steak" } });
  assert.deepEqual(await orders("2026-12-14"), [
    [["2026-12-14"], 40, false],
    [["2026-12-18"], 40, false],
  ]);
  await place(0, "2026-12-14");
  assert.deepEqual(await orders("2026-12-14"), [[["2026-12-18"], 40, false]]);
});

test("a typed meal planned again after the same meal was ordered is listed in an order of its own", async () => {
  const { token } = await signUp();
  const week = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const orders = async () => (await week()).orders.map((o) => [o.days, o.items.map((i) => i.label), o.total, o.short]);
  await call("PUT", "/items/fact", { token, body: { name: "frozen pizza", price: 40, kind: "food" } });
  const plan = (date, body) => call("POST", "/plan", { token, body: { date, slot: "dinner", ...body } });

  // A typed meal is bought as it is named for its own day, even when it keeps.
  await plan("2026-12-07", { title: "Frozen pizza" });
  await plan("2026-12-11", { title: "Frozen pizza" });
  assert.deepEqual(await orders(), [
    [["2026-12-07"], ["Frozen pizza"], 40, false],
    [["2026-12-11"], ["Frozen pizza"], 40, false],
  ]);

  // Placing the first leaves the second to order, counted in full.
  const first = (await week()).orders[0];
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: first.items.flatMap((i) => i.keys), placed: true } });
  assert.deepEqual(await orders(), [[["2026-12-11"], ["Frozen pizza"], 40, false]]);

  // The same for a recipe's fresh ingredient of the same name and unit planned again on a later day.
  await call("PUT", "/items/fact", { token, body: { name: "salmon", price: 40, kind: "food" } });
  const recipe = (await call("POST", "/recipes", { token, body: { title: "Salmon", ingredients_text: "1 lb salmon" } })).body.recipe;
  for (const date of ["2026-12-08", "2026-12-09"]) await plan(date, { recipe_id: recipe.id, title: "Salmon" });
  assert.deepEqual((await orders()).map((o) => o[0]), [["2026-12-08"], ["2026-12-09"], ["2026-12-11"]]);
  const salmon = (await week()).orders[0];
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: salmon.items.flatMap((i) => i.keys), placed: true } });
  assert.deepEqual(await orders(), [
    [["2026-12-09"], ["1 lb salmon"], 40, false],
    [["2026-12-11"], ["Frozen pizza"], 40, false],
  ]);
});

// A week of one household, with a price of $40 for each name, and what its orders screen shows.
async function weekOfTypedMeals(...names) {
  // Past the window in which earlier sign-ups are counted.
  clock += 16 * 60_000;
  const { token } = await signUp();
  for (const name of names) await call("PUT", "/items/fact", { token, body: { name, price: 40, kind: "food" } });
  const week = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const orders = async () => (await week()).orders.map((o) => [o.days, o.items.map((i) => [i.label, i.covered]), o.total]);
  const typed = async (date, title) => (await call("POST", "/plan", { token, body: { date, slot: "dinner", title } })).body.entry;
  const cooked = async (date, ingredients_text) => {
    const recipe = (await call("POST", "/recipes", { token, body: { title: "Supper", ingredients_text } })).body.recipe;
    await call("POST", "/plan", { token, body: { date, slot: "lunch", recipe_id: recipe.id } });
  };
  const added = async (name) => (await call("POST", "/weeks/2026-12-07/grocery/extras", { token, body: { name } })).body.extra;
  const place = async (items, placed = true) =>
    call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: items.flatMap((i) => i.keys), placed } });
  const placeFirst = async () => place((await week()).orders[0].items);
  return { token, week, orders, typed, cooked, added, place, placeFirst };
}

test("a typed meal and a recipe's ingredient of the same name that keeps are two needs", async () => {
  const { week, orders, typed, cooked, placeFirst } = await weekOfTypedMeals("frozen pizza");
  await typed("2026-12-07", "Frozen pizza");
  await cooked("2026-12-11", "1 frozen pizza");
  await placeFirst();
  assert.deepEqual(await orders(), [[["2026-12-11"], [["1 frozen pizza", false]], 40]]);
  assert.deepEqual((await week()).ordered.map((i) => i.label), ["Frozen pizza"]);

  // The other way round: a recipe's ingredient in an order does not hold a typed meal.
  const other = await weekOfTypedMeals("frozen pizza");
  await other.cooked("2026-12-07", "1 frozen pizza");
  await other.placeFirst();
  await other.typed("2026-12-11", "Frozen pizza");
  assert.deepEqual(await other.orders(), [[["2026-12-11"], [["Frozen pizza", false]], 40]]);

  // The same where the typed name guesses fresh food and the recipe's keeps.
  const canned = await weekOfTypedMeals("peaches");
  await canned.typed("2026-12-07", "Peaches");
  await canned.cooked("2026-12-11", "1 can peaches");
  await canned.placeFirst();
  assert.deepEqual(await canned.orders(), [[["2026-12-11"], [["1 can peaches", false]], 40]]);

  // Needed on one day they are two lines of one order, and the name is priced once.
  const sameDay = await weekOfTypedMeals("frozen pizza");
  await sameDay.typed("2026-12-07", "Frozen pizza");
  await sameDay.cooked("2026-12-07", "1 frozen pizza");
  assert.deepEqual(await sameDay.orders(), [[["2026-12-07"], [["Frozen pizza", false], ["1 frozen pizza", false]], 40]]);
});

test("an added item in an order holds a typed meal of its name later in the week", async () => {
  // A name that keeps, and one that does not.
  for (const name of ["Frozen pizza", "Milk"]) {
    const { orders, typed, added, placeFirst } = await weekOfTypedMeals(name.toLowerCase());
    await added(name);
    await placeFirst();
    await typed("2026-12-11", name);
    assert.deepEqual(await orders(), [[[], [[name, true]], 0]], name);
  }

  // A staple is bought as an added item is, and holds a typed meal that keeps.
  const staple = await weekOfTypedMeals("frozen pizza");
  const extra = await staple.added("Frozen pizza");
  await call("POST", "/weeks/2026-12-07/staples", { token: staple.token, body: { extra_id: extra.id, every: 1 } });
  await staple.placeFirst();
  await staple.typed("2026-12-11", "Frozen pizza");
  assert.deepEqual(await staple.orders(), [[[], [["Frozen pizza", true]], 0]]);

  // It does not hold what a recipe needs of the same fresh food that day.
  const both = await weekOfTypedMeals("salmon");
  await both.added("Salmon");
  await both.placeFirst();
  await both.typed("2026-12-11", "Salmon");
  await both.cooked("2026-12-11", "1 salmon");
  assert.deepEqual(await both.orders(), [[["2026-12-11"], [["1 salmon", false]], 40]]);
});

test("a typed meal and a once-a-week ingredient of the same name each go with their own day", async () => {
  const { orders, typed, cooked, placeFirst } = await weekOfTypedMeals("pasta");
  await typed("2026-12-07", "Pasta");
  await cooked("2026-12-11", "1 lb pasta");
  assert.deepEqual(await orders(), [
    [["2026-12-07"], [["Pasta", false]], 40],
    [["2026-12-11"], [["1 lb pasta", false]], 40],
  ]);
  await placeFirst();
  assert.deepEqual(await orders(), [[["2026-12-11"], [["1 lb pasta", false]], 40]]);
});

test("a typed meal of fresh food keeps a mark it was given, and holds the same food for its day", async () => {
  const { token, week, orders, typed, cooked, placeFirst } = await weekOfTypedMeals("salmon");
  await typed("2026-12-07", "Salmon");
  await placeFirst();
  // A recipe planned later for that day joins the ordered line, or is held by it in another unit.
  await cooked("2026-12-07", "1 salmon");
  assert.deepEqual(await orders(), []);
  await cooked("2026-12-07", "1 lb salmon");
  assert.deepEqual(await orders(), [[[], [["1 lb salmon", true]], 0]]);

  // A mark stored under the name and day alone, as typed meals' were, is still the meal's.
  const other = await weekOfTypedMeals("salmon");
  await other.typed("2026-12-07", "Salmon");
  const [{ key }] = (await other.week()).orders[0].items;
  assert.equal(key, "meal:salmon|@2026-12-07");
  const { id } = db.prepare("SELECT max(household_id) AS id FROM users").get();
  db.prepare("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (?, '2026-12-07', 'salmon|@2026-12-07')").run(id);
  assert.deepEqual(await other.orders(), []);
  const { ordered } = await other.week();
  assert.deepEqual(ordered.map((i) => i.keys), [["salmon|@2026-12-07"]]);
  await other.place(ordered, false);
  assert.deepEqual(await other.orders(), [[["2026-12-07"], [["Salmon", false]], 40]]);
});

test("a typed meal's mark as ordered stays listed by its name after the meal is deleted, and can be taken off", async () => {
  const { token, week, typed, place, placeFirst } = await weekOfTypedMeals("frozen pizza");
  const meal = await typed("2026-12-07", "Frozen pizza");
  await placeFirst();
  await call("DELETE", `/plan/${meal.id}`, { token });
  const { ordered } = await week();
  assert.deepEqual(ordered.map((i) => [i.label, i.price]), [["frozen pizza", 40]]);
  await place(ordered, false);
  assert.deepEqual((await week()).ordered, []);
});

// An app over `database`, and every step of taking it through its old marks.
const appOver = (database) => createApp({ db: database, mailer: { send: async () => {} }, publicUrl: "http://plates.test" });
function removeAllOldMealMarks(app) {
  let weeks = 0;
  while (app.removeOldMealMarks()) weeks += 1;
  return weeks;
}
const storedMarks = (database) =>
  database
    .prepare("SELECT household_id AS h, week_start AS week, key, meal_marks_by_day AS looked FROM grocery_ordered ORDER BY h, week_start, key")
    .all()
    .map((row) => [row.h, row.week, row.key, row.looked]);

test("typed meals' whole-week marks stored before they were ordered by the day are removed, once, and no other mark", () => {
  const dir = mkdtempSync(join(tmpdir(), "plates-marks-"));
  const path = join(dir, "db.sqlite");
  let file;
  try {
    // A database from before the change: the same tables without the column that records it.
    file = openDb(path);
    file.exec("ALTER TABLE grocery_ordered DROP COLUMN meal_marks_by_day");
    // Household 3's weeks start on Thursday, changed since its marks were made on Monday's date.
    file.exec("INSERT INTO households (id, week_starts_on) VALUES (1, 1), (2, 1), (3, 4)");
    const meal = file.prepare("INSERT INTO plan_entries (household_id, date, slot, title, recipe_id, have) VALUES (?, ?, 'dinner', ?, ?, ?)");
    const typed = (household, date, title, have = 0) => meal.run(household, date, title, null, have);
    const cooked = (household, date, name, unit = "", have = 0, title = "Supper") => {
      const { id } = file.prepare("INSERT INTO recipes (household_id, title) VALUES (?, 'Supper') RETURNING id").get(household);
      file.prepare("INSERT INTO recipe_ingredients (recipe_id, position, quantity, unit, name, section) VALUES (?, 0, 1, ?, ?, 'pantry')").run(id, unit, name);
      meal.run(household, date, title, id, have);
    };
    const mark = file.prepare("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (?, ?, ?)");

    typed(1, "2026-12-07", "Frozen Pizzas");
    typed(1, "2026-12-13", "Leftovers", 1);
    typed(1, "2026-12-08", "Rice");
    cooked(1, "2026-12-09", "rice", "cup");
    typed(1, "2026-12-08", "Tacos");
    cooked(1, "2026-12-10", "taco");
    typed(1, "2026-12-08", "Chips");
    cooked(1, "2026-12-10", "chips", "", 1);
    cooked(1, "2026-12-10", "soup");
    typed(1, "2026-12-09", "Milk");
    typed(1, "2026-12-14", "Curry");
    typed(2, "2026-12-07", "Salad");
    typed(3, "2026-12-08", "Stew");
    typed(3, "2026-12-15", "Chili");
    typed(3, "2026-12-15", "Ramen");
    cooked(3, "2026-12-16", "ramen");
    // Household 1's later weeks, and a name household 2 cooks with.
    typed(1, "2026-12-07", "Pizza");
    cooked(1, "2026-12-15", "pizza");
    typed(1, "2026-12-22", "Chili");
    typed(1, "2026-12-08", "Stew");
    cooked(2, "2026-12-08", "stew");
    // A recipe meal's title is not a typed meal's name.
    cooked(1, "2026-12-08", "beans", "", 0, "Goulash");

    const goes = [
      [1, "chili|", "2026-12-21"],
      [1, "frozen pizza|"],
      [1, "leftover|"],
      [1, "pizza|"],
      [1, "rice|"],
      [1, "stew|"],
      [2, "salad|"],
      [3, "chili|"],
      [3, "stew|"],
    ];
    const stays = [
      [1, "chip|"], // shared with a recipe marked as had
      [1, "curry|"], // the typed meal of the name is in another week
      [1, "extra:7"],
      [1, "goulash|"], // a recipe meal's title
      [1, "meal:frozen pizza|@2026-12-07"],
      [1, "milk|@2026-12-09"],
      [1, "pizza|", "2026-12-14"], // a recipe's, in the week after the typed meal's
      [1, "rice|cup"],
      [1, "salad|"], // another household plans it, this one does not
      [1, "soup|"], // a recipe's
      [1, "taco|"], // shared with a recipe
      [2, "frozen pizza|"],
      [2, "stew|"],
      [3, "ramen|"],
    ];
    // A mark is in the week of 2026-12-07 unless it says another.
    const inWeek = ([household, key, week = "2026-12-07"]) => [household, week, key];
    for (const row of [...goes, ...stays]) mark.run(...inWeek(row));
    file.exec("INSERT INTO staples (id, household_id, name, section) VALUES (1, 1, 'Frozen pizza', 'frozen')");
    file.exec("INSERT INTO staple_weeks (staple_id, week_start, every, ordered) VALUES (1, '2026-12-07', 1, 1)");
    file.close();

    const marks = () =>
      file.prepare("SELECT household_id AS h, week_start AS week, key FROM grocery_ordered ORDER BY h, key, week_start").all().map((row) => [row.h, row.week, row.key]);
    // Opening the database adds the column and removes nothing.
    file = openDb(path);
    assert.equal(marks().length, goes.length + stays.length);
    assert.deepEqual([...new Set(storedMarks(file).map(([, , , looked]) => looked))], [0]);

    removeAllOldMealMarks(appOver(file));
    assert.deepEqual(marks(), stays.map(inWeek));
    assert.deepEqual([...new Set(storedMarks(file).map(([, , , looked]) => looked))], [1]);
    assert.equal(file.prepare("SELECT ordered FROM staple_weeks").get().ordered, 1);

    // A mark stored since is never removed, though its name is a typed meal's.
    file.prepare("INSERT INTO grocery_ordered (household_id, week_start, key, meal_marks_by_day) VALUES (1, '2026-12-07', 'frozen pizza|', 1)").run();
    const after = marks();
    file.close();
    file = openDb(path);
    assert.equal(removeAllOldMealMarks(appOver(file)), 0);
    assert.deepEqual(marks(), after);
  } finally {
    file?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A database holding marks stored before the change, as [household, week, key], each household with a typed "Pizza" in each of those weeks.
function oldPizzaMarks(...marks) {
  const database = openDb(":memory:");
  for (const [household, week] of marks) {
    database.prepare("INSERT OR IGNORE INTO households (id) VALUES (?)").run(household);
    database.prepare("INSERT INTO plan_entries (household_id, date, slot, title) VALUES (?, ?, 'dinner', 'Pizza')").run(household, week);
  }
  const mark = database.prepare("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (?, ?, ?)");
  for (const row of marks) mark.run(...row);
  return database;
}

test("each call takes one household's marks of one week, until none is left", () => {
  const database = oldPizzaMarks(
    [1, "2026-12-07", "pizza|"],
    [1, "2026-12-07", "soup|"],
    [1, "2026-12-14", "pizza|"],
    [2, "2026-12-07", "pizza|"],
    [2, "2026-12-14", "extra:1"],
  );
  const app = appOver(database);

  assert.equal(app.removeOldMealMarks(), true);
  assert.deepEqual(storedMarks(database), [
    [1, "2026-12-07", "soup|", 1],
    [1, "2026-12-14", "pizza|", 0],
    [2, "2026-12-07", "pizza|", 0],
    [2, "2026-12-14", "extra:1", 0],
  ]);

  assert.equal(app.removeOldMealMarks(), true);
  assert.deepEqual(storedMarks(database), [
    [1, "2026-12-07", "soup|", 1],
    [2, "2026-12-07", "pizza|", 0],
    [2, "2026-12-14", "extra:1", 0],
  ]);

  assert.equal(app.removeOldMealMarks(), true);
  assert.equal(app.removeOldMealMarks(), true);
  assert.equal(app.removeOldMealMarks(), false);
  assert.deepEqual(storedMarks(database), [
    [1, "2026-12-07", "soup|", 1],
    [2, "2026-12-14", "extra:1", 1],
  ]);
  database.close();
});

test("a mark stored since the change stays beside old marks of its week and name", () => {
  const database = oldPizzaMarks([1, "2026-12-07", "soup|"], [2, "2026-12-07", "pizza|"], [2, "2026-12-14", "soup|"], [2, "2026-12-28", "pizza|"]);
  // Household 1 and household 2's other week each plan a typed "Pizza" and hold a mark stored since.
  const since = database.prepare("INSERT INTO grocery_ordered (household_id, week_start, key, meal_marks_by_day) VALUES (?, ?, 'pizza|', 1)");
  since.run(1, "2026-12-07");
  database.prepare("INSERT INTO plan_entries (household_id, date, slot, title) VALUES (2, '2026-12-21', 'dinner', 'Pizza')").run();
  since.run(2, "2026-12-21");
  database.prepare("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (2, '2026-12-21', 'soup|')").run();
  removeAllOldMealMarks(appOver(database));
  assert.deepEqual(storedMarks(database), [
    [1, "2026-12-07", "pizza|", 1],
    [1, "2026-12-07", "soup|", 1],
    [2, "2026-12-14", "soup|", 1],
    [2, "2026-12-21", "pizza|", 1],
    [2, "2026-12-21", "soup|", 1],
  ]);
  database.close();
});

test("a mark made by marking items as ordered is never taken for an old one", async () => {
  const { week, typed, cooked, placeFirst } = await weekOfTypedMeals("frozen pizza");
  const { id } = db.prepare("SELECT max(household_id) AS id FROM users").get();
  const mine = () => storedMarks(db).filter(([household]) => household === id);
  await cooked("2026-12-07", "1 frozen pizza");
  await placeFirst();
  assert.deepEqual(mine(), [[id, "2026-12-07", "frozen pizza|", 1]]);

  // The recipe's meal gives way to a typed one, and an old mark has the week looked at.
  db.prepare("DELETE FROM plan_entries WHERE household_id = ?").run(id);
  await typed("2026-12-07", "Frozen pizza");
  db.prepare("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (?, '2026-12-07', 'soup|')").run(id);
  removeAllOldMealMarks(appOver(db));
  assert.deepEqual(mine(), [
    [id, "2026-12-07", "frozen pizza|", 1],
    [id, "2026-12-07", "soup|", 1],
  ]);
  assert.deepEqual((await week()).ordered.map((i) => i.keys), [["frozen pizza|"], ["soup|"]]);
});

test("the mark of an added item kept from a removed staple is stored as looked at", async () => {
  const { token, added, placeFirst } = await weekOfTypedMeals("frozen pizza");
  const { id } = db.prepare("SELECT max(household_id) AS id FROM users").get();
  const extra = await added("Frozen pizza");
  const { staple } = (await call("POST", "/weeks/2026-12-07/staples", { token, body: { extra_id: extra.id, every: 1 } })).body;
  await placeFirst();
  assert.equal((await call("DELETE", `/weeks/2026-12-07/staples/${staple.id}`, { token })).status, 200);
  const mine = storedMarks(db).filter(([household]) => household === id);
  assert.equal(mine.length, 1);
  assert.match(mine[0][2], /^extra:/);
  assert.equal(mine[0][3], 1);
});

test("a week's old marks are removed and counted as looked at together, or not at all", () => {
  for (const failing of ["BEFORE UPDATE", "BEFORE DELETE"]) {
    const database = oldPizzaMarks([1, "2026-12-07", "pizza|"], [1, "2026-12-07", "pizzas|x"], [1, "2026-12-07", "soup|"]);
    const before = storedMarks(database);
    database.exec(`CREATE TRIGGER stop ${failing} ON grocery_ordered BEGIN SELECT RAISE(ABORT, 'stopped'); END`);
    assert.throws(() => appOver(database).removeOldMealMarks(), /stopped/, failing);
    assert.deepEqual(storedMarks(database), before, failing);
    database.close();
  }
});

test("a week that fails does not stop the weeks after it", () => {
  const database = oldPizzaMarks([1, "2026-12-07", "pizza|"], [2, "2026-12-07", "pizza|"], [3, "2026-12-07", "pizza|"]);
  database.exec("CREATE TRIGGER stop BEFORE UPDATE ON grocery_ordered WHEN OLD.household_id = 1 BEGIN SELECT RAISE(ABORT, 'stopped'); END");
  database.prepare("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (1, '2026-12-07', 'soup|')").run();
  const app = appOver(database);
  assert.throws(() => app.removeOldMealMarks(), /stopped/);
  assert.equal(app.removeOldMealMarks(), true);
  assert.equal(app.removeOldMealMarks(), true);
  assert.equal(app.removeOldMealMarks(), false);
  assert.deepEqual(storedMarks(database), [
    [1, "2026-12-07", "pizza|", 0],
    [1, "2026-12-07", "soup|", 0],
  ]);
  // The next start looks at it again.
  database.exec("DROP TRIGGER stop");
  assert.equal(removeAllOldMealMarks(appOver(database)), 1);
  assert.deepEqual(storedMarks(database), [[1, "2026-12-07", "soup|", 1]]);
  database.close();
});

test("the old marks are taken a week at a time on a timer, which stops when none is left", () => {
  const database = oldPizzaMarks([1, "2026-12-07", "pizza|"], [1, "2026-12-14", "pizza|"]);
  const app = appOver(database);
  const timers = [];
  const cleared = [];
  const stop = app.startRemovingOldMealMarks(
    undefined,
    (fn, every) => {
      const timer = { fn, every, unref() { this.unreffed = true; } };
      timers.push(timer);
      return timer;
    },
    (timer) => cleared.push(timer),
  );
  assert.deepEqual([timers.length, timers[0].every, timers[0].unreffed], [1, 250, true]);
  // Nothing runs until the timer does.
  assert.equal(storedMarks(database).length, 2);
  timers[0].fn();
  assert.equal(storedMarks(database).length, 1);
  timers[0].fn();
  assert.equal(storedMarks(database).length, 0);
  assert.deepEqual(cleared, []);
  timers[0].fn();
  assert.deepEqual(cleared, [timers[0]]);
  stop();
  database.close();
});

test("the stop function clears the timer that takes the old marks", () => {
  const app = appOver(openDb(":memory:"));
  const timer = { unref() {} };
  const cleared = [];
  const stop = app.startRemovingOldMealMarks(undefined, () => timer, (t) => cleared.push(t));
  assert.deepEqual(cleared, []);
  stop();
  assert.deepEqual(cleared, [timer]);
  // With the real timer, stopping it leaves nothing to wait for.
  app.startRemovingOldMealMarks()();
});

test("a week that fails on the timer is logged and does not escape the timer's callback", () => {
  const database = openDb(":memory:");
  const app = appOver(database);
  const timers = [];
  app.startRemovingOldMealMarks(undefined, (fn) => {
    timers.push(fn);
    return {};
  }, () => {});
  database.exec("DROP TABLE grocery_ordered");
  const error = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  try {
    assert.doesNotThrow(() => timers[0]());
  } finally {
    console.error = error;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0], /removing old meal marks failed/);
});

test("staples are priced like any item and bought in the week's first order, each week", async () => {
  clock += 16 * 60_000;
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const week = async (start = "2026-12-07") => (await call("GET", `/weeks/${start}/orders`, { token })).body;
  const orders = async (start) => (await week(start)).orders.map((o) => [o.days, o.items.map((i) => i.label).sort(), o.total]);
  const place = async (label, placed) => {
    const lines = [...(await week()).orders.flatMap((o) => o.items), ...(await week()).ordered];
    await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: lines.find((i) => i.label === label).keys, placed } });
  };
  for (const [name, price] of [["steak", 40], ["salmon", 40], ["rice", 5]]) await call("PUT", "/items/fact", { token, body: { name, price, kind: "food" } });
  const recipe = (await call("POST", "/recipes", { token, body: { title: "Steak and rice", ingredients_text: "1 lb steak\n1 cup rice" } })).body.recipe;
  await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", recipe_id: recipe.id } });
  await call("POST", "/plan", { token, body: { date: "2026-12-11", slot: "dinner", title: "Salmon" } });
  const water = await makeStaple(token, "Case of water", 1);
  await makeStaple(token, "Rice", 2);

  // Unpriced, the water counts as nothing; the rice is counted once in the order that holds both rice lines.
  assert.equal((await week()).unknown, 1);
  assert.deepEqual(await orders(), [
    [["2026-12-07"], ["1 cup rice", "1 lb steak", "Case of water", "Rice"], 45],
    [["2026-12-11"], ["Salmon"], 40],
  ]);
  assert.equal((await call("POST", "/weeks/2026-12-07/orders/estimate", { token })).body.estimated, 1);
  assert.deepEqual(priceCalls.at(-1), ["Case of water"]);
  const first = (await week()).orders[0].items.find((i) => i.label === "Case of water");
  assert.deepEqual([first.price, first.price_set, first.kind, first.day], [4, false, "household", null]);
  // The person's own price is kept, as for any item.
  await call("PUT", "/items/fact", { token, body: { name: "Case of water", price: 5 } });
  assert.deepEqual((await orders())[0][2], 50);

  // An order already placed that holds the rice does not make the staple count as nothing: it is a purchase of its own.
  await place("1 cup rice", true);
  assert.deepEqual((await orders())[0], [["2026-12-07"], ["1 lb steak", "Case of water", "Rice"], 50]);
  // Once the staple is ordered, it holds the rice for the recipe's line.
  await place("1 cup rice", false);
  await place("Rice", true);
  assert.deepEqual((await orders())[0], [["2026-12-07"], ["1 cup rice", "1 lb steak", "Case of water"], 45]);
  assert.deepEqual((await week()).ordered.map((i) => i.label), ["Rice"]);

  // A staple ticked off or skipped this week is not ordered.
  await call("PUT", `/weeks/2026-12-07/staples/${water.id}`, { token, body: { skipped: true } });
  assert.deepEqual((await orders())[0], [["2026-12-07"], ["1 cup rice", "1 lb steak"], 40]);
  await call("PUT", `/weeks/2026-12-07/staples/${water.id}`, { token, body: { skipped: false, checked: true } });
  assert.deepEqual((await orders())[0], [["2026-12-07"], ["1 cup rice", "1 lb steak"], 40]);

  // Each week is ordered on its own: next week the water is to order again, and the rice comes every other week.
  assert.deepEqual(await orders("2026-12-14"), [[[], ["Case of water"], 5]]);
  assert.deepEqual((await week("2026-12-14")).ordered, []);
  assert.deepEqual(await orders("2026-12-21"), [[[], ["Case of water", "Rice"], 10]]);
});

test("a price and kind the person set stay with an item when it becomes a staple, and when the staple is removed", async () => {
  clock += 16 * 60_000;
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const week = async () => (await call("GET", "/weeks/2026-12-07/orders", { token })).body;
  const chicken = (w) => [...w.orders.flatMap((o) => o.items), ...w.ordered].find((i) => i.label === "2 lb chicken");

  await call("PUT", "/items/fact", { token, body: { name: "2 lb chicken", price: 9, kind: "food" } });
  const staple = await makeStaple(token, "2 lb chicken", 1);
  const made = await week();
  assert.deepEqual([chicken(made).price, chicken(made).price_set, chicken(made).kind, made.unknown], [9, true, "food", 0]);
  // Nothing is left to estimate, so nothing is asked.
  const asked = priceCalls.length;
  assert.equal((await call("POST", "/weeks/2026-12-07/orders/estimate", { token })).body.estimated, 0);
  assert.equal(priceCalls.length, asked);

  // Ordered, then removed: the week keeps it as an added item, at the person's price.
  await call("PUT", "/weeks/2026-12-07/orders/placed", { token, body: { keys: [`staple:${staple.id}`], placed: true } });
  assert.equal((await call("DELETE", `/weeks/2026-12-07/staples/${staple.id}`, { token })).status, 200);
  const removed = await week();
  assert.deepEqual(removed.ordered.map((i) => [i.label, i.price, i.price_set, i.kind]), [["2 lb chicken", 9, true, "food"]]);
  assert.equal(removed.unknown, 0);
});

test("two people share a household: invite, accept, the same data, remove and leave", async () => {
  const [ann, ben, cat] = [await signUp(), await signUp(), await signUp()];
  const household = (person) => call("GET", "/household", { token: person.token });
  const invite = (from, to) => call("POST", "/household/invitations", { token: from.token, body: { email: to.email } });
  const tokenFor = (person) => linkToken(sent.findLast((mail) => mail.to === person.email && mail.subject.includes("invitation")));

  assert.equal((await invite(ann, ben)).status, 403, "an unconfirmed address cannot invite");
  await verify(ann);
  assert.equal((await invite(ann, ann)).status, 400);
  assert.equal((await invite(ann, ben)).status, 201);
  assert.match(lastMailTo(ben.email).text, new RegExp(ann.email));
  assert.deepEqual((await household(ann)).body.invitations.map((i) => i.email), [ben.email]);

  // Ben has a recipe of his own, which stays behind.
  await call("POST", "/recipes", { token: ben.token, body: { title: "Ben's old chili" } });
  const mine = (await call("POST", "/recipes", { token: ann.token, body: { title: "Ann's roast" } })).body.recipe;
  const token = tokenFor(ben);

  // The invitation is for the address it was sent to.
  const wrong = await call("POST", "/invitations/show", { token: cat.token, body: { token } });
  assert.equal(wrong.body.for_me, false);
  assert.equal((await call("POST", "/invitations/accept", { token: cat.token, body: { token } })).status, 403);
  assert.equal((await call("GET", "/recipes", { token: cat.token })).body.recipes.length, 0);

  const shown = (await call("POST", "/invitations/show", { token: ben.token, body: { token } })).body;
  assert.deepEqual(shown, { from: ann.email, email: ben.email, for_me: true, already: false, leaving: { recipes: 1, meals: 0, others: 0 } });
  const accept = (person, link) => call("POST", "/invitations/accept", { token: person.token, body: { token: link } });
  const joined = await accept(ben, token);
  assert.equal(joined.status, 200);
  assert.deepEqual([joined.body.user.shared, joined.body.user.email_verified], [true, true]);
  assert.equal((await accept(ben, token)).status, 400, "a link works once");
  assert.equal(db.prepare("SELECT count(*) AS n FROM recipes WHERE title = ?").get("Ben's old chili").n, 0);

  // Both read and change the same recipes, plan and list.
  assert.deepEqual((await call("GET", "/recipes", { token: ben.token })).body.recipes.map((r) => r.title), ["Ann's roast"]);
  await call("POST", "/plan", { token: ben.token, body: { date: "2026-12-07", slot: "dinner", recipe_id: mine.id } });
  assert.equal((await call("GET", "/weeks/2026-12-07", { token: ann.token })).body.entries.length, 1);
  const people = (await household(ben)).body;
  assert.deepEqual(people.members.map((m) => [m.email, m.first, m.me]), [[ann.email, true, false], [ben.email, false, true]]);
  assert.deepEqual([people.can_remove, people.invitations.length], [false, 0]);

  // Only the one who started it removes someone; anyone may leave.
  const annId = people.members[0].id;
  const benId = people.members[1].id;
  assert.equal((await call("DELETE", `/household/members/${annId}`, { token: ben.token })).status, 403);
  assert.equal((await call("DELETE", `/household/members/${annId}`, { token: ann.token })).status, 404, "not oneself");
  assert.equal((await call("DELETE", `/household/members/${benId}`, { token: ann.token })).status, 200);
  assert.equal((await call("GET", "/recipes", { token: ben.token })).body.recipes.length, 0);
  assert.equal((await call("GET", "/me", { token: ben.token })).body.user.shared, false);
  assert.equal((await call("POST", "/household/leave", { token: ben.token })).status, 400, "nobody to leave");

  // Ben comes back and then leaves; Ann's data stays with Ann.
  await invite(ann, ben);
  await accept(ben, tokenFor(ben));
  // A suggestion he asks for is counted in the household he was in, and stays there.
  await call("POST", "/weeks/2026-12-07/suggest", { token: ben.token, body: { on_hand: "rice" } });
  assert.equal((await call("POST", "/household/leave", { token: ben.token })).status, 200);
  const calls = (person) => db.prepare("SELECT count(*) AS n FROM ai_calls JOIN users ON users.household_id = ai_calls.household_id WHERE users.email = ?").get(person.email).n;
  assert.deepEqual([calls(ann), calls(ben)], [1, 0]);
  assert.equal((await call("GET", "/recipes", { token: ann.token })).body.recipes.length, 1);

  // A withdrawn invitation no longer works.
  await invite(ann, cat);
  const pending = (await household(ann)).body.invitations;
  await call("DELETE", `/household/invitations/${pending[0].id}`, { token: ann.token });
  assert.equal((await call("POST", "/invitations/show", { token: cat.token, body: { token: tokenFor(cat) } })).status, 400);

  // Deleting an account that shares leaves the household to the others.
  await invite(ann, cat);
  await accept(cat, tokenFor(cat));
  assert.equal((await call("DELETE", "/account", { token: ann.token, body: { password: PASSWORD } })).status, 200);
  assert.deepEqual((await call("GET", "/recipes", { token: cat.token })).body.recipes.map((r) => r.title), ["Ann's roast"]);
  assert.deepEqual((await household(cat)).body.members.map((m) => [m.email, m.first]), [[cat.email, true]]);
  assert.equal((await call("DELETE", "/account", { token: cat.token, body: { password: PASSWORD } })).status, 200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM recipes WHERE title = ?").get("Ann's roast").n, 0);
});

test("invitations have limits, expire, and belong to one household", async () => {
  clock += 16 * 60_000;
  const [ann, eve] = [await signUp(), await signUp()];
  await verify(ann);
  await verify(eve);
  const invite = (from, email) => call("POST", "/household/invitations", { token: from.token, body: { email } });

  assert.equal((await invite(ann, "first@example.com")).status, 201);
  const theirs = (await call("GET", "/household", { token: ann.token })).body;
  // Another household neither sees nor withdraws it, and cannot remove a member.
  assert.deepEqual((await call("GET", "/household", { token: eve.token })).body.invitations, []);
  await call("DELETE", `/household/invitations/${theirs.invitations[0].id}`, { token: eve.token });
  assert.equal((await call("DELETE", `/household/members/${theirs.members[0].id}`, { token: eve.token })).status, 404);
  assert.equal((await call("GET", "/household", { token: ann.token })).body.invitations.length, 1);

  // A day's invitations are limited, withdrawn ones included.
  for (let n = 1; n < LIMITS.invitationsPerDay; n++) {
    assert.equal((await invite(ann, `guest${n}@example.com`)).status, 201);
    const open = (await call("GET", "/household", { token: ann.token })).body.invitations;
    await call("DELETE", `/household/invitations/${open.at(-1).id}`, { token: ann.token });
  }
  assert.equal((await invite(ann, "onemore@example.com")).status, 429);

  // An invitation not answered in time stops working, and the day's count starts again.
  const token = linkToken(lastMailTo("first@example.com"));
  clock += 8 * 86_400_000;
  assert.equal((await call("POST", "/invitations/show", { token: eve.token, body: { token } })).status, 400);
  assert.equal((await invite(ann, "later@example.com")).status, 201);
  assert.equal(db.prepare("SELECT count(*) AS n FROM invitations WHERE email = 'first@example.com'").get().n, 0, "old rows are cleared");

  // A household has a most number of people, counting open invitations.
  const fill = db.prepare("INSERT INTO invitations (token_hash, household_id, invited_by, email, created_at, expires_at) SELECT ?, household_id, id, ?, 0, ? FROM users WHERE email = ?");
  for (let n = 0; n < LIMITS.members - 2; n++) fill.run(`hash ${n}`, `fill${n}@example.com`, clock + 1000, ann.email);
  assert.equal((await invite(ann, "toomany@example.com")).status, 400);
  clock -= 8 * 86_400_000;
});

test("what is counted by the day follows a person from household to household", async () => {
  clock += 16 * 60_000;
  let [ann, ben, cat] = [await signUp(), await signUp(), await signUp()];
  for (const person of [ann, ben, cat]) await verify(person);
  const invite = (from, to) => call("POST", "/household/invitations", { token: from.token, body: { email: to.email ?? to } });
  const accept = (person) =>
    call("POST", "/invitations/accept", { token: person.token, body: { token: linkToken(sent.findLast((mail) => mail.to === person.email && mail.subject.includes("invitation"))) } });
  const suggest = (person) => call("POST", "/weeks/2026-12-07/suggest", { token: person.token, body: { on_hand: "rice" } });
  const household = (person) => call("GET", "/household", { token: person.token });

  // Ben uses the day's suggestions, then joins Ann and leaves again, twice: none are left
  // for him, and the calls are neither lost nor counted twice.
  for (let n = 0; n < LIMITS.aiCallsPerDay; n++) assert.equal((await suggest(ben)).status, 200);
  const benId = db.prepare("SELECT id FROM users WHERE email = ?").get(ben.email).id;
  const benCalls = () => db.prepare("SELECT count(*) AS n, min(input_tokens) AS least FROM ai_calls WHERE user_id = ?").get(benId);
  const allCalls = () => db.prepare("SELECT count(*) AS n FROM ai_calls").get().n;
  const before = allCalls();
  for (let round = 0; round < 2; round++) {
    assert.equal((await invite(ann, ben)).status, 201);
    assert.equal((await accept(ben)).status, 200);
    assert.equal((await suggest(ben)).status, 429);
    assert.equal((await suggest(ann)).status, 429, "the household's allowance is shared");
    assert.equal((await call("POST", "/household/leave", { token: ben.token })).status, 200);
    assert.equal((await suggest(ben)).status, 429);
  }
  assert.equal(allCalls(), before);
  const kept = benCalls();
  assert.equal(kept.n, LIMITS.aiCallsPerDay);
  assert.ok(kept.least > 0, "the record of what the calls used is kept");
  // A price estimate is counted the same way.
  await call("POST", "/plan", { token: ben.token, body: { date: "2026-12-07", slot: "dinner", title: "Trout" } });
  for (let n = 0; n < LIMITS.priceCallsPerDay; n++) {
    await call("POST", "/weeks/2026-12-07/orders/estimate", { token: ben.token });
    await call("PUT", "/items/fact", { token: ben.token, body: { name: `Thing ${n}`, kind: "food" } });
    await call("POST", "/weeks/2026-12-07/grocery/extras", { token: ben.token, body: { name: `Thing ${n}` } });
  }
  assert.equal((await call("POST", "/weeks/2026-12-07/orders/estimate", { token: ben.token })).status, 429);
  await invite(ann, ben);
  await accept(ben);
  await call("POST", "/household/leave", { token: ben.token });
  await call("POST", "/plan", { token: ben.token, body: { date: "2026-12-07", slot: "dinner", title: "Perch" } });
  assert.equal((await call("POST", "/weeks/2026-12-07/orders/estimate", { token: ben.token })).status, 429);

  // Ann deletes her account. Ben passed through her household, and his calls are still his.
  assert.equal((await call("DELETE", "/account", { token: ann.token, body: { password: PASSWORD } })).status, 200);
  assert.equal((await suggest(ben)).status, 429);
  assert.equal(benCalls().n, LIMITS.aiCallsPerDay + LIMITS.priceCallsPerDay);
  ann = await signUp();
  await verify(ann);
  // The new account starts its own day, whatever id it was given.
  assert.equal((await suggest(ann)).status, 200);

  // Cat sends the day's invitations, then joins Ben and leaves: none are left to send.
  for (let n = 0; n < LIMITS.invitationsPerDay; n++) assert.equal((await invite(cat, `friend${n}@example.com`)).status, 201);
  // One of them withdrawn still counts.
  await call("DELETE", `/household/invitations/${(await household(cat)).body.invitations[0].id}`, { token: cat.token });
  assert.equal((await invite(ben, cat)).status, 201);
  assert.equal((await accept(cat)).status, 200);
  assert.equal((await invite(cat, "another@example.com")).status, 429);
  // Joining closed what Cat had sent, and Ben's household is not filled by it.
  assert.deepEqual((await household(ben)).body.invitations, []);
  assert.equal((await call("POST", "/household/leave", { token: cat.token })).status, 200);
  assert.equal((await invite(cat, "another@example.com")).status, 429);

  // An invitation from someone who then leaves no longer works.
  await invite(ben, ann);
  assert.equal((await accept(ann)).status, 200);
  assert.equal((await invite(ann, cat)).status, 201);
  await call("POST", "/household/leave", { token: ann.token });
  assert.equal((await accept(cat)).status, 400);

  // An invitation that is refused uses up none of the emails its address may be sent.
  const dan = await signUp();
  for (let n = 0; n < 8; n++) assert.equal((await invite(cat, dan)).status, 429);
  assert.equal((await call("POST", "/auth/resend-verification", { token: dan.token })).status, 200);
  // Asking the same address again replaces the earlier invitation.
  await invite(ben, "twice@example.com");
  await invite(ben, "twice@example.com");
  assert.deepEqual((await household(ben)).body.invitations.map((i) => i.email), ["twice@example.com"]);
});

test("the one who may remove is whoever has been in the household longest, and a full household takes nobody", async () => {
  clock += 16 * 60_000;
  const [ann, ben, cat] = [await signUp(), await signUp(), await signUp()];
  await verify(ann);
  const invite = (from, to) => call("POST", "/household/invitations", { token: from.token, body: { email: to.email } });
  const accept = (person) =>
    call("POST", "/invitations/accept", { token: person.token, body: { token: linkToken(sent.findLast((mail) => mail.to === person.email && mail.subject.includes("invitation"))) } });
  // Cat signed up after Ben but joins first, so Cat is the longer-standing of the two.
  await invite(ann, ben);
  await invite(ann, cat);
  clock += 1000;
  await accept(cat);
  clock += 1000;
  await accept(ben);
  await call("POST", "/household/leave", { token: ann.token });
  const people = (await call("GET", "/household", { token: ben.token })).body;
  assert.deepEqual(people.members.map((m) => [m.email, m.first]), [[cat.email, true], [ben.email, false]]);
  assert.equal(people.can_remove, false);

  // An invitation still open when the household fills up is refused.
  const dan = await signUp();
  await invite(cat, dan);
  const fill = db.prepare("INSERT INTO users (household_id, email, password_hash) SELECT household_id, ?, 'x' FROM users WHERE email = ?");
  for (let n = 0; n < LIMITS.members - 2; n++) fill.run(`lodger${n}@example.com`, cat.email);
  assert.equal((await accept(dan)).status, 400);
});

test("a household changed while a request waits is handled", async () => {
  clock += 16 * 60_000;
  const [ann, ben] = [await signUp(), await signUp()];
  await verify(ann);
  await verify(ben);
  const invite = () => call("POST", "/household/invitations", { token: ann.token, body: { email: ben.email } });
  const accept = () =>
    call("POST", "/invitations/accept", { token: ben.token, body: { token: linkToken(sent.findLast((mail) => mail.to === ben.email && mail.subject.includes("invitation"))) } });
  const empty = () => db.prepare("SELECT count(*) AS n FROM households WHERE NOT EXISTS (SELECT 1 FROM users WHERE household_id = households.id)").get().n;

  // Ben joins Ann while his price estimate is on its way: the answer belongs to a household that is gone.
  await call("POST", "/plan", { token: ben.token, body: { date: "2026-12-07", slot: "dinner", title: "Halibut" } });
  await invite();
  whilePricing = async () => {
    whilePricing = null;
    assert.equal((await accept()).status, 200);
  };
  const estimate = await call("POST", "/weeks/2026-12-07/orders/estimate", { token: ben.token });
  assert.deepEqual([estimate.status, estimate.body.estimated], [200, 0]);

  // Ann leaves while her own account deletion is checking her password: the household she
  // went to is the one that goes with her, and Ben keeps the one they shared.
  assert.equal((await call("POST", "/weeks/2026-12-07/suggest", { token: ann.token, body: { on_hand: "rice" } })).status, 200);
  const [deleted, left] = await Promise.all([
    call("DELETE", "/account", { token: ann.token, body: { password: PASSWORD } }),
    call("POST", "/household/leave", { token: ann.token }),
  ]);
  assert.deepEqual([deleted.status, left.status], [200, 200]);
  assert.equal((await call("GET", "/weeks/2026-12-07", { token: ben.token })).body.entries.length, 0);
  // Her call still counts for the household, and belongs to no account.
  assert.equal(db.prepare("SELECT count(*) AS n FROM ai_calls WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users)").get().n, 0);
  assert.equal(empty(), 0);
});

test("deleting an account in a shared household keeps the day's count and forgets addresses", async () => {
  clock += 16 * 60_000;
  const [ann, ben, cat] = [await signUp(), await signUp(), await signUp()];
  await verify(ann);
  const invite = (to) => call("POST", "/household/invitations", { token: ann.token, body: { email: to.email ?? to } });
  const accept = (person) =>
    call("POST", "/invitations/accept", { token: person.token, body: { token: linkToken(sent.findLast((mail) => mail.to === person.email && mail.subject.includes("invitation"))) } });
  const held = (email) => db.prepare("SELECT count(*) AS n FROM invitations WHERE email = ?").get(email).n;
  await invite(ben);
  await accept(ben);
  await invite(cat);
  await invite("never@example.com");

  // Ben uses the household's suggestions for the day and deletes his account: they stay used.
  for (let n = 0; n < LIMITS.aiCallsPerDay; n++) await call("POST", "/weeks/2026-12-07/suggest", { token: ben.token, body: { on_hand: "rice" } });
  assert.equal((await call("DELETE", "/account", { token: ben.token, body: { password: PASSWORD } })).status, 200);
  assert.equal((await call("POST", "/weeks/2026-12-07/suggest", { token: ann.token, body: { on_hand: "rice" } })).status, 429);
  // Ben's address is no longer held, and neither is Cat's once Cat's account is gone.
  assert.equal((await call("DELETE", "/account", { token: cat.token, body: { password: PASSWORD } })).status, 200);
  assert.deepEqual([held(ben.email), held(cat.email)], [0, 0]);
  assert.deepEqual((await call("GET", "/household", { token: ann.token })).body.invitations.map((i) => i.email), ["never@example.com"]);

  // An address that never answered is forgotten once the invitation is out of date.
  clock += 8 * 86_400_000;
  await call("GET", "/household", { token: ann.token });
  assert.equal(db.prepare("SELECT count(*) AS n FROM invitations WHERE household_id = (SELECT household_id FROM users WHERE email = ?)").get(ann.email).n, 0);
  clock -= 8 * 86_400_000;

  // Ann, alone with calls a deleted member made, can delete her account too.
  assert.equal((await call("DELETE", "/account", { token: ann.token, body: { password: PASSWORD } })).status, 200);

  // The same deletion asked twice at once does it once.
  const dee = await signUp();
  const twice = await Promise.all([1, 2].map(() => call("DELETE", "/account", { token: dee.token, body: { password: PASSWORD } })));
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 401]);
});

test("a session is only started for the account whose password was checked", async () => {
  clock += 16 * 60_000;
  const person = await signUp();
  const row = db.prepare("SELECT * FROM users WHERE email = ?").get(person.email);
  const sessions = () => db.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(row.id).n;

  // The row the request read is replaced while it waits.
  const signingIn = call("POST", "/auth/signin", { body: { email: person.email, password: PASSWORD } });
  await new Promise((done) => setTimeout(done, 30));
  db.prepare("DELETE FROM households WHERE id = ?").run(row.household_id);
  const home = db.prepare("INSERT INTO households DEFAULT VALUES RETURNING id").get().id;
  db.prepare("INSERT INTO users (id, household_id, email, password_hash) VALUES (?, ?, 'newcomer@example.com', 'another hash')").run(row.id, home);
  const refused = await signingIn;
  assert.equal(refused.status, 401);
  assert.equal(refused.body.error, "Sign in to continue.", "refused for the replaced row, not because the address was unknown");
  assert.equal(sessions(), 0);

  // Signing up answers with a session for the account it made, started before the email was sent.
  const mails = sent.length;
  let sessionsWhileMailing = null;
  whileMailing = (mail) => {
    whileMailing = null;
    sessionsWhileMailing = db.prepare("SELECT count(*) AS n FROM sessions JOIN users ON users.id = sessions.user_id WHERE users.email = ?").get(mail.to).n;
  };
  const fresh = await signUp();
  assert.equal(sent.length, mails + 1);
  assert.equal(sessionsWhileMailing, 1, "the session exists before the confirmation email is awaited");
  assert.equal((await call("GET", "/me", { token: fresh.token })).body.user.email, fresh.email);
});

test("account deletion answers 401 when the asking session has ended while the password was checked", async () => {
  clock += 16 * 60_000;
  const exists = (person) => db.prepare("SELECT count(*) AS n FROM users WHERE email = ?").get(person.email).n;

  // Signed out meanwhile.
  const out = await signUp();
  const deleting = call("DELETE", "/account", { token: out.token, body: { password: PASSWORD } });
  await new Promise((done) => setTimeout(done, 30));
  assert.equal((await call("POST", "/auth/signout", { token: out.token })).status, 200);
  assert.equal((await deleting).status, 401);
  assert.equal(exists(out), 1);

  // A password reset completes meanwhile: it ends every session of the account, as /auth/reset does.
  const reset = await signUp();
  const deletingAgain = call("DELETE", "/account", { token: reset.token, body: { password: PASSWORD } });
  await new Promise((done) => setTimeout(done, 30));
  db.prepare("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)").run(reset.email);
  assert.equal((await deletingAgain).status, 401);
  assert.equal(exists(reset), 1);
});

test("deleting an account keeps the rows of invitations sent to its address, without the address", async () => {
  clock += 16 * 60_000;
  const [ann, ben] = [await signUp(), await signUp()];
  await verify(ann);
  assert.equal((await call("POST", "/household/invitations", { token: ann.token, body: { email: ben.email } })).status, 201);
  const rows = () => db.prepare("SELECT email, closed FROM invitations WHERE invited_by = (SELECT id FROM users WHERE email = ?)").all(ann.email);
  assert.equal((await call("DELETE", "/account", { token: ben.token, body: { password: PASSWORD } })).status, 200);
  assert.deepEqual(rows().map((row) => ({ ...row })), [{ email: "", closed: 1 }]);
});

// Invitation rows made straight in the database, to see what is forgotten.
function invitationRows(database, now, { household, sender }) {
  const add = (name, createdAgo, expiresIn, closed) =>
    database
      .prepare("INSERT INTO invitations (token_hash, household_id, invited_by, email, created_at, expires_at, closed) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(`${name}-${household}-${sender}`, household, sender, `${name}@example.com`, now - createdAgo, now + expiresIn, closed);
  const DAY = 86_400_000;
  add("closed-old", 2 * DAY, 5 * DAY, 1); // forgotten although not out of date
  add("expired-old", 9 * DAY, -2 * DAY, 0); // forgotten
  add("closed-today", 3_600_000, 5 * DAY, 1); // kept to count the day's invitations
  add("expired-today", 2 * DAY, -3_600_000, 0); // created over a day ago and out of date: forgotten
  add("open-old", 2 * DAY, 5 * DAY, 0); // still open: kept
}
const heldNames = (database) => database.prepare("SELECT email FROM invitations ORDER BY email").all().map((r) => r.email.split("@")[0]);

let householdsMade = 0;
function twoHouseholds(database) {
  const tag = ++householdsMade;
  const make = (email) => {
    const household = database.prepare("INSERT INTO households DEFAULT VALUES RETURNING id").get().id;
    const sender = database.prepare("INSERT INTO users (household_id, email, password_hash) VALUES (?, ?, 'x') RETURNING id").get(household, email).id;
    return { household, sender };
  };
  return [make(`seeded-a${tag}@example.com`), make(`seeded-b${tag}@example.com`)];
}

test("old invitations of every household and sender are forgotten when a household is read or an invitation sent", async () => {
  clock += 16 * 60_000;
  const [ann, ben] = [await signUp(), await signUp()];
  await verify(ann);
  const [other] = twoHouseholds(db);
  invitationRows(db, clock, other);
  assert.equal(heldNames(db).length >= 5, true);

  await call("GET", "/household", { token: ben.token });
  const left = heldNames(db).filter((name) => ["closed-old", "expired-old", "expired-today", "closed-today", "open-old"].includes(name));
  assert.deepEqual(left, ["closed-today", "open-old"]);

  // The same when one is sent.
  db.prepare("DELETE FROM invitations").run();
  invitationRows(db, clock, other);
  assert.equal((await call("POST", "/household/invitations", { token: ann.token, body: { email: "someone@example.org" } })).status, 201);
  assert.deepEqual(heldNames(db).filter((name) => name !== "someone"), ["closed-today", "open-old"]);
});

test("old invitations are forgotten when the server starts", () => {
  const database = openDb(":memory:");
  const [one, two] = twoHouseholds(database);
  const time = Date.parse("2026-12-09T12:00:00Z");
  invitationRows(database, time, one);
  invitationRows(database, time, two);
  createApp({ db: database, mailer: { send: async () => {} }, publicUrl: "http://plates.test", now: () => time });
  assert.deepEqual(heldNames(database), ["closed-today", "closed-today", "open-old", "open-old"]);
});

test("old invitations are forgotten on a timer that does not keep the process alive", () => {
  const database = openDb(":memory:");
  const [one] = twoHouseholds(database);
  let time = Date.parse("2026-12-09T12:00:00Z");
  const app = createApp({ db: database, mailer: { send: async () => {} }, publicUrl: "http://plates.test", now: () => time });
  invitationRows(database, time, one);
  assert.equal(heldNames(database).length, 5);

  const timers = [];
  const stop = app.startTidying(undefined, (fn, every) => {
    const timer = { fn, every, unref() { this.unreffed = true; } };
    timers.push(timer);
    return timer;
  });
  assert.deepEqual([timers.length, timers[0].every, timers[0].unreffed], [1, 3_600_000, true]);
  // Nothing runs until the timer does.
  assert.equal(heldNames(database).length, 5);
  timers[0].fn();
  assert.deepEqual(heldNames(database), ["closed-today", "open-old"]);

  // Later, the closed one is a day old too and is forgotten; the open one is still held.
  time += 23 * 3_600_000;
  timers[0].fn();
  assert.deepEqual(heldNames(database), ["open-old"]);
  stop();
});

test("the stop function clears the timer it started", () => {
  const app = createApp({ db: openDb(":memory:"), mailer: { send: async () => {} }, publicUrl: "http://plates.test" });
  const timer = { unref() {} };
  const cleared = [];
  const stop = app.startTidying(undefined, () => timer, (t) => cleared.push(t));
  assert.deepEqual(cleared, []);
  stop();
  assert.deepEqual(cleared, [timer]);
  // With the real timer, stopping it leaves nothing to wait for.
  app.startTidying()();
});

test("the timer's callback forgets the throttles' old keys", async () => {
  const time = { now: Date.parse("2026-12-09T12:00:00Z") };
  const database = openDb(":memory:");
  const app = createApp({ db: database, mailer: { send: async () => {} }, publicUrl: "http://plates.test", now: () => time.now });
  const timers = [];
  app.startTidying(undefined, (fn) => {
    timers.push(fn);
    return {};
  }, () => {});
  const { signInByEmail, authByAddress, mailByAddress } = app.throttles;
  for (const throttle of [signInByEmail, authByAddress, mailByAddress]) throttle.take("someone@example.org");
  timers[0]();
  for (const throttle of [signInByEmail, authByAddress, mailByAddress]) assert.equal(throttle.size(), 1, "still inside its window");
  time.now += 16 * 60_000;
  timers[0]();
  for (const throttle of [signInByEmail, authByAddress, mailByAddress]) assert.equal(throttle.size(), 0, "past its window");
});

test("a tidy that fails is logged and does not escape the timer's callback", () => {
  const database = openDb(":memory:");
  const app = createApp({ db: database, mailer: { send: async () => {} }, publicUrl: "http://plates.test" });
  const timers = [];
  app.startTidying(undefined, (fn) => {
    timers.push(fn);
    return {};
  }, () => {});
  database.exec("DROP TABLE invitations");
  const error = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  try {
    assert.doesNotThrow(() => timers[0]());
  } finally {
    console.error = error;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0], /tidy failed/);
});

test("a throttle forgets keys whose window is over when it is pruned", () => {
  let time = 1_000;
  const throttle = createThrottle({ limit: 2, windowMs: 100, now: () => time });
  throttle.take("a@example.com");
  time += 50;
  throttle.take("b@example.com");
  throttle.prune();
  assert.equal(throttle.size(), 2);
  time += 60;
  throttle.prune();
  assert.equal(throttle.size(), 1);
  time += 100;
  throttle.prune();
  assert.equal(throttle.size(), 0);
});

test("a column is added and filled together, or not at all", () => {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE things (id INTEGER PRIMARY KEY); INSERT INTO things DEFAULT VALUES;");
  assert.throws(() => addColumn(database, "things", "size", "INTEGER", "UPDATE things SET missing_column = 1"));
  assert.equal(database.prepare("PRAGMA table_info(things)").all().some((c) => c.name === "size"), false);

  // Tried again, it is added and filled.
  addColumn(database, "things", "size", "INTEGER", "UPDATE things SET size = 7");
  assert.equal(database.prepare("SELECT size FROM things").get().size, 7);
  // Already there: left as it is.
  addColumn(database, "things", "size", "INTEGER", "UPDATE things SET size = 9");
  assert.equal(database.prepare("SELECT size FROM things").get().size, 7);
});

test("opening a database that already has every column takes no write lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "plates-db-"));
  const path = join(dir, "plates.db");
  const first = openDb(path);
  first.close();
  const writer = new DatabaseSync(path);
  writer.exec("BEGIN IMMEDIATE");
  try {
    const started = Date.now();
    const second = openDb(path);
    assert.ok(Date.now() - started < 2000, "did not wait for the writer");
    second.close();
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The real SDK client, with the network replaced by a stand-in that answers every request with `message`.
function clientAnswering(message) {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "stand-in", ...message }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { client: new Anthropic({ apiKey: "stand-in", fetch, maxRetries: 0 }), seen };
}

const reply = (text, stop_reason, output_tokens = 7) => ({
  content: [{ type: "text", text }],
  stop_reason,
  usage: { input_tokens: 31, output_tokens },
});

test("an answer cut off at the token limit gives the cut-short message with the call's token use, for each kind of call", async () => {
  const cut = reply('{"ideas":[{"saved":null,"missing":[],"title":"Len', "max_tokens", 8000);
  const usage = { input_tokens: 31, output_tokens: 8000 };
  const rejected = async (run, message) => {
    const err = await run().then(
      () => assert.fail("expected a refusal"),
      (e) => e,
    );
    assert.ok(err instanceof AiError, `${err}`);
    assert.match(err.message, message);
    assert.deepEqual(err.usage, usage);
  };
  await rejected(() => createSuggester({ client: clientAnswering(cut).client })({ onHand: "lentils", planned: [], favorites: [], saved: [], most: 3 }), /cut short/);
  await rejected(() => createSuggester({ client: clientAnswering(cut).client })({ tastes: "vegetarian", planned: [], most: 3 }), /cut short/);
  await rejected(() => createPricer({ client: clientAnswering(cut).client })({ items: ["2 lb chicken"] }), /cut short/);

  // The same when the stop reason says the answer ended but its text is not the answer asked for.
  const broken = reply('{"ideas":[{"saved":null,', "end_turn", 12);
  const err = await createSuggester({ client: clientAnswering(broken).client })({ onHand: "x", planned: [], favorites: [], saved: [], most: 3 }).catch((e) => e);
  assert.ok(err instanceof AiError);
  assert.deepEqual(err.usage, { input_tokens: 31, output_tokens: 12 });

  // A refusal keeps its token use too.
  const refused = await createPricer({ client: clientAnswering(reply("", "refusal", 3)).client })({ items: ["x"] }).catch((e) => e);
  assert.ok(refused instanceof AiError);
  assert.deepEqual(refused.usage, { input_tokens: 31, output_tokens: 3 });
});

test("a call that returns a whole answer is read the way the SDK's parse helper read it, with the structured-output header", async () => {
  const { client, seen } = clientAnswering(reply(JSON.stringify({ items: [{ number: 1, price: 3.456, kind: "food" }] }), "end_turn", 5));
  const out = await createPricer({ client })({ items: ["milk"] });
  assert.deepEqual(out.items, [{ price: 3.46, kind: "food" }]);
  assert.deepEqual(out.usage, { input_tokens: 31, output_tokens: 5 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].body.output_config.format.type, "json_schema");
});

test("each call asks for structured output and says so in its beta header", async () => {
  const beta = async (answer, run) => {
    const { client, seen } = clientAnswering(answer);
    await run(client);
    assert.equal(seen.length, 1);
    return seen[0].headers.get("anthropic-beta");
  };
  const ideas = reply(JSON.stringify({ ideas: [] }), "end_turn");
  const dinners = reply(JSON.stringify({ dinners: [] }), "end_turn");
  const prices = reply(JSON.stringify({ items: [] }), "end_turn");
  const both = "server-side-fallback-2026-07-01,structured-outputs-2025-12-15";
  assert.equal(await beta(ideas, (client) => createSuggester({ client })({ onHand: "x", planned: [], favorites: [], saved: [], most: 3 })), both);
  assert.equal(await beta(dinners, (client) => createSuggester({ client })({ tastes: "x", planned: [], most: 3 })), both);
  assert.equal(await beta(prices, (client) => createPricer({ client })({ items: ["x"] })), "structured-outputs-2025-12-15");
});

test("a suggestion call that was cut short keeps its token use on the day's count, on every route that asks Claude", async () => {
  const person = await signUp();
  const { token } = person;
  await verify(person);
  const usage = { input_tokens: 31, output_tokens: 8000 };
  const lastCall = (purpose) =>
    db.prepare("SELECT input_tokens, output_tokens FROM ai_calls WHERE user_id = (SELECT id FROM users WHERE email = ?) AND purpose = ? ORDER BY id DESC LIMIT 1").get(person.email, purpose);

  suggestAnswer = () => {
    throw new AiError("The meal planner's answer was cut short. Try again.", usage);
  };
  try {
    const onHand = await call("POST", "/weeks/2026-12-07/suggest", { token, body: { on_hand: "lentils" } });
    assert.equal(onHand.status, 502);
    assert.match(onHand.body.error, /cut short/);
    assert.deepEqual({ ...lastCall("suggest") }, usage);

    await call("POST", "/plan", { token, body: { date: "2026-12-10", slot: "lunch", title: "Soup" } });
    const dinners = await call("POST", "/weeks/2026-12-07/suggest/dinners", { token, body: { tastes: "vegetarian", today: "2026-12-09" } });
    assert.equal(dinners.status, 502);
    assert.deepEqual({ ...lastCall("suggest") }, usage);
  } finally {
    suggestAnswer = null;
  }

  await call("POST", "/plan", { token, body: { date: "2026-12-07", slot: "dinner", title: "Quesadillas cut short" } });
  whilePricing = () => {
    throw new AiError("The price estimate was cut short. Try again.", usage);
  };
  try {
    const priced = await call("POST", "/weeks/2026-12-07/orders/estimate", { token });
    assert.equal(priced.status, 502);
    assert.match(priced.body.error, /cut short/);
    assert.deepEqual({ ...lastCall("price") }, usage);
  } finally {
    whilePricing = null;
  }
});

test("a suggestion answer with every field past its limit, as 8,000 tokens can hold it, is tidied into what placing it accepts", async () => {
  const long = (n, c = "a") => c.repeat(n);
  // The first dinner is past the count limits too; the rest stay small enough for 8,000 tokens.
  const dinner = (i, n_ing = 3, n_steps = 2, step_len = 1500) => ({
    title: ` ${long(150)} ${i} `,
    servings: 0,
    ingredients: Array.from({ length: n_ing }, (_, n) => ({ quantity: n === 0 ? 1e9 : 2.5, unit: ` ${long(40)} `, name: ` ${long(150)}${n} `, section: "pantry" })),
    steps: Array.from({ length: n_steps }, () => ` ${long(step_len)} `),
  });
  const { client } = clientAnswering(reply(JSON.stringify({ dinners: Array.from({ length: 9 }, (_, i) => (i === 0 ? dinner(i, 150, 70, 100) : dinner(i))) }), "end_turn"));
  const { ideas } = await createSuggester({ client })({ tastes: "anything", planned: [], most: 7 });
  assert.equal(ideas.length, 7, "no more than were asked for");
  assert.equal(ideas[0].ingredients.length, LIMITS.ingredientsPerRecipe);
  assert.equal(ideas[0].steps.length, 50);
  assert.equal(ideas[0].servings, null, "an amount out of range is left unsaid, not made up");
  assert.equal(ideas[0].title.length, 120);
  assert.equal(ideas[0].ingredients[0].name.length, 120);

  const { token } = await signUp();
  const days = ["07", "08", "09", "10", "11", "12", "13"];
  const meals = ideas.map(({ saved, missing, ...idea }, i) => ({ ...idea, recipe_id: null, date: `2026-12-${days[i]}`, slot: "dinner" }));
  const placed = await call("POST", "/plan/accept", { token, body: { week: "2026-12-07", from: "tastes", meals } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  assert.equal(placed.body.entries.length, 7);
});

test("a failure to record a cut-short call's token use does not replace its answer", async () => {
  const person = await signUp();
  await verify(person);
  suggestAnswer = () => {
    throw new AiError("The meal planner's answer was cut short. Try again.", { input_tokens: 31, output_tokens: 8000 });
  };
  db.exec("CREATE TRIGGER no_usage_writes BEFORE UPDATE ON ai_calls BEGIN SELECT RAISE(ABORT, 'usage write refused'); END");
  const logged = [];
  const error = console.error;
  console.error = (...args) => void logged.push(args.join(" "));
  try {
    const answer = await call("POST", "/weeks/2026-12-07/suggest", { token: person.token, body: { on_hand: "lentils" } });
    assert.equal(answer.status, 502);
    assert.match(answer.body.error, /cut short/);
  } finally {
    console.error = error;
    db.exec("DROP TRIGGER no_usage_writes");
    suggestAnswer = null;
  }
  assert.ok(logged.some((line) => /usage not recorded/.test(line) && /usage write refused/.test(line)), "the write failure is logged");
});

// Runs one request and returns its answer, what it logged as errors, and the
// call rows it added. With `refuseUsage`, the database refuses the write of the
// token counts.
async function watchUsage(request, { refuseUsage = false } = {}) {
  const last = db.prepare("SELECT coalesce(max(id), 0) AS id FROM ai_calls").get().id;
  if (refuseUsage) db.exec("CREATE TRIGGER no_usage_writes BEFORE UPDATE ON ai_calls BEGIN SELECT RAISE(ABORT, 'usage write refused'); END");
  const logged = [];
  const error = console.error;
  console.error = (...args) => void logged.push(args.join(" "));
  try {
    const answer = await request();
    const calls = db
      .prepare("SELECT input_tokens, output_tokens FROM ai_calls WHERE id > ? ORDER BY id")
      .all(last)
      .map((row) => ({ ...row }));
    return { answer, logged, calls };
  } finally {
    console.error = error;
    if (refuseUsage) db.exec("DROP TRIGGER no_usage_writes");
  }
}

// The same suggestion request with the token counts written and then refused.
async function answersWithoutUsage(path, body) {
  const person = await signUp();
  await verify(person);
  const ask = () => call("POST", path, { token: person.token, body });

  const written = await watchUsage(ask);
  assert.equal(written.answer.status, 200);
  assert.ok(written.answer.body.ideas.length > 0);
  assert.deepEqual(written.calls, [{ input_tokens: 10, output_tokens: 20 }]);
  assert.deepEqual(written.logged, []);

  const refused = await watchUsage(ask, { refuseUsage: true });
  assert.deepEqual(refused.answer, written.answer);
  assert.deepEqual(refused.calls, [{ input_tokens: 0, output_tokens: 0 }], "the call is still counted");
  assert.ok(refused.logged.some((line) => /usage not recorded/.test(line) && /usage write refused/.test(line)), "the write failure is logged");
}

test("a failure to record token use still returns the meals suggested from what is on hand", async () => {
  await answersWithoutUsage("/weeks/2026-12-07/suggest", { on_hand: "lentils" });
});

test("a failure to record token use still returns the dinners suggested from tastes", async () => {
  await answersWithoutUsage("/weeks/2026-12-07/suggest/dinners", { tastes: "vegetarian", today: "2026-12-09" });
});

test("a failure to record token use still saves and answers a price estimate", async () => {
  // A household for each request: an item with a price is not asked about again.
  const estimate = async (options) => {
    const person = await signUp();
    await verify(person);
    await call("POST", "/plan", { token: person.token, body: { date: "2026-12-09", slot: "dinner", title: "Pizza night" } });
    const run = await watchUsage(() => call("POST", "/weeks/2026-12-07/orders/estimate", { token: person.token }), options);
    const orders = await call("GET", "/weeks/2026-12-07/orders", { token: person.token });
    return { ...run, prices: orders.body.orders.flatMap((order) => order.items.map((item) => item.price)) };
  };

  const written = await estimate();
  assert.deepEqual(written.answer, { status: 200, body: { estimated: 1 } });
  assert.deepEqual(written.calls, [{ input_tokens: 5, output_tokens: 6 }]);
  assert.deepEqual(written.logged, []);
  assert.deepEqual(written.prices, [10]);

  const refused = await estimate({ refuseUsage: true });
  assert.deepEqual(refused.answer, written.answer);
  assert.deepEqual(refused.calls, [{ input_tokens: 0, output_tokens: 0 }], "the call is still counted");
  assert.ok(refused.logged.some((line) => /usage not recorded/.test(line) && /usage write refused/.test(line)), "the write failure is logged");
  assert.deepEqual(refused.prices, [10]);
});

test("sign-in answers with the household the person is in once the password is checked", async () => {
  clock += 16 * 60_000;
  const person = await signUp();
  const row = db.prepare("SELECT * FROM users WHERE email = ?").get(person.email);

  const signingIn = call("POST", "/auth/signin", { body: { email: person.email, password: PASSWORD } });
  await new Promise((done) => setTimeout(done, 30));
  const moved = db.prepare("INSERT INTO households (week_starts_on, order_minimum) VALUES (0, 50) RETURNING id").get().id;
  db.prepare("UPDATE users SET household_id = ? WHERE id = ?").run(moved, row.id);
  db.prepare("DELETE FROM households WHERE id = ?").run(row.household_id);

  const answer = await signingIn;
  assert.equal(answer.status, 200);
  assert.deepEqual({ ...answer.body.user }, { id: row.id, email: person.email, email_verified: false, week_starts_on: 0, order_minimum: 50, shared: false });
});

test("two sign-ups for one address at the same moment answer 201 and 409", async () => {
  clock += 16 * 60_000;
  const email = "twice@example.com";
  const both = await Promise.all([1, 2].map(() => call("POST", "/auth/signup", { body: { email, password: PASSWORD } })));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  assert.equal(both.find((r) => r.status === 409).body.error, "That email already has an account. Sign in instead.");
  assert.equal(db.prepare("SELECT count(*) AS n FROM users WHERE email = ?").get(email).n, 1);
  // The refused sign-up leaves no household behind.
  assert.equal(db.prepare("SELECT count(*) AS n FROM households WHERE NOT EXISTS (SELECT 1 FROM users WHERE household_id = households.id)").get().n, 0);
});

test("a price estimate is not saved once the session that asked has ended", async () => {
  clock += 16 * 60_000;
  const person = await signUp();
  await verify(person);
  // A second session, so that ending the first is not the same as having no session at all.
  assert.equal((await call("POST", "/auth/signin", { body: { email: person.email, password: PASSWORD } })).status, 200);
  await call("POST", "/plan", { token: person.token, body: { date: "2026-12-07", slot: "dinner", title: "Halibut" } });
  const household = db.prepare("SELECT household_id AS id FROM users WHERE email = ?").get(person.email).id;
  const facts = () => db.prepare("SELECT count(*) AS n FROM item_facts WHERE household_id = ?").get(household).n;
  whilePricing = async () => {
    whilePricing = null;
    assert.equal((await call("POST", "/auth/signout", { token: person.token })).status, 200);
  };
  const estimate = await call("POST", "/weeks/2026-12-07/orders/estimate", { token: person.token });
  assert.deepEqual([estimate.status, estimate.body.estimated], [200, 0]);
  assert.equal(facts(), 0);

  // The same call with the session intact saves its answer.
  const again = await signUp();
  await verify(again);
  await call("POST", "/plan", { token: again.token, body: { date: "2026-12-07", slot: "dinner", title: "Halibut" } });
  assert.equal((await call("POST", "/weeks/2026-12-07/orders/estimate", { token: again.token })).body.estimated, 1);
});

test("a call's token use is recorded on that call and no other, whether it is a suggestion or a price, even if its maker has left", async () => {
  clock += 16 * 60_000;
  const person = await signUp();
  await verify(person);
  const user = db.prepare("SELECT id, household_id FROM users WHERE email = ?").get(person.email);
  const utcDay = new Date(clock).toISOString().slice(0, 10);
  const spare = () =>
    db.prepare("INSERT INTO ai_calls (household_id, user_id, utc_day, purpose) VALUES (?, ?, ?, 'suggest') RETURNING id").get(user.household_id, user.id, utcDay).id;
  const tokens = (id) => ({ ...db.prepare("SELECT input_tokens, output_tokens FROM ai_calls WHERE id = ?").get(id) });
  const empty = { input_tokens: 0, output_tokens: 0 };
  const newest = () => db.prepare("SELECT max(id) AS id FROM ai_calls").get().id;

  // Counted rows with nothing recorded, one made before the call and one after.
  const before = spare();
  assert.equal((await call("POST", "/weeks/2026-12-07/suggest", { token: person.token, body: { on_hand: "rice" } })).status, 200);
  const suggested = newest();
  const after = spare();
  assert.deepEqual(tokens(suggested), { input_tokens: 10, output_tokens: 20 });
  assert.deepEqual([tokens(before), tokens(after)], [empty, empty]);

  // A price estimate records its own use: the stand-in answers with 5 and 6.
  await call("POST", "/plan", { token: person.token, body: { date: "2026-12-07", slot: "dinner", title: "Halibut" } });
  assert.equal((await call("POST", "/weeks/2026-12-07/orders/estimate", { token: person.token })).status, 200);
  const priced = newest();
  assert.notEqual(priced, after);
  assert.deepEqual(tokens(priced), { input_tokens: 5, output_tokens: 6 });
  assert.deepEqual([tokens(before), tokens(after), tokens(suggested)], [empty, empty, { input_tokens: 10, output_tokens: 20 }]);

  // A call whose maker deletes their account while it is in flight keeps its use.
  const leaver = await signUp();
  await verify(leaver);
  await call("POST", "/plan", { token: leaver.token, body: { date: "2026-12-07", slot: "dinner", title: "Cod" } });
  // Someone else stays in the household, so its calls stay with it.
  db.prepare("INSERT INTO users (household_id, email, password_hash) SELECT household_id, 'stays@example.com', 'x' FROM users WHERE email = ?").run(leaver.email);
  whilePricing = async () => {
    whilePricing = null;
    assert.equal((await call("DELETE", "/account", { token: leaver.token, body: { password: PASSWORD } })).status, 200);
  };
  await call("POST", "/weeks/2026-12-07/orders/estimate", { token: leaver.token });
  const left = newest();
  assert.deepEqual(
    { ...db.prepare("SELECT user_id, input_tokens, output_tokens FROM ai_calls WHERE id = ?").get(left) },
    { user_id: null, input_tokens: 5, output_tokens: 6 },
  );

  // An id freed by deleting the newest call is not given to the next one.
  db.prepare("DELETE FROM ai_calls WHERE id = ?").run(left);
  assert.ok(spare() > left);
});
