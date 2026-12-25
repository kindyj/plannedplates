import * as sqlite from "node:sqlite";
import { isMainThread, workerData } from "node:worker_threads";
import { openDb } from "./db.js";

// The checks a copy of the database passes before it counts as one.

// The tables server/db.js defines.
export function schemaTables() {
  const db = openDb(":memory:");
  try {
    return tablesIn(db);
  } finally {
    db.close();
  }
}

export const tablesIn = (db) =>
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all().map(({ name }) => name);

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
