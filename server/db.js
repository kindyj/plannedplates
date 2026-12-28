import { DatabaseSync } from "node:sqlite";
import { addDays, weekStartOf } from "./dates.js";
import { groceryKey } from "./ingredients.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS households (
  id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  email_verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invitations (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  invited_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  -- 1 once it is accepted or withdrawn, when a newer invitation to the same
  -- address replaces it, when its email could not be sent, when the person who
  -- sent it changes household, or when an account is deleted that had its
  -- address (its email is then emptied). The row is deleted a day after it
  -- was sent once it is closed or out of date; until then it counts as one of
  -- the sender's invitations of the day, and it moves with the sender when
  -- they change household.
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS users_household ON users(household_id);
CREATE INDEX IF NOT EXISTS invitations_household ON invitations(household_id);
CREATE INDEX IF NOT EXISTS invitations_sender ON invitations(invited_by, created_at);
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('verify', 'reset')),
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS recipes (
  id INTEGER PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  servings INTEGER,
  steps TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  favorite INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS recipes_household ON recipes(household_id);

CREATE TABLE IF NOT EXISTS recipe_ingredients (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  quantity REAL,
  unit TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  section TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ingredients_recipe ON recipe_ingredients(recipe_id);

CREATE TABLE IF NOT EXISTS plan_entries (
  id INTEGER PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  slot TEXT NOT NULL CHECK (slot IN ('breakfast', 'lunch', 'dinner', 'snack')),
  recipe_id INTEGER REFERENCES recipes(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS plan_household_date ON plan_entries(household_id, date);
CREATE INDEX IF NOT EXISTS plan_household_recipe ON plan_entries(household_id, recipe_id);
CREATE INDEX IF NOT EXISTS plan_recipe ON plan_entries(recipe_id);

CREATE TABLE IF NOT EXISTS grocery_checks (
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (household_id, week_start, key)
);

CREATE TABLE IF NOT EXISTS grocery_extras (
  id INTEGER PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  name TEXT NOT NULL,
  checked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS extras_household_week ON grocery_extras(household_id, week_start);

-- AUTOINCREMENT: a call's id is never given to a later call, even after the
-- call's row is deleted.
CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  utc_day TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ai_calls_household_day ON ai_calls(household_id, utc_day);

-- What a household knows about an item it buys: a price and whether it is
-- food. Each is an estimate until the person sets it.
CREATE TABLE IF NOT EXISTS item_facts (
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price REAL,
  price_by TEXT NOT NULL DEFAULT 'estimate' CHECK (price_by IN ('estimate', 'person')),
  kind TEXT CHECK (kind IN ('food', 'household')),
  kind_by TEXT NOT NULL DEFAULT 'estimate' CHECK (kind_by IN ('estimate', 'person')),
  PRIMARY KEY (household_id, name)
);

-- The items of a week's list that the person has already put in an order.
CREATE TABLE IF NOT EXISTS grocery_ordered (
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (household_id, week_start, key)
);

-- What a household buys again and again, named as the item it was made from.
-- How often it comes back is kept with its weeks, in staple_weeks.every.
CREATE TABLE IF NOT EXISTS staples (
  id INTEGER PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  section TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS staples_household ON staples(household_id);

-- What was done with a staple in one week, stored against the first date of
-- that week as a week's ticks are. every, when set, is how many weeks apart it
-- comes back from that week on, until a later week sets it again; the week a
-- staple is made in sets it. It goes with the staple.
CREATE TABLE IF NOT EXISTS staple_weeks (
  staple_id INTEGER NOT NULL REFERENCES staples(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  checked INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  ordered INTEGER NOT NULL DEFAULT 0,
  every INTEGER CHECK (every IN (1, 2, 4)),
  PRIMARY KEY (staple_id, week_start)
);
-- The weeks that set a staple's rhythm, so the one a week follows is found
-- without reading the weeks between.
CREATE INDEX IF NOT EXISTS staple_rhythms ON staple_weeks(staple_id, week_start) WHERE every IS NOT NULL;
`;

// WAL needs shared memory, which a network disk cannot give (Azure App
// Service's /home is one), so a host can pick another mode with SQLITE_JOURNAL,
// in any letter case.
export function openDb(path, journalMode = "WAL") {
  const mode = journalMode.toUpperCase();
  if (!/^(WAL|DELETE|TRUNCATE)$/.test(mode)) throw new Error(`Unknown journal mode: ${journalMode}`);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  // Wait for another connection's lock instead of failing at once: adding a
  // column or an index at startup needs the write lock, and the process being
  // replaced may still hold the database.
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    if (path !== ":memory:") db.exec(`PRAGMA journal_mode = ${mode}`);
    db.exec(SCHEMA);
    // A change made in code runs after the rebuild, so that a start the rebuild
    // stops has removed no rows.
    const inCode = ([, , , fill]) => typeof fill === "function";
    for (const added of ADDED_COLUMNS.filter((one) => !inCode(one))) addColumn(db, ...added);
    numberAiCallsForGood(db);
    for (const added of ADDED_COLUMNS.filter(inCode)) addColumn(db, ...added);
    db.exec(ADDED_INDEXES);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

// Columns added after the first version. CREATE TABLE IF NOT EXISTS leaves an
// existing table as it is, so each of these is added to it here, once. A new
// column goes in this list, not in SCHEMA.
export const ADDED_COLUMNS = [
  // Who made a counted Claude call, so that a person's calls for the day are
  // theirs whichever household they are in. Empty once that person's account
  // is deleted. The fourth entry fills the column for the rows already there,
  // once, when it is added: every household then has one member, who made its calls.
  [
    "ai_calls",
    "user_id",
    "INTEGER",
    "UPDATE ai_calls SET user_id = (SELECT min(id) FROM users WHERE users.household_id = ai_calls.household_id) WHERE user_id IS NULL",
  ],
  // When the person joined the household they are in, in milliseconds; 0 for
  // the household they began with. The earliest member is the one who may
  // remove others.
  ["users", "joined_at", "INTEGER NOT NULL DEFAULT 0"],
  // The order total from which the household's store delivers free.
  ["households", "order_minimum", "REAL NOT NULL DEFAULT 35 CHECK (order_minimum BETWEEN 1 AND 1000)"],
  // What a counted Claude call was for; each use has its own daily cap.
  ["ai_calls", "purpose", "TEXT NOT NULL DEFAULT 'suggest' CHECK (purpose IN ('suggest', 'price'))"],
  // The day a household's week starts on, numbered as JavaScript does: 0 is Sunday.
  ["households", "week_starts_on", "INTEGER NOT NULL DEFAULT 1 CHECK (week_starts_on BETWEEN 0 AND 6)"],
  // A side is planned beside a main dish in the same slot.
  ["plan_entries", "role", "TEXT NOT NULL DEFAULT 'main' CHECK (role IN ('main', 'side'))"],
  // 1 keeps the meal on the plan and off the grocery list.
  ["plan_entries", "have", "INTEGER NOT NULL DEFAULT 0"],
  // The planned meal an added item is on the list for, when placing a
  // suggestion added it. Emptied when the meal is deleted, so a meal later
  // given the same id does not take it over. A column added with REFERENCES
  // must default to NULL.
  ["grocery_extras", "entry_id", "INTEGER REFERENCES plan_entries(id) ON DELETE SET NULL"],
  // Holds nothing: that it is there records that its function has run. That
  // removes, once, the marks as ordered that typed meals have under a name for
  // the whole week, from before they were ordered by the day.
  ["grocery_ordered", "meal_marks_by_day", "INTEGER NOT NULL DEFAULT 1", removeWholeWeekMealMarks],
];

// A mark for the whole week has the key `name|`, which a typed meal and a
// recipe's ingredient of that name shared. It is a typed meal's when the
// household plans a typed meal of that name in the mark's week and no recipe
// planned there lists it; any other mark stays. The mark's week is the seven
// days from its date, together with the week that now shows it if the day
// weeks start on has changed.
function removeWholeWeekMealMarks(db) {
  const marks = db
    .prepare(
      `SELECT m.household_id, m.week_start, m.key, h.week_starts_on FROM grocery_ordered m
       JOIN households h ON h.id = m.household_id WHERE m.key LIKE '%|'`,
    )
    .all();
  if (marks.length === 0) return;
  const typed = db.prepare("SELECT title FROM plan_entries WHERE household_id = ? AND date BETWEEN ? AND ? AND recipe_id IS NULL");
  const listed = db.prepare(
    `SELECT i.name, i.unit FROM plan_entries p
     JOIN recipes r ON r.id = p.recipe_id
     JOIN recipe_ingredients i ON i.recipe_id = r.id
     WHERE p.household_id = ? AND p.date BETWEEN ? AND ?`,
  );
  const remove = db.prepare("DELETE FROM grocery_ordered WHERE household_id = ? AND week_start = ? AND key = ?");
  // Each household's week is read once, however many marks it has.
  const weeks = new Map();
  for (const mark of marks) {
    const id = `${mark.household_id} ${mark.week_start}`;
    if (!weeks.has(id)) {
      const shown = weekStartOf(addDays(mark.week_start, 3), mark.week_starts_on);
      const [from, last] = [mark.week_start, shown].sort();
      const range = [mark.household_id, from, addDays(last, 6)];
      weeks.set(id, {
        typed: new Set(typed.all(...range).map((meal) => groceryKey(meal.title, ""))),
        listed: new Set(listed.all(...range).map((row) => groceryKey(row.name, row.unit))),
      });
    }
    const week = weeks.get(id);
    if (week.typed.has(mark.key) && !week.listed.has(mark.key)) remove.run(mark.household_id, mark.week_start, mark.key);
  }
}

// Indexes on added columns, made after the columns are. An index on a column
// from this list goes here, not in SCHEMA, which runs before the column exists.
// Deleting a meal looks up the items that name it, through extras_entry; items
// added by hand name none and are left out of it.
const ADDED_INDEXES = `CREATE INDEX IF NOT EXISTS ai_calls_user_day ON ai_calls(user_id, utc_day);
CREATE INDEX IF NOT EXISTS extras_entry ON grocery_extras(entry_id) WHERE entry_id IS NOT NULL;`;


// Adding the column and filling it are one transaction, so a column that is
// there has been filled. A column that is already there takes no lock, so a
// normal start does not wait for another writer. When one is missing, the lock
// is taken and the column looked for again, because another process opening the
// same database may have added it while this one waited.
export function addColumn(db, table, column, definition, fill) {
  const has = () => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (has()) return;
  transaction(db, () => {
    if (has()) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    // Fills the new column for the rows already there, or makes the change
    // that goes with it, once.
    if (typeof fill === "function") fill(db);
    else if (fill) db.exec(fill);
  });
}

// The columns the rebuild copies, in the order the new table lists them. A
// table made by any version of this file has these and no others.
const AI_CALLS_COLUMNS = ["id", "household_id", "utc_day", "input_tokens", "output_tokens", "user_id", "purpose"];

// A table made before ids were never reused has no AUTOINCREMENT. This remakes
// it with the same rows, ids and columns, once; a table that has it is left
// alone without taking the write lock. It runs after the columns of
// ADDED_COLUMNS are there, so the table copied is the same for a database of
// any age. The copy names its columns, because a file's columns can be in
// another order than the new table's; a column outside the list would be left
// out of the copy, so it stops the rebuild instead. table_xinfo is read, not
// table_info, because table_info leaves out generated columns. Nothing references
// ai_calls, so dropping the old table cannot reach a row of another table; the
// new table's own reference to households is checked as its rows are copied,
// and all of it, the table's indexes included, is one transaction, so a
// failure leaves the old table as it was.
export function numberAiCallsForGood(db) {
  const needed = () => !/AUTOINCREMENT/i.test(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_calls'").get().sql);
  if (!needed()) return;
  transaction(db, () => {
    if (!needed()) return;
    const found = db.prepare("PRAGMA table_xinfo(ai_calls)").all().map((c) => c.name);
    const other = found.filter((name) => !AI_CALLS_COLUMNS.includes(name));
    if (other.length) throw new Error(`ai_calls has a column the rebuild does not copy: ${other.join(", ")}`);
    const list = AI_CALLS_COLUMNS.join(", ");
    db.exec(`
      CREATE TABLE ai_calls_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        utc_day TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        user_id INTEGER,
        purpose TEXT NOT NULL DEFAULT 'suggest' CHECK (purpose IN ('suggest', 'price'))
      );
      INSERT INTO ai_calls_new (${list}) SELECT ${list} FROM ai_calls ORDER BY id;
      DROP TABLE ai_calls;
      ALTER TABLE ai_calls_new RENAME TO ai_calls;
      CREATE INDEX ai_calls_household_day ON ai_calls(household_id, utc_day);
      CREATE INDEX ai_calls_user_day ON ai_calls(user_id, utc_day);
    `);
  });
}

// Runs fn inside one transaction. fn must be synchronous: a transaction held
// open across an await would block every other writer.
export function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
