import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { z } from "zod";
import { bearerToken, hashPassword, hashToken, newToken, SESSION_DAYS, verifyPassword } from "./auth.js";
import { addDays, daysBetween, isDate, weekDates, weekdayName, weekStartOf } from "./dates.js";
import { transaction } from "./db.js";
import { buildGroceryList, displayLabel, groceryKey, guessSection, ingredientLabel, parseIngredients, recipesThatFit, recipesUsing, rowsToBuy, SECTIONS } from "./ingredients.js";
import { buildOrders, factKey, mergeLines } from "./batches.js";
import { AiError, SLOTS } from "./suggest.js";
import { addressKey, createThrottle } from "./throttle.js";

// The same for everyone, with no environment setting.
export const LIMITS = {
  recipes: 1000,
  ingredientsPerRecipe: 100,
  entriesPerDay: 12,
  extrasPerWeek: 200,
  ticksPerWeek: 500,
  // Items a household buys on a rhythm.
  staples: 100,
  aiCallsPerDay: 5,
  // Price estimates: calls a day, items a call, and items remembered per household.
  priceCallsPerDay: 10,
  itemsPerPriceCall: 100,
  itemFacts: 3000,
  // An order is built to this much above the delivery minimum, so that an
  // estimate that runs low does not leave it short.
  orderMargin: 5,
  // People in one household, counting invitations not yet answered.
  members: 6,
  // Invitations one person may send in 24 hours.
  invitationsPerDay: 5,
  // The most meals one suggestion call returns, and one accept saves.
  ideasPerCall: 7,
  // The saved recipes one suggestion call is told about, how many of the best
  // matches are read to find them, and the most text their titles and
  // ingredients may come to.
  savedRecipesPerCall: 10,
  savedRecipesRead: 30,
  savedRecipeChars: 6000,
  // How many ingredient rows of a household's newest recipes are searched for
  // what is on hand.
  ingredientsLookedBack: 5000,
  // How many of a household's newest typed meals are searched for names to offer again.
  titlesLookedBack: 1000,
};

// SQLite's extended result code for a unique constraint that failed.
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const VERIFY_HOURS = 48;
const RESET_HOURS = 1;
const MINUTES_15 = 15 * 60 * 1000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const text = (max) => z.string().trim().max(max);
const date = z.string().refine(isDate, "must be a date as YYYY-MM-DD");
const email = z.string().trim().toLowerCase().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "is not an email address");
const password = z.string().min(10, "must be at least 10 characters").max(200);

const Ingredient = z.object({
  quantity: z.number().positive().max(100_000).nullable(),
  unit: text(20),
  name: text(120).min(1),
  section: z.enum(SECTIONS).optional(),
});

const RecipeBody = z.object({
  title: text(120).min(1),
  servings: z.number().int().min(1).max(100).nullable().default(null),
  steps: z.string().max(10_000).default(""),
  notes: z.string().max(2_000).default(""),
  favorite: z.boolean().default(false),
  // A recipe's ingredients arrive either as the lines a person typed or as
  // structured rows (from a meal suggestion).
  ingredients_text: z.string().max(10_000).optional(),
  ingredients: z.array(Ingredient).max(LIMITS.ingredientsPerRecipe).optional(),
});

const EntryBody = z.object({
  date,
  slot: z.enum(SLOTS),
  recipe_id: z.number().int().positive().nullable().default(null),
  title: text(120).default(""),
  note: text(500).default(""),
  role: z.enum(["main", "side"]).default("main"),
  // Keeps the meal on the plan and off the grocery list.
  have: z.boolean().default(false),
});

// A side added in the same request as its dinner.
const SideBody = z.object({
  recipe_id: z.number().int().positive().nullable().default(null),
  title: text(120).default(""),
});

// A week's ticks and added items are stored against the first date of the
// week they were made in. The day a week starts on can change, so a week owns
// the rows dated within three days of its own first date: every date is
// within three days of exactly one week's start, whichever day weeks start on.
// Takes the week's first date twice.
const NEAR_WEEK = "week_start BETWEEN date(?, '-3 days') AND date(?, '+3 days')";

// How many weeks apart a staple comes back.
const Every = z.number().int().refine((n) => [1, 2, 4].includes(n), "must be 1, 2 or 4");

// Whether a staple is due in the week that starts on `start`, by the rhythm
// set in the week that starts on `since`: every `every` weeks from that week.
// Weeks are counted as NEAR_WEEK finds them, so the count holds whichever day
// the household's weeks start on.
function stapleDue({ every, since }, start) {
  const weeks = Math.round(daysBetween(since, start) / 7);
  return weeks >= 0 && weeks % every === 0;
}

// An added item a placed suggestion put on the list for a meal is left off it
// while that meal is not marked as had, since the meal's recipe is listed
// then. It is kept, with its tick and any mark as ordered, and shows again when
// the meal is marked as had.
const SHOWN = `NOT EXISTS (SELECT 1 FROM plan_entries p
  WHERE p.id = grocery_extras.entry_id AND p.household_id = grocery_extras.household_id AND p.have = 0)`;

// The store sections whose food does not keep for a week.
const FRESH = ["produce", "meat", "dairy", "bakery"];

const ENTRY_COLUMNS = "id, date, slot, recipe_id, title, note, role, have";

// The names typed for meals before, newest first, read from the newest typed
// meals only so the cost does not grow with a household's history.
export const TITLES_SQL = `SELECT title, role FROM (
    SELECT id, title, role FROM plan_entries WHERE household_id = ? AND recipe_id IS NULL
    ORDER BY id DESC LIMIT ${LIMITS.titlesLookedBack}
  ) GROUP BY lower(title), role ORDER BY max(id) DESC LIMIT 200`;
const entryOut = (row) => row && { ...row, have: row.have === 1 };

