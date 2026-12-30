import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { numberAiCallsForGood, openDb } from "../server/db.js";
import { openDb as openDbBefore } from "./db-before-autoincrement.js";

// test/db-before-autoincrement.js is server/db.js as it was before ai_calls
// ids were made never to be reused: it builds a database the way the live one
// was built.

let dir;
let files = 0;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "plates-db-"));
});
// Every connection a test opens is registered here and closed when the file is done, so a test
// that fails part way does not leave a file open for the removal of the folder (which Windows refuses).
const opened = [];
const track = (db) => {
  opened.push(db);
  return db;
};
after(() => {
  for (const db of opened) {
    try {
      db.close();
    } catch {
      // Already closed by its test.
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const newPath = () => join(dir, `db${++files}.sqlite`);
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all().map((t) => t.name);
// Every row of every table, in a form that can be compared.
const everything = (db) =>
  Object.fromEntries(tables(db).map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all().map((row) => ({ ...row }))]));

// A database as the live one is: several households and people, rows in the
// tables around ai_calls, and ai_calls rows of both purposes, some used and
// some not, with a gap in the ids where a row was deleted.
function oldDatabase(path) {
  const db = track(openDbBefore(path, "DELETE"));
  // A file that has been in use since the first version has purpose before
  // user_id: the first schema, then purpose added, then user_id added. A fresh
  // file made by openDbBefore has them the other way round, so put them back.
  db.exec("DROP INDEX ai_calls_user_day");
  db.exec("ALTER TABLE ai_calls DROP COLUMN user_id");
  db.exec("ALTER TABLE ai_calls DROP COLUMN purpose");
  db.exec("ALTER TABLE ai_calls ADD COLUMN purpose TEXT NOT NULL DEFAULT 'suggest' CHECK (purpose IN ('suggest', 'price'))");
  db.exec("ALTER TABLE ai_calls ADD COLUMN user_id INTEGER");
  db.exec("CREATE INDEX ai_calls_user_day ON ai_calls(user_id, utc_day)");
  // A column added to another table since is there, so that the rebuild is all a start has left to do.
  db.exec("ALTER TABLE grocery_ordered ADD COLUMN meal_marks_by_day INTEGER NOT NULL DEFAULT 0");
  for (const h of [1, 2, 3]) db.prepare("INSERT INTO households (id, order_minimum, week_starts_on) VALUES (?, ?, ?)").run(h, 20 + h, h);
  for (const [id, household] of [[1, 1], [2, 1], [3, 2], [4, 3]]) {
    db.prepare("INSERT INTO users (id, household_id, email, password_hash, email_verified_at, joined_at) VALUES (?, ?, ?, 'hash', '2026-12-01 10:00:00', ?)").run(id, household, `u${id}@example.com`, id * 1000);
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, 9999999999999)").run(`token${id}`, id);
  }
  db.prepare("INSERT INTO recipes (id, household_id, title) VALUES (1, 1, 'Soup'), (2, 2, 'Stew')").run();
  db.prepare("INSERT INTO recipe_ingredients (recipe_id, position, name, section) VALUES (1, 0, 'leeks', 'produce')").run();
  db.prepare("INSERT INTO plan_entries (household_id, date, slot, recipe_id, title) VALUES (1, '2026-12-07', 'dinner', 1, 'Soup')").run();
  db.prepare("INSERT INTO item_facts (household_id, name, price) VALUES (1, 'leeks', 3.5)").run();
  const call = db.prepare("INSERT INTO ai_calls (id, household_id, user_id, utc_day, purpose, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)");
  call.run(1, 1, 1, "2026-12-08", "suggest", 100, 200);
  call.run(2, 1, 2, "2026-12-08", "price", 5, 6);
  call.run(3, 2, 3, "2026-12-09", "suggest", 0, 0);
  call.run(4, 3, null, "2026-12-09", "suggest", 7, 8);
  call.run(9, 1, 1, "2026-12-09", "price", 1, 2);
  return db;
}

const columnNames = (db) => columns(db).map((c) => c.name);
const callsTableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_calls'").get().sql;
const indexes = (db) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ai_calls' AND sql IS NOT NULL ORDER BY name").all().map((i) => ({ ...i }));
const columns = (db) => db.prepare("PRAGMA table_info(ai_calls)").all().map((c) => ({ ...c }));
const clean = (db) => {
  assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map((r) => ({ ...r })), [{ integrity_check: "ok" }]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
};

test("a database made before call ids were kept is rebuilt with every row, id and index, once", () => {
  const path = newPath();
  const old = oldDatabase(path);
  assert.doesNotMatch(callsTableSql(old), /AUTOINCREMENT/i);
  const before = everything(old);
  const oldIndexes = indexes(old);
  old.close();

  const db = track(openDb(path, "DELETE"));
  assert.match(callsTableSql(db), /AUTOINCREMENT/i);
  assert.deepEqual(everything(db), before, "every row of every table is as it was, ids included");
  assert.deepEqual(indexes(db), oldIndexes, "the table's indexes are as they were");
  clean(db);

  // Nothing in the database refers to ai_calls, so no other table could lose a row to the rebuild.
  assert.deepEqual(
    db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND sql LIKE '%ai_calls%' AND name <> 'ai_calls'").all(),
    [],
  );

  // An id freed by deleting the newest row is not given to the next row.
  db.prepare("DELETE FROM ai_calls WHERE id = 9").run();
  const next = db.prepare("INSERT INTO ai_calls (household_id, user_id, utc_day) VALUES (1, 1, '2026-12-10') RETURNING id").get().id;
  assert.equal(next, 10);
  db.close();

  // A second start changes nothing.
  const afterFirst = track(openDb(path, "DELETE"));
  const settled = everything(afterFirst);
  const sql = callsTableSql(afterFirst);
  afterFirst.close();
  const again = track(openDb(path, "DELETE"));
  assert.deepEqual(everything(again), settled);
  assert.equal(callsTableSql(again), sql);
  clean(again);
  again.close();
});

test("a start that finds the table already rebuilt takes no write lock", () => {
  const path = newPath();
  track(openDb(path, "DELETE")).close();
  const holder = track(new DatabaseSync(path));
  holder.exec("BEGIN IMMEDIATE");
  try {
    const started = Date.now();
    const db = track(openDb(path, "DELETE"));
    assert.ok(Date.now() - started < 2000, "did not wait for the writer");
    db.close();
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
});

test("a database from before the columns added to ai_calls gets them, filled, and is rebuilt", () => {
  const path = newPath();
  const old = oldDatabase(path);
  // The oldest shape of the table: no user_id, no purpose.
  old.exec("DROP INDEX ai_calls_user_day");
  old.exec("ALTER TABLE ai_calls DROP COLUMN user_id");
  old.exec("ALTER TABLE ai_calls DROP COLUMN purpose");
  const others = everything(old);
  delete others.ai_calls;
  const calls = old.prepare("SELECT id, household_id, utc_day, input_tokens, output_tokens FROM ai_calls ORDER BY id").all().map((r) => ({ ...r }));
  old.close();

  const db = track(openDb(path, "DELETE"));
  const now = everything(db);
  const filled = now.ai_calls;
  delete now.ai_calls;
  assert.deepEqual(now, others);
  assert.deepEqual(
    filled.map(({ user_id, purpose, ...rest }) => rest),
    calls,
    "the old columns are as they were",
  );
  // Each row is given the household's earliest member, as adding the column does, and the default purpose.
  assert.deepEqual(filled.map((r) => [r.id, r.user_id, r.purpose]), [[1, 1, "suggest"], [2, 1, "suggest"], [3, 3, "suggest"], [4, 4, "suggest"], [9, 1, "suggest"]]);
  assert.match(callsTableSql(db), /AUTOINCREMENT/i);
  assert.deepEqual(indexes(db).map((i) => i.name), ["ai_calls_household_day", "ai_calls_user_day"]);
  clean(db);
  db.close();
});

test("a new database has the same table as a rebuilt one, and never reuses an id", () => {
  const fresh = track(openDb(join(dir, "fresh.sqlite"), "DELETE"));
  const path = newPath();
  oldDatabase(path).close();
  const rebuilt = track(openDb(path, "DELETE"));
  assert.match(callsTableSql(fresh), /AUTOINCREMENT/i);
  assert.deepEqual(columns(fresh), columns(rebuilt));
  assert.deepEqual(indexes(fresh), indexes(rebuilt));

  fresh.exec("INSERT INTO households (id) VALUES (1)");
  const insert = () => fresh.prepare("INSERT INTO ai_calls (household_id, utc_day) VALUES (1, '2026-12-10') RETURNING id").get().id;
  const first = insert();
  fresh.prepare("DELETE FROM ai_calls WHERE id = ?").run(first);
  assert.equal(insert(), first + 1);
  fresh.close();
  rebuilt.close();
});

test("a failure part way through the rebuild leaves the old table and its rows as they were", () => {
  const path = newPath();
  const old = oldDatabase(path);
  const before = everything(old);
  old.close();
  // A row that cannot be copied: a purpose the new table does not allow.
  const raw = track(new DatabaseSync(path));
  raw.exec("PRAGMA ignore_check_constraints = ON");
  raw.exec("UPDATE ai_calls SET purpose = 'other' WHERE id = 3");
  raw.close();
  assert.throws(() => track(openDb(path, "DELETE")));
  const check = track(new DatabaseSync(path));
  assert.doesNotMatch(callsTableSql(check), /AUTOINCREMENT/i);
  assert.equal(check.prepare("SELECT count(*) AS n FROM ai_calls").get().n, before.ai_calls.length);
  assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'ai_calls_new'").get().n, 0);
  check.close();
});

test("the old table in these tests has its columns in the order of a file in use since the first version", () => {
  const old = oldDatabase(newPath());
  assert.deepEqual(columnNames(old), ["id", "household_id", "utc_day", "input_tokens", "output_tokens", "purpose", "user_id"]);
  old.close();
});

test("a table with a column the rebuild does not copy stops the start and leaves the file byte for byte as it was", () => {
  const path = newPath();
  const old = oldDatabase(path);
  old.exec("ALTER TABLE ai_calls ADD COLUMN note TEXT");
  old.close();
  const bytes = readFileSync(path);

  assert.throws(() => track(openDb(path, "DELETE")), /note/);
  assert.ok(readFileSync(path).equals(bytes), "after a start that stopped");

  const direct = track(new DatabaseSync(path));
  assert.throws(() => numberAiCallsForGood(direct), /note/);
  direct.close();
  assert.ok(readFileSync(path).equals(bytes), "after the rebuild alone");
});

test("the rebuild makes ai_calls_user_day in its own transaction, so it is there when the rebuild commits", () => {
  const path = newPath();
  oldDatabase(path).close();
  const direct = track(new DatabaseSync(path));
  direct.exec("PRAGMA foreign_keys = ON");
  numberAiCallsForGood(direct);
  direct.close();
  // Read by another connection: only what the rebuild committed.
  const check = track(new DatabaseSync(path));
  assert.match(callsTableSql(check), /AUTOINCREMENT/i);
  assert.deepEqual(indexes(check).map((i) => i.name), ["ai_calls_household_day", "ai_calls_user_day"]);
  check.close();
});

test("a failure to make ai_calls_user_day undoes the whole rebuild", () => {
  const path = newPath();
  const old = oldDatabase(path);
  // Something else already has the index's name, so making the index fails.
  old.exec("DROP INDEX ai_calls_user_day");
  old.exec("CREATE TABLE ai_calls_user_day (x)");
  old.close();
  const bytes = readFileSync(path);

  const direct = track(new DatabaseSync(path));
  assert.throws(() => numberAiCallsForGood(direct));
  assert.doesNotMatch(callsTableSql(direct), /AUTOINCREMENT/i);
  direct.close();
  assert.ok(readFileSync(path).equals(bytes));
});

test("a table with a generated column stops the start and leaves the file byte for byte as it was", () => {
  const path = newPath();
  const old = oldDatabase(path);
  old.exec("ALTER TABLE ai_calls ADD COLUMN total INTEGER GENERATED ALWAYS AS (input_tokens + output_tokens) VIRTUAL");
  // The column is there, and the plain column list does not show it.
  assert.ok(!columnNames(old).includes("total"));
  assert.ok(old.prepare("PRAGMA table_xinfo(ai_calls)").all().some((c) => c.name === "total"));
  old.close();
  const bytes = readFileSync(path);

  assert.throws(() => track(openDb(path, "DELETE")), /total/);
  assert.ok(readFileSync(path).equals(bytes), "after a start that stopped");

  const direct = track(new DatabaseSync(path));
  assert.throws(() => numberAiCallsForGood(direct), /total/);
  direct.close();
  assert.ok(readFileSync(path).equals(bytes), "after the rebuild alone");
});

test("the journal mode is read in any letter case, and an unknown one stops the start", () => {
  const mode = (db) => db.prepare("PRAGMA journal_mode").get().journal_mode;
  assert.equal(mode(track(openDb(newPath()))), "wal", "WAL when none is given");
  assert.equal(mode(track(openDb(newPath(), "DELETE"))), "delete");
  assert.equal(mode(track(openDb(newPath(), "delete"))), "delete");
  assert.equal(mode(track(openDb(newPath(), "Truncate"))), "truncate");
  assert.equal(mode(track(openDb(newPath(), "wal"))), "wal");
  assert.throws(() => track(openDb(newPath(), "wall")), /^Error: Unknown journal mode: wall$/);
  assert.throws(() => track(openDb(newPath(), "delete;")), /^Error: Unknown journal mode: delete;$/);
  assert.throws(() => track(openDb(newPath(), "")), /^Error: Unknown journal mode: $/);
});
