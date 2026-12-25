import * as sqlite from "node:sqlite";
import { isMainThread, workerData } from "node:worker_threads";
import { openDb } from "./db.js";

// The checks a copy of the database passes before it counts as one.

const objectsIn = (db) => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name").all();

// Every table and index server/db.js defines, with those SQLite makes for them.
function schemaObjects() {
  const db = openDb(":memory:");
  try {
    return objectsIn(db);
  } finally {
    db.close();
  }
}

const tableNames = (objects) => objects.filter(({ type, name }) => type === "table" && !name.startsWith("sqlite_")).map(({ name }) => name);
export const schemaTables = () => tableNames(schemaObjects());
export const tablesIn = (db) => tableNames(objectsIn(db));

const TOKEN = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\w+|\s+|[^]/g;
// The words of a statement: no comments or spacing, small letters outside
// quotes, and a plain name the same with and without its quotes.
const words = (sql) =>
  sql
    .match(TOKEN)
    .filter((token) => !/^(--|\/\*|\s)/.test(token))
    .map((token) => (/^'/.test(token) ? token : /^"\w+"$/.test(token) ? token.slice(1, -1).toLowerCase() : /^"/.test(token) ? token : token.toLowerCase()));

// The statement that makes a table as what comes before its columns, its
// columns and constraints, and what comes after them.
function tableParts(sql) {
  const parts = { head: "", items: [], tail: "" };
  let depth = 0;
  let item = [];
  const all = words(sql);
  const open = all.indexOf("(");
  parts.head = all.slice(0, open).join(" ");
  for (let i = open; i < all.length; i++) {
    const word = all[i];
    if (word === "(" && depth++ === 0) continue;
    if (word === ")" && --depth === 0) {
      parts.items.push(item.join(" "));
      parts.tail = all.slice(i + 1).join(" ");
      return parts;
    }
    if (word === "," && depth === 1) {
      parts.items.push(item.join(" "));
      item = [];
    } else item.push(word);
  }
  throw new Error("The copy has a table that cannot be read");
}

function sameObject(found, defined) {
  if (found.tbl_name !== defined.tbl_name) return false;
  if (found.sql === null || defined.sql === null) return found.sql === defined.sql;
  if (found.type !== "table") return words(found.sql).join(" ") === words(defined.sql).join(" ");
  // A table that has been in use for long has the same columns in another order,
  // and one from before a column was added is without it.
  const [a, b] = [tableParts(found.sql), tableParts(defined.sql)];
  return a.head === b.head && a.tail === b.tail && a.items.every((item) => b.items.includes(item));
}

// Refuses a database with anything in it that server/db.js does not define: a
// table, index, trigger or view, or a table or index defined another way.
export function assertOnlySchema(db) {
  const defined = schemaObjects();
  const all = objectsIn(db);
  if (new Set(all.map(({ type, name }) => `${type} ${name}`)).size !== all.length) throw new Error("The copy defines something twice");
  for (const found of all) {
    if (!defined.some((object) => object.type === found.type && object.name === found.name && sameObject(found, object))) {
      throw new Error(`The copy has a ${found.type} that is not in the schema: ${JSON.stringify(found.name)}`);
    }
  }
}

// `check` is quick_check, or integrity_check, which also compares each index
// with its table. An empty file passes either, so the tables are looked for too.
export function assertSound(db, check, tables) {
  const [found] = db.prepare(`PRAGMA ${check}`).all();
  if (found[check] !== "ok") throw new Error(`The copy is damaged: ${found[check]}`);
  const there = tablesIn(db);
  const missing = tables.filter((name) => !there.includes(name));
  if (missing.length) throw new Error(`The copy has no table ${missing.join(", ")}`);
}

// server/backup.js runs this file as a worker, so that reading the whole copy
// does not hold up the server's requests.
if (!isMainThread && workerData?.copy) {
  const db = new sqlite.DatabaseSync(workerData.copy);
  try {
    assertSound(db, "quick_check", schemaTables());
  } finally {
    db.close();
  }
}