// The website's Content-Security-Policy: styles and everything else come from
// this site alone, and so do scripts, with the one exception named below. Two
// inline style blocks are allowed, each by its hash: every <style> block in
// the page served (the export's style reset), read from the file at start-up,
// and an empty one, which react-native-web adds at run time and then fills
// through the CSSOM. The one outside script is Cloudflare's Web Analytics
// beacon, which Cloudflare adds to the page on its way to the browser; it
// reports to this site's own /cdn-cgi/rum.
const CLOUDFLARE_BEACON = "https://static.cloudflareinsights.com/beacon.min.js/";
export function contentSecurityPolicy(page) {
  const hash = (text) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
  const inline = [...page.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => hash(m[1]));
  return [
    "default-src 'self'",
    `script-src 'self' ${CLOUDFLARE_BEACON}`,
    ["style-src 'self'", ...new Set([...inline, hash("")])].join(" "),
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function createApp({ db, mailer, suggest, price, publicUrl, webDir, corsOrigin, visitorHeader, commit = null, now = Date.now }) {
  const app = express();
  app.disable("x-powered-by");

  const signInByEmail = createThrottle({ limit: 10, windowMs: MINUTES_15, now });
  const authByAddress = createThrottle({ limit: 40, windowMs: MINUTES_15, now });
  const mailByAddress = createThrottle({ limit: 6, windowMs: MINUTES_15, now });
  // Reachable so that a test can see what the hourly tidy forgets.
  app.throttles = { signInByEmail, authByAddress, mailByAddress };

  const page = webDir && existsSync(join(webDir, "index.html")) ? readFileSync(join(webDir, "index.html"), "utf8") : "";
  const csp = contentSecurityPolicy(page);

  app.use((req, res, next) => {
    res.set("Content-Security-Policy", csp);
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Referrer-Policy", "no-referrer");
    res.set("X-Frame-Options", "DENY");
    if (corsOrigin && req.get("origin") === corsOrigin) {
      res.set("Access-Control-Allow-Origin", corsOrigin);
      res.set("Access-Control-Allow-Headers", "authorization, content-type");
      res.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE");
      res.set("Vary", "Origin");
      if (req.method === "OPTIONS") return res.sendStatus(204);
    }
    next();
  });

  const api = express.Router();
  api.use(express.json({ limit: "64kb" }));
  api.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  const parse = (schema, value) => {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    const issue = result.error.issues[0];
    throw new HttpError(400, `${issue.path.join(".") || "request"} ${issue.message}`);
  };

  const publicUser = (user) => ({
    id: user.id,
    email: user.email,
    email_verified: user.email_verified_at != null,
    ...db.prepare("SELECT week_starts_on, order_minimum FROM households WHERE id = ?").get(user.household_id),
    // Whether someone else plans and shops from the same household.
    shared: db.prepare("SELECT count(*) AS n FROM users WHERE household_id = ?").get(user.household_id).n > 1,
  });

  // Starts a session for the account in `user`, as it was read: the row must
  // still hold the same password hash. A request that waited between reading
  // the account and getting here is refused if the account has gone since.
  function startSession(user) {
    const token = newToken();
    const made = db
      .prepare("INSERT INTO sessions (token_hash, user_id, expires_at) SELECT ?, id, ? FROM users WHERE id = ? AND password_hash = ?")
      .run(hashToken(token), now() + SESSION_DAYS * 86_400_000, user.id, user.password_hash);
    if (made.changes === 0) throw new HttpError(401, "Sign in to continue.");
    return token;
  }

  function emailToken(userId, kind, hours) {
    const token = newToken();
    db.prepare("DELETE FROM email_tokens WHERE user_id = ? AND kind = ?").run(userId, kind);
    db.prepare("INSERT INTO email_tokens (token_hash, user_id, kind, expires_at) VALUES (?, ?, ?, ?)").run(
      hashToken(token),
      userId,
      kind,
      now() + hours * 3_600_000,
    );
    return token;
  }

  function redeemEmailToken(token, kind) {
    const row = db
      .prepare("DELETE FROM email_tokens WHERE token_hash = ? AND kind = ? RETURNING user_id, expires_at")
      .get(hashToken(String(token)), kind);
    if (!row || row.expires_at < now()) throw new HttpError(400, "That link has expired or was already used.");
    return row.user_id;
  }

  async function sendVerification(user) {
    const token = emailToken(user.id, "verify", VERIFY_HOURS);
    await mailer.send({
      to: user.email,
      subject: "Confirm your email for PlannedPlates",
      text: `Confirm this address for your PlannedPlates account:\n\n${publicUrl}/verify?token=${token}\n\nThe link works for ${VERIFY_HOURS} hours. If you did not sign up, ignore this email.`,
    });
  }

  // A failed email must not fail the request that asked for it: the account
  // exists either way, and the person can ask for the email again.
  const sendQuietly = (promise) => promise.catch((err) => console.error("email not sent:", err.message));

  // Behind a proxy every request arrives from the proxy's address, and the
  // proxy names the visitor in a header (Cloudflare: CF-Connecting-IP). The
  // header is only as good as the host's rule that nothing but that proxy can
  // reach the server: anyone who can connect directly can write what they like.
  // The address is counted under addressKey: an IPv6 visitor by its /64.
  const visitorOf = (req) => addressKey((visitorHeader && req.get(visitorHeader)) || req.socket.remoteAddress);

  function limitAddress(req) {
    if (!authByAddress.take(visitorOf(req))) throw new HttpError(429, "Too many attempts. Try again in 15 minutes.");
  }

  // ---- signed-out routes ----

  // Whether the database was copied off the host in the last two days, and
  // nothing else. Anything but a known recent copy answers false.
  // server/index.js puts the backups in app.locals.
  api.get("/backup", (req, res) => res.json({ recent: app.locals.backups?.recent() === true }));

  api.post("/auth/signup", async (req, res) => {
    limitAddress(req);
    const body = parse(z.object({ email, password }), req.body);
    if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(body.email)) {
      throw new HttpError(409, "That email already has an account. Sign in instead.");
    }
    const passwordHash = await hashPassword(body.password);
    // The session is made with the account, before anything is waited for.
    // Two sign-ups for one address at the same moment both pass the check
    // above; the second is refused by the table's unique address.
    let made;
    try {
      made = transaction(db, () => {
        const household = db.prepare("INSERT INTO households DEFAULT VALUES RETURNING id").get();
        const user = db
          .prepare("INSERT INTO users (household_id, email, password_hash) VALUES (?, ?, ?) RETURNING *")
          .get(household.id, body.email, passwordHash);
        return { user, token: startSession(user) };
      });
    } catch (err) {
      if (err.errcode === SQLITE_CONSTRAINT_UNIQUE && /users\.email/.test(err.message)) {
        throw new HttpError(409, "That email already has an account. Sign in instead.");
      }
      throw err;
    }
    const { user, token } = made;
    const answer = { token, user: publicUser(user) };
    await sendQuietly(sendVerification(user));
    res.status(201).json(answer);
  });

  api.post("/auth/signin", async (req, res) => {
    limitAddress(req);
    const body = parse(z.object({ email, password: z.string().max(200) }), req.body);
    if (!signInByEmail.take(body.email)) throw new HttpError(429, "Too many attempts. Try again in 15 minutes.");
    const user = db.prepare("SELECT * FROM users WHERE email = ?").get(body.email);
    if (!user || !(await verifyPassword(body.password, user.password_hash))) {
      throw new HttpError(401, "Wrong email or password.");
    }
    signInByEmail.clear(body.email);
    const token = startSession(user);
    // The answer is built from the row as it is now: the person may have changed
    // household while the password was checked.
    res.json({ token, user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id)) });
  });

  api.post("/auth/verify", (req, res) => {
    limitAddress(req);
    const userId = redeemEmailToken(req.body?.token, "verify");
    db.prepare("UPDATE users SET email_verified_at = datetime('now') WHERE id = ?").run(userId);
    res.json({ ok: true });
  });

  api.post("/auth/forgot", async (req, res) => {
    limitAddress(req);
    const body = parse(z.object({ email }), req.body);
    const user = db.prepare("SELECT * FROM users WHERE email = ?").get(body.email);
    if (user && mailByAddress.take(body.email)) {
      const token = emailToken(user.id, "reset", RESET_HOURS);
      await sendQuietly(
        mailer.send({
          to: user.email,
          subject: "Reset your PlannedPlates password",
          text: `Choose a new password for PlannedPlates:\n\n${publicUrl}/reset?token=${token}\n\nThe link works for ${RESET_HOURS} hour. If you did not ask for this, ignore this email.`,
        }),
      );
    }
    // The same answer whether or not the address has an account.
    res.json({ ok: true });
  });

  api.post("/auth/reset", async (req, res) => {
    limitAddress(req);
    const body = parse(z.object({ token: z.string().max(200), password }), req.body);
    const passwordHash = await hashPassword(body.password);
    const userId = redeemEmailToken(body.token, "reset");
    transaction(db, () => {
      // The link reached the account's inbox, which also proves the address.
      db.prepare(
        "UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?",
      ).run(passwordHash, userId);
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    });
    res.json({ ok: true });
  });

  // Which commit is running, so that what is live can be read from the site
  // (docs/hosting.md, "Unattended deploys").
  api.get("/build", (req, res) => res.json({ commit }));

  // ---- everything below needs a session ----

  api.use((req, res, next) => {
    const token = bearerToken(req);
    const user =
      token &&
      db
        .prepare(
          "SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE token_hash = ? AND expires_at > ?",
        )
        .get(hashToken(token), now());
    if (!user) throw new HttpError(401, "Sign in to continue.");
    req.user = user;
    req.household = user.household_id;
    req.sessionHash = hashToken(token);
    next();
  });

  api.get("/me", (req, res) => res.json({ user: publicUser(req.user), limits: { ai_calls_per_day: LIMITS.aiCallsPerDay } }));

  api.post("/auth/signout", (req, res) => {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(req.sessionHash);
    res.json({ ok: true });
  });

  api.post("/auth/resend-verification", async (req, res) => {
    if (req.user.email_verified_at) return res.json({ ok: true });
    if (!mailByAddress.take(req.user.email)) throw new HttpError(429, "Too many emails. Try again in 15 minutes.");
    await sendVerification(req.user);
    res.json({ ok: true });
  });

  // Changes the day the household's week starts on, or its delivery minimum.
  // Nothing stored moves: a week's ticks and added items are found by date
  // (see NEAR_WEEK).
  api.put("/household", (req, res) => {
    const body = parse(
      z.object({ week_starts_on: z.number().int().min(0).max(6).optional(), order_minimum: z.number().min(1).max(1000).optional() }),
      req.body,
    );
    db.prepare(
      "UPDATE households SET week_starts_on = coalesce(?, week_starts_on), order_minimum = coalesce(?, order_minimum) WHERE id = ?",
    ).run(body.week_starts_on ?? null, body.order_minimum ?? null, req.household);
    res.json({ user: publicUser(req.user) });
  });

  api.delete("/account", async (req, res) => {
    const body = parse(z.object({ password: z.string().max(200) }), req.body);
    if (!(await verifyPassword(body.password, req.user.password_hash))) throw new HttpError(401, "Wrong password.");
    transaction(db, () => {
      // Read now: the person may have changed household while the password was checked.
      // Only while the session that asked still stands: the account may have gone while the password was checked.
      const gone = db
        .prepare("DELETE FROM users WHERE id = ? AND EXISTS (SELECT 1 FROM sessions WHERE token_hash = ? AND user_id = users.id) RETURNING household_id")
        .get(req.user.id, req.sessionHash);
      if (!gone) throw new HttpError(401, "Sign in again to delete your account.");
      // Invitations sent to this address are over, and no longer hold it. The rows stay for their senders' count of the day.
      db.prepare("UPDATE invitations SET email = '', closed = 1 WHERE email = ?").run(req.user.email);
      // Calls stay counted for the household, and belong to nobody: a later account may be given this id.
      db.prepare("UPDATE ai_calls SET user_id = NULL WHERE user_id = ?").run(req.user.id);
      // A household's recipes and plans go with its last member.
      dissolveIfEmpty(gone.household_id);
    });
    res.json({ ok: true });
  });

  // ---- recipes ----

  const ingredientsOf = (recipeId) =>
    db
      .prepare("SELECT quantity, unit, name, section FROM recipe_ingredients WHERE recipe_id = ? ORDER BY position")
      .all(recipeId);

  function ownRecipe(req, id) {
    const recipe = db.prepare("SELECT * FROM recipes WHERE id = ? AND household_id = ?").get(Number(id), req.household);
    if (!recipe) throw new HttpError(404, "That recipe was not found.");
    return recipe;
  }

  const recipeJson = (recipe) => ({
    id: recipe.id,
    title: recipe.title,
    servings: recipe.servings,
    steps: recipe.steps,
    notes: recipe.notes,
    favorite: recipe.favorite === 1,
    ingredients: ingredientsOf(recipe.id),
  });

  function ingredientRows(body) {
    const rows = body.ingredients ?? parseIngredients(body.ingredients_text ?? "");
    if (rows.length > LIMITS.ingredientsPerRecipe) {
      throw new HttpError(400, `A recipe holds at most ${LIMITS.ingredientsPerRecipe} ingredients.`);
    }
    return rows.map((row) => ({ ...row, name: row.name.slice(0, 120), section: row.section ?? guessSection(row.name) }));
  }

  // Must run inside a transaction.
  function writeRecipe(household, body, rows, existingId = null) {
    let id = existingId;
    if (id == null) {
      const count = db.prepare("SELECT count(*) AS n FROM recipes WHERE household_id = ?").get(household).n;
      if (count >= LIMITS.recipes) throw new HttpError(400, `You can keep at most ${LIMITS.recipes} recipes.`);
      id = db
        .prepare("INSERT INTO recipes (household_id, title, servings, steps, notes, favorite) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
        .get(household, body.title, body.servings, body.steps, body.notes, body.favorite ? 1 : 0).id;
    } else {
      db.prepare("UPDATE recipes SET title = ?, servings = ?, steps = ?, notes = ?, favorite = ? WHERE id = ?").run(
        body.title,
        body.servings,
        body.steps,
        body.notes,
        body.favorite ? 1 : 0,
        id,
      );
      db.prepare("DELETE FROM recipe_ingredients WHERE recipe_id = ?").run(id);
    }
    const insert = db.prepare(
      "INSERT INTO recipe_ingredients (recipe_id, position, quantity, unit, name, section) VALUES (?, ?, ?, ?, ?, ?)",
    );
    rows.forEach((row, i) => insert.run(id, i, row.quantity, row.unit, row.name, row.section));
    return id;
  }

  api.get("/recipes", (req, res) => {
    const recipes = db
      .prepare("SELECT id, title, servings, favorite FROM recipes WHERE household_id = ? ORDER BY favorite DESC, title COLLATE NOCASE")
      .all(req.household);
    res.json({ recipes: recipes.map((r) => ({ ...r, favorite: r.favorite === 1 })) });
  });

  api.post("/recipes", (req, res) => {
    const body = parse(RecipeBody, req.body);
    const rows = ingredientRows(body);
    const id = transaction(db, () => writeRecipe(req.household, body, rows));
    res.status(201).json({ recipe: recipeJson(ownRecipe(req, id)) });
  });

  api.get("/recipes/:id", (req, res) => res.json({ recipe: recipeJson(ownRecipe(req, req.params.id)) }));

  api.put("/recipes/:id", (req, res) => {
    const recipe = ownRecipe(req, req.params.id);
    const body = parse(RecipeBody, req.body);
    const rows = ingredientRows(body);
    transaction(db, () => {
      writeRecipe(req.household, body, rows, recipe.id);
      // A planned meal shows its recipe's name.
      db.prepare("UPDATE plan_entries SET title = ? WHERE recipe_id = ?").run(body.title, recipe.id);
    });
    res.json({ recipe: recipeJson(ownRecipe(req, recipe.id)) });
  });

  api.delete("/recipes/:id", (req, res) => {
    const recipe = ownRecipe(req, req.params.id);
    db.prepare("DELETE FROM recipes WHERE id = ?").run(recipe.id);
    res.json({ ok: true });
  });

  // ---- the week's plan ----

  const weekStart = (req) => parse(date, req.params.start);

  const entriesBetween = (household, from, to) =>
    db
      .prepare(`SELECT ${ENTRY_COLUMNS} FROM plan_entries WHERE household_id = ? AND date BETWEEN ? AND ? ORDER BY date, id`)
      .all(household, from, to)
      .map(entryOut);

  function requireRoomOn(household, day) {
    const count = db.prepare("SELECT count(*) AS n FROM plan_entries WHERE household_id = ? AND date = ?").get(household, day).n;
    if (count >= LIMITS.entriesPerDay) throw new HttpError(400, `A day holds at most ${LIMITS.entriesPerDay} meals.`);
  }

  // Must run inside a transaction when called more than once.
  function addEntry(household, entry) {
    requireRoomOn(household, entry.date);
    return entryOut(
      db
        .prepare(
          `INSERT INTO plan_entries (household_id, date, slot, recipe_id, title, note, role, have) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${ENTRY_COLUMNS}`,
        )
        .get(household, entry.date, entry.slot, entry.recipe_id, entry.title, entry.note, entry.role ?? "main", entry.have ? 1 : 0),
    );
  }

  // Must run inside a transaction, when a meal is deleted (before it is) or
  // moved to another week. A placed suggestion lets go of the items to buy it
  // added: those not ticked off or put in an order leave the list, and the
  // rest stay as items added by hand. It reads only the marks as ordered of
  // the meal's own items, in their week as the orders route reads marks.
  function releaseItems(household, entryId) {
    const items = db.prepare("SELECT id, week_start FROM grocery_extras WHERE household_id = ? AND entry_id = ? AND checked = 0").all(household, entryId);
    const ordered = new Set();
    const marksOf = db.prepare(
      `SELECT key FROM grocery_ordered WHERE household_id = ? AND ${NEAR_WEEK}
       AND key IN (SELECT 'extra:' || id FROM grocery_extras WHERE household_id = ? AND entry_id = ?)`,
    );
    for (const week of new Set(items.map((item) => item.week_start))) {
      for (const mark of marksOf.all(household, week, week, household, entryId)) ordered.add(mark.key);
    }
    const remove = db.prepare("DELETE FROM grocery_extras WHERE id = ? AND household_id = ?");
    for (const item of items) if (!ordered.has(`extra:${item.id}`)) remove.run(item.id, household);
    db.prepare("UPDATE grocery_extras SET entry_id = NULL WHERE household_id = ? AND entry_id = ?").run(household, entryId);
  }

  // Whether moving a meal from one day to another takes it to another week,
  // as the list shows weeks: the items to buy a placed suggestion added for it
  // would not be on the list of the week it moves to (see NEAR_WEEK), or, when
  // it has none, that week is not the one it was in.
  function changesWeek(household, entryId, from, to) {
    if (from === to) return false;
    const { week_starts_on: startsOn } = db.prepare("SELECT week_starts_on FROM households WHERE id = ?").get(household);
    const week = weekStartOf(to, startsOn);
    const items = db
      .prepare(`SELECT ${NEAR_WEEK} AS listed FROM grocery_extras WHERE household_id = ? AND entry_id = ?`)
      .all(week, week, household, entryId);
    if (items.length > 0) return items.some((item) => !item.listed);
    return week !== weekStartOf(from, startsOn);
  }

  // An entry is either one of the household's recipes or a title typed in.
  function resolveEntry(req, body) {
    if (body.recipe_id != null) return { ...body, title: ownRecipe(req, body.recipe_id).title };
    if (!body.title) throw new HttpError(400, "Give the meal a name or pick a recipe.");
    return body;
  }

  api.get("/weeks/:start", (req, res) => {
    const start = weekStart(req);
    res.json({ start, entries: entriesBetween(req.household, start, addDays(start, 6)) });
  });

  // Adds a meal and, when one is given, its side: both or neither.
  api.post("/plan", (req, res) => {
    const body = parse(EntryBody.extend({ side: SideBody.optional() }), req.body);
    const { side: sideBody, ...mealBody } = body;
    const entry = resolveEntry(req, mealBody);
    const side = sideBody && resolveEntry(req, { ...mealBody, ...sideBody, note: "", role: "side", have: false });
    const added = transaction(db, () => ({
      entry: addEntry(req.household, entry),
      ...(side && { side: addEntry(req.household, side) }),
    }));
    res.status(201).json(added);
  });

  api.put("/plan/:id", (req, res) => {
    const entry = resolveEntry(req, parse(EntryBody, req.body));
    const id = Number(req.params.id);
    const updated = transaction(db, () => {
      const current = db.prepare("SELECT date FROM plan_entries WHERE id = ? AND household_id = ?").get(id, req.household);
      if (!current) throw new HttpError(404, "That meal was not found.");
      // A meal moved to another day counts against that day like a new one.
      if (current.date !== entry.date) requireRoomOn(req.household, entry.date);
      // A meal moved to another week starts on that week's list, as a copied
      // meal does: "Have it" described the week it was set for. The items to
      // buy a placed suggestion added for it stay behind, so they go.
      const away = changesWeek(req.household, id, current.date, entry.date);
      if (away) releaseItems(req.household, id);
      const have = entry.have && !away;
      return db
        .prepare(
          `UPDATE plan_entries SET date = ?, slot = ?, recipe_id = ?, title = ?, note = ?, role = ?, have = ? WHERE id = ? AND household_id = ? RETURNING ${ENTRY_COLUMNS}`,
        )
        .get(entry.date, entry.slot, entry.recipe_id, entry.title, entry.note, entry.role, have ? 1 : 0, id, req.household);
    });
    res.json({ entry: entryOut(updated) });
  });

  // Marks a meal as already had, or not, and changes nothing else about it.
  // The items to buy a placed suggestion added for it are hidden while it is
  // not (see SHOWN).
  api.put("/plan/:id/have", (req, res) => {
    const body = parse(z.object({ have: z.boolean() }), req.body);
    const updated = db
      .prepare(`UPDATE plan_entries SET have = ? WHERE id = ? AND household_id = ? RETURNING ${ENTRY_COLUMNS}`)
      .get(body.have ? 1 : 0, Number(req.params.id), req.household);
    if (!updated) throw new HttpError(404, "That meal was not found.");
    res.json({ entry: entryOut(updated) });
  });

  // Turns a typed meal into one of the household's recipes, keeping its place on the plan.
  api.put("/plan/:id/recipe", (req, res) => {
    const body = parse(z.object({ recipe_id: z.number().int().positive() }), req.body);
    const recipe = ownRecipe(req, body.recipe_id);
    const updated = db
      .prepare(`UPDATE plan_entries SET recipe_id = ?, title = ? WHERE id = ? AND household_id = ? RETURNING ${ENTRY_COLUMNS}`)
      .get(recipe.id, recipe.title, Number(req.params.id), req.household);
    if (!updated) throw new HttpError(404, "That meal was not found.");
    res.json({ entry: entryOut(updated) });
  });

  // The names typed for meals before, newest first, so they can be offered again.
  api.get("/plan/titles", (req, res) => {
    const titles = db.prepare(TITLES_SQL).all(req.household);
    res.json({ titles });
  });

  api.delete("/plan/:id", (req, res) => {
    const id = Number(req.params.id);
    transaction(db, () => {
      releaseItems(req.household, id);
      db.prepare("DELETE FROM plan_entries WHERE id = ? AND household_id = ?").run(id, req.household);
    });
    res.json({ ok: true });
  });

  // Copies another week's meals onto this one, day for day.
  api.post("/weeks/:start/copy", (req, res) => {
    const start = weekStart(req);
    const body = parse(z.object({ from: date, replace: z.boolean().default(false) }), req.body);
    if (body.from === start) throw new HttpError(400, "Pick a different week to copy from.");
    const source = entriesBetween(req.household, body.from, addDays(body.from, 6));
    const shift = daysBetween(body.from, start);
    transaction(db, () => {
      if (body.replace) {
        const replaced = db.prepare("SELECT id FROM plan_entries WHERE household_id = ? AND date BETWEEN ? AND ?").all(req.household, start, addDays(start, 6));
        for (const { id } of replaced) releaseItems(req.household, id);
        db.prepare("DELETE FROM plan_entries WHERE household_id = ? AND date BETWEEN ? AND ?").run(
          req.household,
          start,
          addDays(start, 6),
        );
      }
      // "Have it" described the week copied from, so the copy starts on the list.
      for (const entry of source) addEntry(req.household, { ...entry, date: addDays(entry.date, shift), have: false });
    });
    res.json({ start, entries: entriesBetween(req.household, start, addDays(start, 6)) });
  });

  // Saves the suggested meals the person placed on days, all or none. Each
  // becomes a planned meal, and a new recipe unless it is one the household
  // already keeps. A meal suggested from food on hand is marked as already
  // had, and the ingredients that were not on hand go on the week's grocery
  // list as added items, which name the meal they are for (see SHOWN and
  // releaseItems). A meal suggested from tastes starts from nothing on hand:
  // it is planned like any other, and its recipe's ingredients are listed.
  api.post("/plan/accept", (req, res) => {
    const place = { date, slot: z.enum(SLOTS) };
    // One of the household's recipes, with the names of its ingredients that
    // are on hand and each one's place in the recipe as it was suggested.
    const Kept = z.object({
      ...place,
      recipe_id: z.number().int().positive(),
      have: z.array(z.string().max(120)).max(LIMITS.ingredientsPerRecipe),
      have_at: z.array(z.number().int().min(0)).max(LIMITS.ingredientsPerRecipe).optional(),
    });
    const Fresh = z.object({
      ...place,
      title: text(120).min(1),
      servings: z.number().int().min(1).max(100).nullable().default(null),
      ingredients: z.array(Ingredient.extend({ on_hand: z.boolean().default(false) })).max(LIMITS.ingredientsPerRecipe),
      steps: z.array(text(1000)).max(50),
    });
    // Either kind. A meal with a recipe_id is read only as a kept recipe, any
    // other as a new meal, so a refusal names the field at fault in the kind it
    // was sent as, which a plain union does not.
    const Meal = z.unknown().transform((meal, ctx) => {
      const read = (meal?.recipe_id != null ? Kept : Fresh).safeParse(meal);
      if (read.success) return read.data;
      for (const issue of read.error.issues) ctx.addIssue({ ...issue });
      return z.NEVER;
    });
    const Accepted = z.object({
      week: date,
      // What the meals were suggested from.
      from: z.enum(["on_hand", "tastes"]).default("on_hand"),
      meals: z
        .array(Meal)
        .min(1)
        .max(LIMITS.ideasPerCall),
    });
    const { week, from, meals } = parse(Accepted, req.body);
    const days = weekDates(week);
    if (meals.some((meal) => !days.includes(meal.date))) throw new HttpError(400, "Those days are not in this week.");
    const onHand = from === "on_hand";

    const entries = transaction(db, () => {
      // What a kept recipe still needs is read from the recipe as it is now.
      const placed = meals.map((meal) => {
        const kept = "recipe_id" in meal ? ownRecipe(req, meal.recipe_id) : null;
        if (!onHand) return { meal, kept, toBuy: [] };
        if (!kept) return { meal, kept, toBuy: meal.ingredients.filter((row) => !row.on_hand) };
        return { meal, kept, toBuy: rowsToBuy(ingredientsOf(kept.id), meal.have, meal.have_at) };
      });
      const buying = placed.reduce((n, one) => n + one.toBuy.length, 0);
      if (buying > 0) {
        // Hidden items count too: they are kept, and show again.
        const extras = db
          .prepare(`SELECT count(*) AS n FROM grocery_extras WHERE household_id = ? AND ${NEAR_WEEK}`)
          .get(req.household, week, week).n;
        if (extras + buying > LIMITS.extrasPerWeek) {
          throw new HttpError(400, `A week's list holds at most ${LIMITS.extrasPerWeek} added items.`);
        }
      }
      const addExtra = db.prepare("INSERT INTO grocery_extras (household_id, week_start, name, entry_id) VALUES (?, ?, ?, ?)");
      return placed.map(({ meal, kept, toBuy }) => {
        let entry;
        if (kept) {
          entry = addEntry(req.household, { date: meal.date, slot: meal.slot, recipe_id: kept.id, title: kept.title, note: "", have: onHand });
        } else {
          const recipe = { title: meal.title, servings: meal.servings, steps: meal.steps.join("\n"), notes: "", favorite: false };
          const rows = meal.ingredients.map((row) => ({ ...row, section: row.section ?? guessSection(row.name) }));
          const recipeId = writeRecipe(req.household, recipe, rows);
          entry = addEntry(req.household, { date: meal.date, slot: meal.slot, recipe_id: recipeId, title: meal.title, note: "", have: onHand });
        }
        for (const row of toBuy) addExtra.run(req.household, week, displayLabel(row).slice(0, 120), entry.id);
        return entry;
      });
    });
    res.status(201).json({ entries });
  });

  // ---- groceries ----

  // What the week's planned meals need, one row per ingredient per meal, in
  // date order. Meals marked as already had need nothing.
  function weekRows(household, start) {
    const rows = db
      .prepare(
        `SELECT p.date, i.quantity, i.unit, i.name, i.section, r.title AS recipe_title
         FROM plan_entries p
         JOIN recipes r ON r.id = p.recipe_id
         JOIN recipe_ingredients i ON i.recipe_id = r.id
         WHERE p.household_id = ? AND p.date BETWEEN ? AND ? AND p.have = 0
         ORDER BY p.date, p.id, i.position`,
      )
      .all(household, start, addDays(start, 6));
    // A meal typed without a recipe is bought as it is named: one item,
    // labelled with the day it is for.
    const typed = db
      .prepare(
        `SELECT date, slot, title FROM plan_entries
         WHERE household_id = ? AND date BETWEEN ? AND ? AND recipe_id IS NULL AND have = 0
         ORDER BY date, id`,
      )
      .all(household, start, addDays(start, 6))
      .map((meal) => ({
        date: meal.date,
        quantity: null,
        unit: "",
        name: meal.title,
        section: guessSection(meal.title),
        recipe_title: `${weekdayName(meal.date)} ${meal.slot}`,
        typed: true,
      }));
    return [...rows, ...typed].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  }

  // The household's staples on the list of the week that starts on `start`,
  // each with the rhythm it follows that week, the one set in the latest week
  // up to it, and what was done with it that week. A staple is listed in the
  // weeks it is due, and in any week where something was done with it, which
  // keeps it there whatever its rhythm becomes and after a tick is taken off.
  function staplesOn(household, start) {
    return db
      .prepare(
        `SELECT s.id, s.name, s.section, r.every, r.week_start AS since, count(w.staple_id) AS done,
           coalesce(max(w.checked), 0) AS checked, coalesce(max(w.skipped), 0) AS skipped, coalesce(max(w.ordered), 0) AS ordered
         FROM staples s
         JOIN staple_weeks r ON r.staple_id = s.id AND r.week_start = (
           SELECT max(week_start) FROM staple_weeks
           WHERE staple_id = s.id AND every IS NOT NULL AND week_start <= date(?, '+3 days'))
         LEFT JOIN staple_weeks w ON w.staple_id = s.id AND w.${NEAR_WEEK}
         WHERE s.household_id = ? GROUP BY s.id ORDER BY s.name COLLATE NOCASE, s.id`,
      )
      .all(start, start, start, household)
      .filter((staple) => staple.done > 0 || stapleDue(staple, start));
  }

  const stapleOut = ({ id, name, section, every, checked, skipped }) => ({
    id,
    name,
    section,
    every,
    checked: checked === 1,
    skipped: skipped === 1,
  });

  // A week's list: the ingredients of its planned meals added up, the items
  // added by hand or by a placed suggestion, and its staples (see staplesOn).
  function weekList(household, start, rows = weekRows(household, start)) {
    const checked = new Set(
      db
        .prepare(`SELECT DISTINCT key FROM grocery_checks WHERE household_id = ? AND ${NEAR_WEEK}`)
        .all(household, start, start)
        .map((row) => row.key),
    );
    const extras = db
      .prepare(`SELECT id, name, checked FROM grocery_extras WHERE household_id = ? AND ${NEAR_WEEK} AND ${SHOWN} ORDER BY id`)
      .all(household, start, start);
    return {
      items: buildGroceryList(rows).map((item) => ({
        ...item,
        checked: checked.has(item.key),
      })),
      extras: extras.map((e) => ({ ...e, checked: e.checked === 1 })),
      staples: staplesOn(household, start).map(stapleOut),
    };
  }

  api.get("/weeks/:start/grocery", (req, res) => {
    const start = weekStart(req);
    res.json({ start, ...weekList(req.household, start) });
  });

  api.put("/weeks/:start/grocery/check", (req, res) => {
    const start = weekStart(req);
    const body = parse(z.object({ key: z.string().min(1).max(200), checked: z.boolean() }), req.body);
    if (body.checked) {
      transaction(db, () => {
        const ticks = db
          .prepare(`SELECT count(*) AS n FROM grocery_checks WHERE household_id = ? AND ${NEAR_WEEK}`)
          .get(req.household, start, start).n;
        if (ticks >= LIMITS.ticksPerWeek) throw new HttpError(400, `A week's list holds at most ${LIMITS.ticksPerWeek} ticked items.`);
        db.prepare("INSERT OR IGNORE INTO grocery_checks (household_id, week_start, key) VALUES (?, ?, ?)").run(req.household, start, body.key);
      });
    } else {
      db.prepare(`DELETE FROM grocery_checks WHERE household_id = ? AND ${NEAR_WEEK} AND key = ?`).run(req.household, start, start, body.key);
    }
    res.json({ ok: true });
  });

  api.post("/weeks/:start/grocery/extras", (req, res) => {
    const start = weekStart(req);
    const body = parse(z.object({ name: text(120).min(1) }), req.body);
    // Hidden items count too: they are kept, and show again.
    const count = db
      .prepare(`SELECT count(*) AS n FROM grocery_extras WHERE household_id = ? AND ${NEAR_WEEK}`)
      .get(req.household, start, start).n;
    if (count >= LIMITS.extrasPerWeek) throw new HttpError(400, `A week's list holds at most ${LIMITS.extrasPerWeek} added items.`);
    const extra = db
      .prepare("INSERT INTO grocery_extras (household_id, week_start, name) VALUES (?, ?, ?) RETURNING id, name, checked")
      .get(req.household, start, body.name);
    res.status(201).json({ extra: { ...extra, checked: false } });
  });

  api.put("/grocery/extras/:id", (req, res) => {
    const body = parse(z.object({ checked: z.boolean() }), req.body);
    db.prepare("UPDATE grocery_extras SET checked = ? WHERE id = ? AND household_id = ?").run(
      body.checked ? 1 : 0,
      Number(req.params.id),
      req.household,
    );
    res.json({ ok: true });
  });

  api.delete("/grocery/extras/:id", (req, res) => {
    const id = Number(req.params.id);
    transaction(db, () => {
      const gone = db.prepare("DELETE FROM grocery_extras WHERE id = ? AND household_id = ?").run(id, req.household);
      // Its mark as ordered goes with it, so a later item given the same id does not inherit it.
      if (gone.changes > 0) db.prepare("DELETE FROM grocery_ordered WHERE household_id = ? AND key = ?").run(req.household, `extra:${id}`);
    });
    res.json({ ok: true });
  });

  // ---- staples ----

  function ownStaple(req, id) {
    const staple = db.prepare("SELECT * FROM staples WHERE id = ? AND household_id = ?").get(Number(id), req.household);
    if (!staple) throw new HttpError(404, "That staple was not found.");
    return staple;
  }

  // Whether `start` is the first date of one of the household's weeks as they
  // start now. Rows stored when weeks started on another day are still found,
  // with NEAR_WEEK.
  function startsWeek(household, start) {
    const { week_starts_on: startsOn } = db.prepare("SELECT week_starts_on FROM households WHERE id = ?").get(household);
    return weekStartOf(start, startsOn) === start;
  }
  const NOT_A_WEEK = "That date does not start one of the household's weeks.";

  // The week on screen, for a route that records something about a staple in it.
  function stapleWeek(req) {
    const start = weekStart(req);
    if (!startsWeek(req.household, start)) throw new HttpError(400, NOT_A_WEEK);
    return start;
  }

  // Must run inside a transaction, for one of the household's staples.
  // Records, in the week that starts on `start`, whether it is ticked off,
  // skipped or put in an order, or how often it comes back from that week on,
  // in the row that week owns (see NEAR_WEEK).
  function setStapleWeek(stapleId, start, column, value) {
    const stored = value === true ? 1 : value === false ? 0 : value;
    const changed = db.prepare(`UPDATE staple_weeks SET ${column} = ? WHERE staple_id = ? AND ${NEAR_WEEK}`).run(stored, stapleId, start, start);
    if (changed.changes === 0 && stored) {
      db.prepare(`INSERT INTO staple_weeks (staple_id, week_start, ${column}) VALUES (?, ?, ?)`).run(stapleId, start, stored);
    }
  }

  // Makes an item added to the week's list a staple, every `every` weeks from
  // that week on. The item becomes the staple's line in that week, with its
  // tick and any mark as ordered. The staple is named as the item was, so the
  // price and kind remembered for the item are the staple's.
  api.post("/weeks/:start/staples", (req, res) => {
    const start = stapleWeek(req);
    const body = parse(z.object({ extra_id: z.number().int().positive(), every: Every }), req.body);
    const id = transaction(db, () => {
      const extra = db
        .prepare(`SELECT id, name, checked, week_start FROM grocery_extras WHERE id = ? AND household_id = ? AND ${NEAR_WEEK} AND ${SHOWN}`)
        .get(body.extra_id, req.household, start, start);
      if (!extra) throw new HttpError(404, "That item is not on this week's list.");
      const count = db.prepare("SELECT count(*) AS n FROM staples WHERE household_id = ?").get(req.household).n;
      if (count >= LIMITS.staples) throw new HttpError(400, `A household keeps at most ${LIMITS.staples} staples.`);
      const staple = db
        .prepare("INSERT INTO staples (household_id, name, section) VALUES (?, ?, ?) RETURNING id")
        .get(req.household, extra.name, guessSection(extra.name));
      // The item's mark is stored by a week that lists it, so within three days of its own.
      const ordered =
        db
          .prepare(`DELETE FROM grocery_ordered WHERE household_id = ? AND ${NEAR_WEEK} AND key = ? RETURNING key`)
          .all(req.household, extra.week_start, extra.week_start, `extra:${extra.id}`).length > 0;
      db.prepare("DELETE FROM grocery_extras WHERE id = ?").run(extra.id);
      db.prepare("INSERT INTO staple_weeks (staple_id, week_start, every, checked, ordered) VALUES (?, ?, ?, ?, ?)").run(
        staple.id,
        start,
        body.every,
        extra.checked,
        ordered ? 1 : 0,
      );
      return staple.id;
    });
    res.status(201).json({ staple: stapleOut(staplesOn(req.household, start).find((staple) => staple.id === id)) });
  });

  // Changes a staple from the week on screen: its section; or, in a week that
  // lists it, whether it is ticked off or skipped there, or how often it comes
  // back, which holds from that week on and leaves earlier weeks as they were.
  api.put("/weeks/:start/staples/:id", (req, res) => {
    const start = stapleWeek(req);
    const body = parse(
      z.object({ checked: z.boolean().optional(), skipped: z.boolean().optional(), every: Every.optional(), section: z.enum(SECTIONS).optional() }),
      req.body,
    );
    transaction(db, () => {
      const staple = ownStaple(req, req.params.id);
      if (body.section) db.prepare("UPDATE staples SET section = ? WHERE id = ?").run(body.section, staple.id);
      if (body.checked == null && body.skipped == null && body.every == null) return;
      const listed = staplesOn(req.household, start).find((one) => one.id === staple.id);
      if (!listed) throw new HttpError(404, "That staple is not on this week's list.");
      if (body.every != null && body.every !== listed.every) setStapleWeek(staple.id, start, "every", body.every);
      if (body.checked != null) setStapleWeek(staple.id, start, "checked", body.checked);
      if (body.skipped != null) setStapleWeek(staple.id, start, "skipped", body.skipped);
    });
    res.json({ ok: true });
  });

  // Removes a staple for good, from the week on screen. If it was ticked off
  // or put in an order that week, that week keeps it as an item added by hand,
  // ticked off or ordered as it was, as a deleted meal's items to buy are kept
  // (see releaseItems), unless the week holds as many added items as it may.
  // No other week lists it any more.
  api.delete("/weeks/:start/staples/:id", (req, res) => {
    const start = stapleWeek(req);
    transaction(db, () => {
      const staple = ownStaple(req, req.params.id);
      const week = db
        .prepare(`SELECT max(checked) AS checked, max(ordered) AS ordered FROM staple_weeks WHERE staple_id = ? AND ${NEAR_WEEK}`)
        .get(staple.id, start, start);
      if (week.checked === 1 || week.ordered === 1) {
        // Hidden items count too: they are kept, and show again.
        const added = db.prepare(`SELECT count(*) AS n FROM grocery_extras WHERE household_id = ? AND ${NEAR_WEEK}`).get(req.household, start, start).n;
        if (added < LIMITS.extrasPerWeek) {
          const extra = db
            .prepare("INSERT INTO grocery_extras (household_id, week_start, name, checked) VALUES (?, ?, ?, ?) RETURNING id")
            .get(req.household, start, staple.name, week.checked);
          if (week.ordered === 1) {
            db.prepare("INSERT OR IGNORE INTO grocery_ordered (household_id, week_start, key, meal_marks_by_day) VALUES (?, ?, ?, 1)").run(req.household, start, `extra:${extra.id}`);
          }
        }
      }
      db.prepare("DELETE FROM staples WHERE id = ?").run(staple.id);
    });
    res.json({ ok: true });
  });

  // ---- sharing a household ----

  const INVITE_DAYS = 7;
  const DAY_MS = 86_400_000;
  const HOUR_MS = 3_600_000;
  const utcDayNow = () => new Date(now()).toISOString().slice(0, 10);

  // The first is the one who has been in the household longest.
  const membersOf = (household) => db.prepare("SELECT id, email FROM users WHERE household_id = ? ORDER BY joined_at, id").all(household);

  const openInvitations = (household) =>
    db.prepare("SELECT id, email, expires_at FROM invitations WHERE household_id = ? AND closed = 0 AND expires_at > ? ORDER BY id").all(household, now());

  // An invitation holds someone's address, which is kept no longer than it is
  // needed: once it is answered, withdrawn or out of date, and a day old, so
  // that it has been counted for the day it was sent.
  function forgetOldInvitations() {
    db.prepare("DELETE FROM invitations WHERE created_at <= ? AND (closed = 1 OR expires_at <= ?)").run(now() - DAY_MS, now());
  }
  forgetOldInvitations();

  // What is kept only for a while is forgotten on a timer too, so that nothing
  // depends on someone using the site: old invitations, and the throttles' keys
  // (which include invited addresses). startTidying returns a function that
  // stops it. The timer does not keep the process alive.
  function tidy() {
    forgetOldInvitations();
    for (const throttle of [signInByEmail, authByAddress, mailByAddress]) throttle.prune();
  }
  app.startTidying = (every = HOUR_MS, repeat = setInterval, stopRepeating = clearInterval) => {
    const timer = repeat(() => {
      // An error here (a locked database, a disk error) would end the process
      // from inside a timer. Carrying on loses nothing: the next tick, and the
      // next read of a household, forget the same things.
      try {
        tidy();
      } catch (err) {
        console.error("tidy failed:", err.message);
      }
    }, every);
    timer.unref?.();
    return () => stopRepeating(timer);
  };

  // A mark as ordered for the whole week has the key `name|`, which a typed meal
  // and a recipe's ingredient of that name shared before typed meals were ordered
  // by the day. Of the marks stored before then (meal_marks_by_day is 0), one is
  // a typed meal's when the household plans a typed meal of that name in the
  // mark's week and no recipe planned there lists it; it is removed, and any
  // other mark stays. The mark's week is the seven days from its date, together
  // with the week that now shows it if the day weeks start on has changed.
  //
  // Each call looks at one household's marks of one week, and returns false when
  // none is left. It goes on from the week it looked at last, so successive calls
  // read the table once, and a week that fails is not picked again until the
  // next start.
  let lookedAt = [0, ""];
  function removeOldMealMarks() {
    return transaction(db, () => {
      const next = db
        .prepare(
          `SELECT household_id, week_start FROM grocery_ordered
           WHERE (household_id, week_start) > (?, ?) AND meal_marks_by_day = 0
           ORDER BY household_id, week_start LIMIT 1`,
        )
        .get(...lookedAt);
      if (!next) return false;
      const { household_id: household, week_start: start } = next;
      lookedAt = [household, start];
      const marks = db
        .prepare(
          `SELECT m.key, h.week_starts_on FROM grocery_ordered m JOIN households h ON h.id = m.household_id
           WHERE m.household_id = ? AND m.week_start = ? AND m.meal_marks_by_day = 0 AND m.key LIKE '%|'`,
        )
        .all(household, start);
      if (marks.length > 0) {
        const shown = weekStartOf(addDays(start, 3), marks[0].week_starts_on);
        const [from, last] = [start, shown].sort();
        const range = [household, from, addDays(last, 6)];
        const typed = new Set(
          db
            .prepare("SELECT title FROM plan_entries WHERE household_id = ? AND date BETWEEN ? AND ? AND recipe_id IS NULL")
            .all(...range)
            .map((meal) => groceryKey(meal.title, "")),
        );
        const listed = new Set(
          db
            .prepare(
              `SELECT i.name, i.unit FROM plan_entries p
               JOIN recipes r ON r.id = p.recipe_id
               JOIN recipe_ingredients i ON i.recipe_id = r.id
               WHERE p.household_id = ? AND p.date BETWEEN ? AND ?`,
            )
            .all(...range)
            .map((row) => groceryKey(row.name, row.unit)),
        );
        const remove = db.prepare("DELETE FROM grocery_ordered WHERE household_id = ? AND week_start = ? AND key = ?");
        for (const { key } of marks) {
          if (typed.has(key) && !listed.has(key)) remove.run(household, start, key);
        }
      }
      db.prepare("UPDATE grocery_ordered SET meal_marks_by_day = 1 WHERE household_id = ? AND week_start = ? AND meal_marks_by_day = 0").run(household, start);
      return true;
    });
  }
  // Reachable so that a test can take it one week at a time.
  app.removeOldMealMarks = removeOldMealMarks;

  // Takes those weeks one at a time on a timer, and stops the timer when none is
  // left. Returns a function that stops it sooner. The timer does not keep the
  // process alive.
  app.startRemovingOldMealMarks = (every = 250, repeat = setInterval, stopRepeating = clearInterval) => {
    const timer = repeat(() => {
      try {
        if (!removeOldMealMarks()) stopRepeating(timer);
      } catch (err) {
        console.error("removing old meal marks failed:", err.message);
      }
    }, every);
    timer.unref?.();
    return () => stopRepeating(timer);
  };

  function invitationFor(token) {
    const row = db
      .prepare("SELECT * FROM invitations WHERE token_hash = ? AND closed = 0 AND expires_at > ?")
      .get(hashToken(String(token)), now());
    if (!row) throw new HttpError(400, "That invitation has expired or was withdrawn.");
    return row;
  }

  // Must run inside a transaction. Deletes a household if nobody is in it. Its
  // Claude calls of today stay counted: each goes to the household the person
  // who made it is in now.
  function dissolveIfEmpty(household) {
    if (db.prepare("SELECT 1 FROM users WHERE household_id = ?").get(household)) return;
    db.prepare(
      "UPDATE ai_calls SET household_id = (SELECT household_id FROM users WHERE users.id = ai_calls.user_id) WHERE household_id = ? AND utc_day = ? AND user_id IN (SELECT id FROM users)",
    ).run(household, utcDayNow());
    db.prepare("DELETE FROM households WHERE id = ?").run(household);
  }

  // Must run inside a transaction. Moves a person to another household. The
  // invitations they sent, now closed, stay theirs, so the day's count of them
  // does.
  function rehome(user, household, joinedAt) {
    const old = user.household_id;
    db.prepare("UPDATE invitations SET closed = 1, household_id = ? WHERE invited_by = ?").run(household, user.id);
    db.prepare("UPDATE users SET household_id = ?, joined_at = ? WHERE id = ?").run(household, joinedAt, user.id);
    dissolveIfEmpty(old);
  }

  // Must run inside a transaction. Puts the person in a household of their
  // own, with the settings of the one they leave.
  function moveOut(user) {
    const fresh = db
      .prepare("INSERT INTO households (week_starts_on, order_minimum) SELECT week_starts_on, order_minimum FROM households WHERE id = ? RETURNING id")
      .get(user.household_id).id;
    rehome(user, fresh, 0);
  }

  api.get("/household", (req, res) => {
    forgetOldInvitations();
    const members = membersOf(req.household);
    res.json({
      members: members.map((member, i) => ({ id: member.id, email: member.email, first: i === 0, me: member.id === req.user.id })),
      invitations: openInvitations(req.household),
      can_remove: members[0].id === req.user.id,
    });
  });

  api.post("/household/invitations", async (req, res) => {
    const body = parse(z.object({ email }), req.body);
    if (!req.user.email_verified_at) throw new HttpError(403, "Confirm your email address before inviting someone.");
    const token = newToken();
    transaction(db, () => {
      const members = membersOf(req.household);
      if (members.some((member) => member.email === body.email)) throw new HttpError(400, "That person already shares this household.");
      // Asking again replaces the earlier invitation to the same address.
      db.prepare("UPDATE invitations SET closed = 1 WHERE household_id = ? AND email = ?").run(req.household, body.email);
      if (members.length + openInvitations(req.household).length >= LIMITS.members) {
        throw new HttpError(400, `A household is shared by at most ${LIMITS.members} people.`);
      }
      forgetOldInvitations();
      const recent = db.prepare("SELECT count(*) AS n FROM invitations WHERE invited_by = ? AND created_at > ?").get(req.user.id, now() - DAY_MS).n;
      if (recent >= LIMITS.invitationsPerDay) throw new HttpError(429, `You can send ${LIMITS.invitationsPerDay} invitations a day. Try again tomorrow.`);
      // Counted last, so that an invitation refused above uses up nobody's emails.
      if (!mailByAddress.take(body.email)) throw new HttpError(429, "Too many emails to that address. Try again in 15 minutes.");
      db.prepare("INSERT INTO invitations (token_hash, household_id, invited_by, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        hashToken(token),
        req.household,
        req.user.id,
        body.email,
        now(),
        now() + INVITE_DAYS * DAY_MS,
      );
    });
    try {
      await mailer.send({
        to: body.email,
        subject: "An invitation to share a meal plan on PlannedPlates",
        text: `${req.user.email} invited you to share their meal plan, recipes and grocery list on PlannedPlates:\n\n${publicUrl}/invite?token=${token}\n\nThe link works for ${INVITE_DAYS} days. If you do not know this person, ignore this email.`,
      });
    } catch (err) {
      console.error("email not sent:", err.message);
      db.prepare("UPDATE invitations SET closed = 1 WHERE token_hash = ?").run(hashToken(token));
      throw new HttpError(502, "The invitation could not be sent. Try again.");
    }
    res.status(201).json({ ok: true });
  });

  api.delete("/household/invitations/:id", (req, res) => {
    db.prepare("UPDATE invitations SET closed = 1 WHERE id = ? AND household_id = ?").run(Number(req.params.id), req.household);
    res.json({ ok: true });
  });

  // What the person holding an invitation is shown before they answer it.
  // The token travels in the body, as the other email links' tokens do.
  api.post("/invitations/show", (req, res) => {
    const invitation = invitationFor(req.body?.token);
    const count = (table) => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE household_id = ?`).get(req.household).n;
    res.json({
      from: db.prepare("SELECT email FROM users WHERE id = ?").get(invitation.invited_by).email,
      email: invitation.email,
      // An invitation is for the address it was sent to.
      for_me: invitation.email === req.user.email,
      already: invitation.household_id === req.household,
      // What stays behind on joining.
      leaving: { recipes: count("recipes"), meals: count("plan_entries"), others: membersOf(req.household).length - 1 },
    });
  });

  api.post("/invitations/accept", (req, res) => {
    transaction(db, () => {
      const invitation = invitationFor(req.body?.token);
      if (invitation.email !== req.user.email) {
        throw new HttpError(403, `That invitation was sent to ${invitation.email}. Sign in with that address to accept it.`);
      }
      db.prepare("UPDATE invitations SET closed = 1 WHERE id = ?").run(invitation.id);
      if (invitation.household_id === req.household) return;
      if (membersOf(invitation.household_id).length >= LIMITS.members) throw new HttpError(400, `A household is shared by at most ${LIMITS.members} people.`);
      rehome(req.user, invitation.household_id, now());
      // The link reached them at this address, which confirms it.
      db.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?").run(req.user.id);
    });
    res.json({ user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id)) });
  });

  api.post("/household/leave", (req, res) => {
    transaction(db, () => {
      if (membersOf(req.household).length < 2) throw new HttpError(400, "There is nobody else in this household to leave.");
      moveOut(req.user);
    });
    res.json({ user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id)) });
  });

  api.delete("/household/members/:id", (req, res) => {
    transaction(db, () => {
      const members = membersOf(req.household);
      if (members[0].id !== req.user.id) throw new HttpError(403, "Only the person who has been in this household longest can remove someone.");
      const member = db.prepare("SELECT * FROM users WHERE id = ? AND household_id = ?").get(Number(req.params.id), req.household);
      if (!member || member.id === req.user.id) throw new HttpError(404, "That person does not share this household.");
      moveOut(member);
    });
    res.json({ ok: true });
  });

  // ---- Claude calls ----

  // A call is counted before it is made, so calls made at the same moment
  // cannot all slip under the cap. Each purpose has its own cap for the UTC
  // day, which holds for the household and for the person: someone who changes
  // household has made the calls they made.
  function countAiCall(user, purpose, cap, refusal) {
    const utcDay = utcDayNow();
    return transaction(db, () => {
      const byHousehold = db
        .prepare("SELECT count(*) AS n FROM ai_calls WHERE household_id = ? AND utc_day = ? AND purpose = ?")
        .get(user.household_id, utcDay, purpose).n;
      const byPerson = db.prepare("SELECT count(*) AS n FROM ai_calls WHERE user_id = ? AND utc_day = ? AND purpose = ?").get(user.id, utcDay, purpose).n;
      if (Math.max(byHousehold, byPerson) >= cap) throw new HttpError(429, refusal);
      return db
        .prepare("INSERT INTO ai_calls (household_id, user_id, utc_day, purpose) VALUES (?, ?, ?, ?) RETURNING id, user_id")
        .get(user.household_id, user.id, utcDay, purpose);
    });
  }

  // Written to the call as it was counted. Call ids are never reused, so the id
  // alone names it, also when its maker has since deleted their account. A failure
  // to write goes to the log and does not replace the answer the person is owed.
  function recordUsage(call, usage) {
    try {
      db.prepare("UPDATE ai_calls SET input_tokens = ?, output_tokens = ? WHERE id = ?").run(usage.input_tokens, usage.output_tokens, call.id);
    } catch (writeErr) {
      console.error("usage not recorded:", writeErr);
    }
  }

  // What a call that was made but gave no answer is answered with. The tokens it
  // used are recorded first.
  function unansweredCall(call, err) {
    if (err.usage) recordUsage(call, err.usage);
    return new HttpError(502, err.message);
  }

  // The household's saved recipes that use something on hand, the best
  // matches first, as many as one call is told about. The search reads the
  // names of a fixed number of ingredient rows, newest recipes first, so its
  // cost does not grow with the library. A recipe with no ingredients goes by
  // its title.
  //
  // One row more is read than is searched: it belongs to the first recipe that
  // was not read whole, which is left out, because the share of it that is on
  // hand is not known.
  function savedUsing(req, onHand) {
    const rows = db
      .prepare(
        `SELECT r.id, r.title, i.name
         FROM recipes r LEFT JOIN recipe_ingredients i ON i.recipe_id = r.id
         WHERE r.household_id = ? ORDER BY r.id DESC LIMIT ?`,
      )
      .all(req.household, LIMITS.ingredientsLookedBack + 1);
    const library = new Map();
    for (const { id, title, name } of rows) {
      if (!library.has(id)) library.set(id, { id, title, names: [] });
      if (name != null) library.get(id).names.push(name);
    }
    if (rows.length > LIMITS.ingredientsLookedBack) library.delete(rows.at(-1).id);
    const ids = recipesUsing(onHand, [...library.values()]).slice(0, LIMITS.savedRecipesRead);
    // Read one at a time, so that none is read once enough of them fit.
    function* ranked() {
      for (const id of ids) {
        const { title, servings } = ownRecipe(req, id);
        yield { id, title, servings, ingredients: ingredientsOf(id) };
      }
    }
    return recipesThatFit(ranked(), LIMITS.savedRecipeChars, LIMITS.savedRecipesPerCall);
  }

  // Suggestions as the person sees them, the household's own recipes first.
  // One that is a saved recipe, named by its place in the list the call was
  // given, is shown as the household saved it: the answer adds only which of
  // its ingredients are not on hand.
  function ideasOut(ideas, saved) {
    const own = new Map();
    const fresh = [];
    for (const { saved: number, missing, ...idea } of ideas) {
      if (number == null) {
        fresh.push({ recipe_id: null, ...idea });
        continue;
      }
      const recipe = saved[number - 1];
      if (!recipe || own.has(recipe.id)) continue;
      own.set(recipe.id, {
        recipe_id: recipe.id,
        title: recipe.title,
        servings: recipe.servings,
        ingredients: recipe.ingredients.map((row, i) => ({ ...row, on_hand: !missing.includes(i + 1) })),
        steps: [],
      });
    }
    return [...own.values(), ...fresh];
  }

  // Both ways of suggesting meals share one daily cap.
  const countSuggestion = (user) =>
    countAiCall(user, "suggest", LIMITS.aiCallsPerDay, `You have used today's ${LIMITS.aiCallsPerDay} meal suggestions. More tomorrow.`);

  function requireSuggestions(req) {
    if (!suggest) throw new HttpError(503, "Meal suggestions are not set up on this server.");
    if (!req.user.email_verified_at) throw new HttpError(403, "Confirm your email address to use meal suggestions.");
  }

  api.post("/weeks/:start/suggest", async (req, res) => {
    const start = weekStart(req);
    const body = parse(z.object({ on_hand: text(2000).min(1) }), req.body);
    requireSuggestions(req);

    const call = countSuggestion(req.user);

    const planned = entriesBetween(req.household, start, addDays(start, 6));
    const favorites = db
      .prepare("SELECT title FROM recipes WHERE household_id = ? AND favorite = 1 ORDER BY id DESC LIMIT 30")
      .all(req.household)
      .map((r) => r.title);
    const saved = savedUsing(req, body.on_hand);
    try {
      const { ideas, usage } = await suggest({ onHand: body.on_hand, planned, favorites, saved, most: LIMITS.ideasPerCall });
      recordUsage(call, usage);
      res.json({ ideas: ideasOut(ideas, saved) });
    } catch (err) {
      if (err instanceof AiError) throw unansweredCall(call, err);
      throw err;
    }
  });

  // Dinners suggested from a line of tastes the person typed, at most one for
  // each dinner the week has open from `today`, the device's date: a day with
  // no main dish planned for dinner. The call is told the tastes and the
  // week's planned dinners, so as not to repeat them, and nothing else.
  api.post("/weeks/:start/suggest/dinners", async (req, res) => {
    const start = weekStart(req);
    const body = parse(z.object({ tastes: text(300).min(1), today: date }), req.body);
    requireSuggestions(req);

    const planned = entriesBetween(req.household, start, addDays(start, 6)).filter((meal) => meal.slot === "dinner" && meal.role === "main");
    const open = weekDates(start).filter((day) => day >= body.today && !planned.some((meal) => meal.date === day));
    if (open.length === 0) throw new HttpError(400, "Every dinner left in this week is planned.");
    const most = Math.min(open.length, LIMITS.ideasPerCall);

    const call = countSuggestion(req.user);
    try {
      const { ideas, usage } = await suggest({ tastes: body.tastes, planned, most });
      recordUsage(call, usage);
      res.json({ ideas: ideasOut(ideas, []).slice(0, most) });
    } catch (err) {
      if (err instanceof AiError) throw unansweredCall(call, err);
      throw err;
    }
  });

  // ---- orders ----

  // The week's list as lines to order: what is not ticked off as got, each
  // with the price and kind the household has for it.
  //
  // Food that does not keep (FRESH), and a meal typed without a recipe, is a
  // line for each day it is needed, so it can be ordered close to that day;
  // everything else is bought once for the week, on the first day it is needed.
  // `placed` holds the keys already put in an order. With `ticked`, the lines
  // ticked off as got are kept too, each with `checked`.
  //
  // A typed meal is a need of its own: a mark on a recipe's line bought once for
  // the week does not hold it, and its mark holds no such line. An added item
  // has no day and is taken as bought for the week, so one in an order holds the
  // typed meals of its name. A typed meal's line is keyed `meal:`, so that a
  // mark says it was one, unless it is fresh food a recipe shares that day.
  function orderLines(household, start, placed = new Set(), { ticked = false } = {}) {
    const rows = weekRows(household, start);
    // Each row's key is worked out here, once, for every list built from it below.
    for (const row of rows) row.key = groceryKey(row.name, row.unit);
    const list = weekList(household, start, rows);
    const checked = new Set(list.items.filter((item) => item.checked).map((item) => item.key));
    const fresh = rows.filter((row) => FRESH.includes(row.section));
    const meals = rows.filter((row) => row.typed && !FRESH.includes(row.section));
    const byDay = (some) =>
      weekDates(start).flatMap((day) =>
        buildGroceryList(some.filter((row) => row.date === day)).map((item) => ({ ...item, checked: checked.has(item.key) })),
      );
    const perWeek = buildGroceryList(rows.filter((row) => !row.typed && !FRESH.includes(row.section))).map((item) => ({ ...item, checked: checked.has(item.key) }));
    // The fresh lines a recipe has a part in, by name, unit and day. The rest are typed meals' alone.
    const fromRecipes = new Set(fresh.filter((row) => !row.typed).map((row) => `${row.key}@${row.date}`));
    const facts = new Map(
      db.prepare("SELECT name, price, price_by, kind, kind_by FROM item_facts WHERE household_id = ?").all(household).map((f) => [f.name, f]),
    );
    const line = (key, group, item, day) => {
      const named = factKey(item.name);
      const fact = facts.get(named);
      return {
        key,
        keys: [key],
        group,
        fact: named,
        name: item.name,
        quantity: item.quantity ?? null,
        unit: item.unit ?? "",
        day,
        checked: item.checked,
        price: fact?.price ?? null,
        price_set: fact?.price_by === "person",
        // Until it is known otherwise an item is food, ordered for the day it is needed.
        kind: fact?.kind ?? "food",
        known: fact != null && fact.price != null && fact.kind != null,
      };
    };
    const once = [
      ...perWeek.map((item) => line(item.key, item.key, item, item.day)),
      ...list.extras.map((extra) => ({ ...line(`extra:${extra.id}`, `extra:${extra.id}`, extra, null), added: true })),
      // A staple is bought as an item added by hand is, unless skipped this week.
      ...list.staples
        .filter((staple) => !staple.skipped)
        .map((staple) => ({ ...line(`staple:${staple.id}`, `staple:${staple.id}`, staple, null), added: true })),
    ];
    // What is bought once for the week is bought with the first day any line of
    // that name still to order needs it, in whatever unit: flour by the cup on
    // Monday and by the spoon on Saturday is one bag, in Monday's order. A line
    // ticked off as got or already put in an order does not decide the day. An
    // added item or a staple belongs to no day, which puts the name in the first order.
    const waiting = (item) => !item.checked && !placed.has(item.key);
    const firstDay = new Map();
    for (const item of once.filter(waiting)) {
      const known = firstDay.get(item.fact);
      firstDay.set(item.fact, known === undefined ? item.day : known == null || item.day == null ? null : known < item.day ? known : item.day);
    }
    return [
      ...byDay(fresh).map((item) => {
        const dayKey = `${item.key}@${item.day}`;
        const typedOnly = !fromRecipes.has(dayKey);
        // A mark already on either key stays the line's.
        const key = placed.has(`meal:${dayKey}`) || (typedOnly && !placed.has(dayKey)) ? `meal:${dayKey}` : dayKey;
        return { ...line(key, item.key, item, item.day), fresh: true, ...(typedOnly && { heldBy: ["extra"] }) };
      }),
      // A staple in an order holds these too: it is bought as an added item is.
      ...byDay(meals).map((item) => ({ ...line(`meal:${item.key}@${item.day}`, `meal:${item.key}`, item, item.day), heldBy: ["extra", "staple"] })),
      ...once.map((item) => (waiting(item) ? { ...item, day: firstDay.get(item.fact) } : item)),
    ].filter((item) => ticked || !item.checked);
  }

  // The keys of the week's list already put in an order. A staple's mark is
  // kept with the staple (see staple_weeks), any other line's in grocery_ordered.
  function placedKeys(household, start) {
    return new Set([
      ...db
        .prepare(`SELECT DISTINCT key FROM grocery_ordered WHERE household_id = ? AND ${NEAR_WEEK}`)
        .all(household, start, start)
        .map((row) => row.key),
      ...staplesOn(household, start)
        .filter((staple) => staple.ordered === 1)
        .map((staple) => `staple:${staple.id}`),
    ]);
  }

  // The name a mark's key holds, for a line's key; null for an added item's or a staple's.
  const nameInKey = (key) => {
    const cut = key.indexOf("|");
    return cut >= 0 ? key.slice(0, cut).replace(/^meal:/, "").slice(0, 120) : null;
  };

  // What the week's marks as ordered hold: each name, with the days it is held
  // for as fresh food, and "extra" or "staple" where an added item or a staple
  // holds it. Typed meals' `meal:` marks are apart, in `byMeals`: they hold
  // fresh food for their day and nothing bought once for the week. It is read
  // from the marks, not the lines, so ticking a
  // line off as got or marking its meal as had afterwards changes nothing, and
  // an added item hidden from the list (see SHOWN) still holds its name. A
  // line's key is its name as `groceryKey` writes it, `|` and its unit, then
  // `@` and the day for fresh food, all after `meal:` for a typed meal (see
  // orderLines); an added item's key is `extra:` and its id, and a staple's
  // `staple:` and its id.
  function boughtBy(household, start, placed, named = itemNames(household, start)) {
    const bought = new Map();
    const byMeals = new Map();
    for (const key of placed) {
      const into = key.startsWith("meal:") ? byMeals : bought;
      const name = named.has(key) ? factKey(named.get(key)) : nameInKey(key);
      if (name == null) continue;
      if (!into.has(name)) into.set(name, new Set());
      const day = /@(\d{4}-\d{2}-\d{2})$/.exec(key);
      if (day) into.get(name).add(day[1]);
      const by = /^(extra|staple):/.exec(key);
      if (by) into.get(name).add(by[1]);
    }
    return { bought, byMeals };
  }

  // The names of the week's added items and of the household's staples, by
  // the key each is marked as ordered by.
  function itemNames(household, start) {
    return new Map([
      ...db
        .prepare(`SELECT id, name FROM grocery_extras WHERE household_id = ? AND ${NEAR_WEEK}`)
        .all(household, start, start)
        .map((extra) => [`extra:${extra.id}`, extra.name]),
      ...db
        .prepare("SELECT id, name FROM staples WHERE household_id = ?")
        .all(household)
        .map((staple) => [`staple:${staple.id}`, staple.name]),
    ]);
  }

  // The week's marks as ordered that no line of the list stands for (its meal
  // deleted, moved or marked as had, an added item hidden, a staple skipped),
  // so that they can be taken off. A mark that holds no name is left out. One
  // row for each name the marks hold, with no amount, and with the price and
  // kind the household has for that name.
  function unlistedMarks(household, placed, listed, named) {
    const facts = new Map(
      db.prepare("SELECT name, price, price_by, kind FROM item_facts WHERE household_id = ?").all(household).map((f) => [f.name, f]),
    );
    const rows = new Map();
    for (const key of placed) {
      if (listed.has(key)) continue;
      const name = named.has(key) ? named.get(key) : nameInKey(key);
      if (name == null) continue;
      const fact = factKey(name);
      const known = rows.get(fact);
      if (known) {
        known.keys.push(key);
        continue;
      }
      const remembered = facts.get(fact);
      rows.set(fact, {
        key,
        keys: [key],
        name,
        quantity: null,
        unit: "",
        day: null,
        price: remembered?.price ?? null,
        price_set: remembered?.price_by === "person",
        kind: remembered?.kind ?? "food",
      });
    }
    return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // A line as the client is sent it.
  const labelled = (item) => ({
    key: item.key,
    keys: item.keys,
    name: item.name,
    label: displayLabel(item),
    day: item.day,
    price: item.price,
    price_set: item.price_set,
    kind: item.kind,
    covered: item.covered === true,
  });

  api.get("/weeks/:start/orders", (req, res) => {
    const start = weekStart(req);
    const placed = placedKeys(req.household, start);
    const named = itemNames(req.household, start);
    // The lines ticked off as got are only for the ordered list: they are not ordered again.
    const all = orderLines(req.household, start, placed, { ticked: true });
    const lines = all.filter((item) => !item.checked);
    const { order_minimum: minimum } = db.prepare("SELECT order_minimum FROM households WHERE id = ?").get(req.household);
    const orders = buildOrders({
      days: weekDates(start),
      items: lines.filter((item) => !placed.has(item.key)),
      ...boughtBy(req.household, start, placed, named),
      minimum,
      target: minimum + LIMITS.orderMargin,
    });
    res.json({
      start,
      minimum,
      orders: orders.map((order) => ({ ...order, items: order.items.map(labelled) })),
      // Every mark that holds a name, whether its line is listed, ticked off or gone,
      // so that "Move these back" takes them all off.
      ordered: [
        ...mergeLines(all.filter((item) => placed.has(item.key))),
        ...unlistedMarks(req.household, placed, new Set(all.map((item) => item.key)), named),
      ].map(labelled),
      // How many different things have no price or kind yet.
      unknown: new Set(lines.filter((item) => !item.known).map((item) => item.fact)).size,
    });
  });

  // Marks items of the week's list as put in an order, or takes the mark off.
  api.put("/weeks/:start/orders/placed", (req, res) => {
    const start = weekStart(req);
    const body = parse(z.object({ keys: z.array(z.string().min(1).max(200)).min(1).max(LIMITS.ticksPerWeek), placed: z.boolean() }), req.body);
    transaction(db, () => {
      // A staple's mark is kept with the staple, against one of the household's
      // weeks as they start now (see stapleWeek); any other line's in grocery_ordered.
      const stapleOf = (key) => {
        const id = /^staple:(\d+)$/.exec(key)?.[1];
        const staple = id && db.prepare("SELECT id FROM staples WHERE id = ? AND household_id = ?").get(Number(id), req.household);
        if (staple && !startsWeek(req.household, start)) throw new HttpError(400, NOT_A_WEEK);
        return staple;
      };
      if (!body.placed) {
        const remove = db.prepare(`DELETE FROM grocery_ordered WHERE household_id = ? AND ${NEAR_WEEK} AND key = ?`);
        for (const key of body.keys) {
          const staple = stapleOf(key);
          if (staple) setStapleWeek(staple.id, start, "ordered", false);
          else remove.run(req.household, start, start, key);
        }
        return;
      }
      // Only what is on the week's list can be marked.
      const onList = new Set(orderLines(req.household, start).map((item) => item.key));
      const add = db.prepare("INSERT OR IGNORE INTO grocery_ordered (household_id, week_start, key, meal_marks_by_day) VALUES (?, ?, ?, 1)");
      for (const key of body.keys.filter((key) => onList.has(key))) {
        const staple = stapleOf(key);
        if (staple) setStapleWeek(staple.id, start, "ordered", true);
        else add.run(req.household, start, key);
      }
      const marks = db
        .prepare(`SELECT count(*) AS n FROM grocery_ordered WHERE household_id = ? AND ${NEAR_WEEK}`)
        .get(req.household, start, start).n;
      if (marks > LIMITS.ticksPerWeek) throw new HttpError(400, `A week's list holds at most ${LIMITS.ticksPerWeek} ordered items.`);
    });
    res.json({ ok: true });
  });

  // Must run inside a transaction: the count and the write belong together.
  // Returns false when the household already remembers as many items as it may.
  function saveFact(household, name, change) {
    const key = factKey(name);
    const known = db.prepare("SELECT 1 FROM item_facts WHERE household_id = ? AND name = ?").get(household, key);
    if (!known) {
      const count = db.prepare("SELECT count(*) AS n FROM item_facts WHERE household_id = ?").get(household).n;
      if (count >= LIMITS.itemFacts) return false;
      db.prepare("INSERT INTO item_facts (household_id, name) VALUES (?, ?)").run(household, key);
    }
    // What the person set is never replaced by an estimate.
    for (const column of ["price", "kind"]) {
      if (change[column] == null) continue;
      const guard = change.by === "estimate" ? ` AND ${column}_by = 'estimate'` : "";
      db.prepare(`UPDATE item_facts SET ${column} = ?, ${column}_by = ? WHERE household_id = ? AND name = ?${guard}`).run(
        change[column],
        change.by,
        household,
        key,
      );
    }
    return true;
  }

  // The person's own price or kind for an item, kept from then on.
  api.put("/items/fact", (req, res) => {
    const body = parse(
      z.object({
        name: text(120).min(1),
        price: z.number().positive().max(1000).optional(),
        kind: z.enum(["food", "household"]).optional(),
      }),
      req.body,
    );
    const saved = transaction(db, () => saveFact(req.household, body.name, { price: body.price, kind: body.kind, by: "person" }));
    if (!saved) throw new HttpError(400, `Prices are remembered for at most ${LIMITS.itemFacts} items.`);
    res.json({ ok: true });
  });

  // Asks for a price and a kind for the items of the week's list that have
  // none yet, and remembers the answers.
  api.post("/weeks/:start/orders/estimate", async (req, res) => {
    const start = weekStart(req);
    if (!price) throw new HttpError(503, "Price estimates are not set up on this server.");
    if (!req.user.email_verified_at) throw new HttpError(403, "Confirm your email address to estimate prices.");
    const unknown = new Map();
    for (const item of orderLines(req.household, start)) {
      if (!item.known && !unknown.has(item.fact)) unknown.set(item.fact, ingredientLabel(item));
    }
    const asked = [...unknown].slice(0, LIMITS.itemsPerPriceCall);
    if (asked.length === 0) return res.json({ estimated: 0 });

    const call = countAiCall(req.user, "price", LIMITS.priceCallsPerDay, `You have used today's ${LIMITS.priceCallsPerDay} price estimates. More tomorrow.`);
    try {
      const { items, usage } = await price({ items: asked.map(([, label]) => label) });
      recordUsage(call, usage);
      // Saved as far as the household's limit allows; the rest stay unknown.
      const saved = transaction(db, () => {
        // The answer is for the household that asked; the person may have left it while waiting.
        const still = db
          .prepare("SELECT 1 FROM users JOIN sessions ON sessions.user_id = users.id WHERE users.id = ? AND household_id = ? AND token_hash = ?")
          .get(req.user.id, req.household, req.sessionHash);
        if (!still) return [];
        return asked.filter(([name], i) => items[i] && saveFact(req.household, name, { price: items[i].price, kind: items[i].kind, by: "estimate" }));
      });
      res.json({ estimated: saved.length });
    } catch (err) {
      if (err instanceof AiError) throw unansweredCall(call, err);
      throw err;
    }
  });

  api.use((req, res) => res.status(404).json({ error: "Not found." }));

  app.use("/api", api);

  // The website is the exported Expo app: one page that routes in the browser.
  if (webDir && existsSync(join(webDir, "index.html"))) {
    app.use(express.static(webDir, { maxAge: "1h", index: false }));
    app.get("/{*path}", (req, res) => {
      // A file that is not there is missing, not a screen of the app.
      if (/\.[a-z0-9]{2,5}$/i.test(req.path)) return res.status(404).type("text").send("Not found.");
      res.set("Cache-Control", "no-cache");
      res.sendFile("index.html", { root: webDir });
    });
  }

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err.type === "entity.too.large") return res.status(413).json({ error: "That is too much to save at once." });
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "The request was not valid JSON." });
    console.error(err);
    res.status(500).json({ error: "Something went wrong. Try again." });
  });

  return app;
}
