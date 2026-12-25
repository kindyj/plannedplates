import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as sqlite from "node:sqlite";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/app.js";
import { createBackups, createBlobStore, restoreBackup, snapshot } from "../server/backup.js";
import { openDb } from "../server/db.js";

// Everything here talks to a stand-in for the host's token service and for
// Azure Blob Storage, on this machine. Nothing calls Azure.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOUR = 3_600_000;
const START = Date.parse("2026-12-25T06:00:00Z");
const TOKEN = "stand-in-token";
const HEADER = "stand-in-identity-header";

let dir;
let site;
let base;
let store;
let blobs; // name → bytes
let requests; // "METHOD what" of each call to the container
let refuse; // set by a test: (req) => status to answer instead
const opened = [];

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  // fetch refuses some ports, all of them below this one.
  if (server.address().port > 10_080) return server;
  try {
    return await listen(handler);
  } finally {
    server.close();
  }
}

async function standIn(req, res) {
  const url = new URL(req.url, base);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const answer = (status, body = "", headers = {}) => res.writeHead(status, headers).end(body);
  if (url.pathname === "/token") {
    const right = req.headers["x-identity-header"] === HEADER && url.searchParams.get("resource") === "https://storage.azure.com/" && url.searchParams.get("api-version") === "2019-08-01";
    return right ? answer(200, JSON.stringify({ access_token: TOKEN })) : answer(400);
  }
  requests.push(`${req.method} ${url.pathname}`);
  const refused = refuse?.(req);
  if (refused) return answer(refused, "", { "x-ms-error-code": "StandInRefused" });
  if (req.headers.authorization !== `Bearer ${TOKEN}` || !req.headers["x-ms-version"] || !req.headers["x-ms-date"]) return answer(403);
  if (req.method === "GET" && url.pathname === "/backups" && url.searchParams.get("restype") === "container" && url.searchParams.get("comp") === "list") {
    // Two names to a page, in order, as Azure does with 5,000.
    const names = [...blobs.keys()].filter((name) => name.startsWith(url.searchParams.get("prefix"))).sort();
    const from = Number(url.searchParams.get("marker") ?? 0);
    const next = from + 2 < names.length ? from + 2 : "";
    const list = names.slice(from, from + 2).map((name) => `<Blob><Name>${name}</Name><Properties /></Blob>`).join("");
    return answer(200, `<?xml version="1.0"?><EnumerationResults><Blobs>${list}</Blobs><NextMarker>${next}</NextMarker></EnumerationResults>`);
  }
  if (req.method === "PUT") {
    const name = url.pathname.slice("/backups/".length);
    const bytes = Buffer.concat(chunks);
    if (req.headers["x-ms-blob-type"] !== "BlockBlob" || Number(req.headers["content-length"]) !== bytes.length) return answer(400);
    if (req.headers["content-md5"] !== createHash("md5").update(bytes).digest("base64")) return answer(400);
    if (req.headers["if-none-match"] !== "*" || blobs.has(name)) return answer(409);
    blobs.set(name, bytes);
    return answer(201);
  }
  answer(405);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "plates-backup-test-"));
  site = await listen(standIn);
  base = `http://127.0.0.1:${site.address().port}`;
  store = createBlobStore({ containerUrl: `${base}/backups`, identityEndpoint: `${base}/token`, identityHeader: HEADER });
});
beforeEach(() => {
  blobs = new Map();
  requests = [];
  refuse = null;
});
after(async () => {
  for (const db of opened) if (db.isOpen ?? true) try { db.close(); } catch { /* closed by its test */ }
  site.closeAllConnections();
  await new Promise((done) => site.close(done));
  rmSync(dir, { recursive: true, force: true });
});

let files = 0;
const newPath = (name = "file") => join(dir, `${++files}-${name}`);
const track = (db) => {
  opened.push(db);
  return db;
};
const everything = (db) =>
  Object.fromEntries(
    db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name, sql }) => [name, { sql, rows: db.prepare(`SELECT * FROM ${name}`).all().map((row) => ({ ...row })) }]),
  );

function filled(journal) {
  const db = track(openDb(newPath("live.db"), journal));
  for (const id of [1, 2, 3]) {
    db.prepare("INSERT INTO households (id) VALUES (?)").run(id);
    db.prepare("INSERT INTO users (id, household_id, email, password_hash) VALUES (?, ?, ?, 'hash')").run(id, id, `person${id}@example.com`);
    db.prepare("INSERT INTO recipes (id, household_id, title, steps) VALUES (?, ?, 'Soupe à l''oignon', ?)").run(id, id, "Simmer.\n".repeat(2000));
    db.prepare("INSERT INTO plan_entries (household_id, date, slot, recipe_id, title) VALUES (?, '2026-12-25', 'dinner', ?, 'Soup')").run(id, id);
    db.prepare("INSERT INTO ai_calls (household_id, user_id, utc_day) VALUES (?, ?, '2026-12-25')").run(id, id);
  }
  return db;
}

// Backups with a clock the test sets, and what they logged.
function backupsOf(db, over = {}) {
  const clock = { now: START };
  const logged = [];
  const backups = createBackups({ db, store, now: () => clock.now, log: (...words) => logged.push(words.join(" ")), ...over });
  return { backups, clock, logged };
}

for (const journal of ["DELETE", "WAL"]) {
  test(`a copy sent to storage and restored holds every row of the database (${journal})`, async () => {
    const db = filled(journal);
    const { backups, logged } = backupsOf(db);
    await backups.check();
    assert.deepEqual(logged, []);
    assert.deepEqual([...blobs.keys()], ["plannedplates-20261225T060000Z.db"]);
    const asCopied = everything(db);
    // What happens after the copy is not in it.
    db.exec("DELETE FROM users WHERE id = 1");

    const download = newPath("download.db");
    writeFileSync(download, blobs.get("plannedplates-20261225T060000Z.db"));
    const { path, rows } = await restoreBackup(download, newPath("restored"));
    assert.equal(rows.users, 3);
    assert.equal(rows.recipes, 3);
    const restored = track(new sqlite.DatabaseSync(path));
    assert.equal(restored.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    assert.deepEqual(everything(restored), asCopied);
    restored.close();

    // The server opens it and changes nothing in it.
    const served = track(openDb(path, "DELETE"));
    assert.deepEqual(everything(served), asCopied);
    served.close();
  });
}

for (const [how, backup] of [["VACUUM INTO", null], ["the backup API", sqlite.backup]]) {
  test(`a copy by ${how} is whole, and holds no half of a transaction`, { skip: how !== "VACUUM INTO" && !backup && "this Node has no sqlite.backup" }, async () => {
    const db = filled("DELETE");
    const path = newPath("copy.db");
    const copying = snapshot(db, path, backup);
    // Written while the copy is being made: both rows or neither.
    db.exec("BEGIN IMMEDIATE");
    db.exec("INSERT INTO households (id) VALUES (50)");
    db.exec("INSERT INTO households (id) VALUES (51)");
    db.exec("COMMIT");
    await copying;
    const copy = track(new sqlite.DatabaseSync(path));
    assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.notEqual(copy.prepare("SELECT count(*) AS n FROM households WHERE id >= 50").get().n, 1);
    assert.equal(copy.prepare("SELECT count(*) AS n FROM recipes").get().n, 3);
    copy.close();
  });
}

test("a copy is taken once a day, whatever restarts in between", async () => {
  const db = filled("DELETE");
  const first = backupsOf(db);
  await first.backups.check();
  first.clock.now += 23 * HOUR;
  await first.backups.check();
  assert.equal(blobs.size, 1);

  // A new process knows of the copy from storage alone.
  const second = backupsOf(db);
  second.clock.now = START + 23 * HOUR;
  assert.equal(second.backups.recent(), false, "nothing is known before storage has been read");
  await second.backups.check();
  assert.equal(second.backups.recent(), true);
  assert.equal(blobs.size, 1);
  for (let day = 1; day <= 4; day++) {
    second.clock.now = START + day * 24 * HOUR;
    await second.backups.check();
  }
  assert.equal(blobs.size, 5);
  assert.deepEqual(second.logged, []);

  // The newest of several pages of names is the one that counts.
  const third = backupsOf(db);
  third.clock.now = START + 100 * HOUR;
  await third.backups.check();
  assert.equal(blobs.size, 5);
  assert.equal(third.backups.recent(), true);
});

test("two checks at once take one copy, and nothing is left in the temporary folder", async () => {
  const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith("plannedplates-backup-"));
  const had = leftovers();
  const { backups } = backupsOf(filled("DELETE"));
  await Promise.all([backups.check(), backups.check()]);
  assert.equal(requests.filter((r) => r.startsWith("PUT")).length, 1);
  refuse = (req) => req.method === "PUT" && 500;
  blobs.clear();
  await backups.check();
  assert.deepEqual(leftovers().filter((name) => !had.includes(name)), []);
});

test("a backup stops being recent two days after it was taken, and that is said loudly", async () => {
  const { backups, clock, logged } = backupsOf(filled("DELETE"));
  await backups.check();
  refuse = (req) => req.method === "PUT" && 403;
  clock.now = START + 47 * HOUR;
  await backups.check();
  assert.equal(backups.recent(), true);
  assert.deepEqual(logged, ["backup failed: Sending the copy: answered 403 StandInRefused"]);
  clock.now = START + 48 * HOUR;
  assert.equal(backups.recent(), false, "with no check in between");
  await backups.check();
  assert.equal(backups.recent(), false);
  assert.match(logged.at(-1), /^NO RECENT BACKUP/);
  refuse = null;
  await backups.check();
  assert.equal(backups.recent(), true);
});

test("storage that cannot be read counts as no backup", async () => {
  const { backups, logged } = backupsOf(filled("DELETE"));
  await backups.check();
  assert.equal(backups.recent(), true);
  refuse = () => 503;
  await backups.check();
  assert.equal(backups.recent(), false);
  assert.match(logged.at(-1), /^NO RECENT BACKUP/);
});

test("only a copy's own name counts, and not one dated ahead of the clock", async () => {
  for (const name of ["plannedplates-notes.txt", "plannedplates-20261225T060000Z.db.part", "plannedplates-20270101T060000Z.db"]) blobs.set(name, Buffer.from("x"));
  refuse = (req) => req.method === "PUT" && 500;
  const { backups } = backupsOf(filled("DELETE"));
  await backups.check();
  assert.equal(backups.recent(), false);
});

test("an answer from storage that is not a list, no setting, no identity and a wrong address each count as no backup", async () => {
  const db = filled("DELETE");
  const page = await listen((req, res) => res.end(req.url.startsWith("/token") ? '{"access_token":"t"}' : "<html>hello</html>"));
  const pageBase = `http://127.0.0.1:${page.address().port}`;
  const identity = { identityEndpoint: `${base}/token`, identityHeader: HEADER };
  const cases = [
    [createBlobStore({ containerUrl: `${pageBase}/backups`, identityEndpoint: `${pageBase}/token`, identityHeader: "x" }), /is not a list/],
    [null, /BACKUP_CONTAINER_URL is not set/],
    [createBlobStore({ containerUrl: `${base}/backups` }), /no managed identity/],
    [createBlobStore({ containerUrl: "https://storage.example.com/backups", ...identity }), /not the https address/],
    [createBlobStore({ containerUrl: "http://account.blob.core.windows.net/backups", ...identity }), /not the https address/],
    [createBlobStore({ containerUrl: "backups", ...identity }), /Invalid URL/],
  ];
  try {
    for (const [given, reason] of cases) {
      const { backups, logged } = backupsOf(db, { store: given });
      await backups.check();
      assert.equal(backups.recent(), false);
      assert.match(logged[0], reason);
      assert.match(logged[1], /^NO RECENT BACKUP/);
    }
  } finally {
    page.closeAllConnections();
    page.close();
  }
  assert.equal(blobs.size, 0);
});

test("the log never holds the token or the identity header", async () => {
  const { backups, logged } = backupsOf(filled("DELETE"));
  for (const status of [400, 401, 403, 404, 409, 500]) {
    refuse = () => status;
    await backups.check();
    refuse = (req) => req.method === "PUT" && status;
    await backups.check();
  }
  assert.ok(logged.length >= 12);
  assert.ok(!logged.join("\n").includes(TOKEN));
  assert.ok(!logged.join("\n").includes(HEADER));
});

test("a damaged database is not sent to storage as a backup", async () => {
  const path = newPath("damaged-live.db");
  await snapshot(filled("DELETE"), path);
  const bytes = readFileSync(path);
  writeFileSync(path, Buffer.concat([bytes.subarray(0, bytes.length - 4096), Buffer.alloc(4096, 7)]));
  const { backups, logged } = backupsOf(track(new sqlite.DatabaseSync(path)));
  await backups.check();
  assert.deepEqual(requests, ["GET /backups"]);
  assert.match(logged[0], /^backup failed: /);
  assert.equal(backups.recent(), false);
});

test("GET /api/backup says only whether there is a recent backup, to anyone", async () => {
  const db = track(openDb(":memory:"));
  const app = createApp({ db, mailer: { send: async () => {} }, publicUrl: "http://plates.test" });
  const server = await listen(app);
  const read = async () => {
    const answer = await fetch(`http://127.0.0.1:${server.address().port}/api/backup`);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get("cache-control"), "no-store");
    return answer.text();
  };
  try {
    assert.equal(await read(), '{"recent":false}', "with no backups set up");
    const { backups, clock } = backupsOf(filled("DELETE"));
    app.locals.backups = backups;
    assert.equal(await read(), '{"recent":false}', "before the first check");
    await backups.check();
    assert.equal(await read(), '{"recent":true}');
    clock.now += 48 * HOUR;
    assert.equal(await read(), '{"recent":false}');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a restore refuses a damaged copy, something that is not a copy, and a folder that has a database", async () => {
  const db = filled("DELETE");
  const good = newPath("good.db");
  await snapshot(db, good);
  const bytes = readFileSync(good);

  const damaged = newPath("damaged.db");
  // The middle of the file, past the header and the schema.
  writeFileSync(damaged, Buffer.concat([bytes.subarray(0, 8192), Buffer.alloc(bytes.length - 8192, 7)]));
  const empty = newPath("empty.db");
  writeFileSync(empty, "");
  const text = newPath("text.db");
  writeFileSync(text, "not a database, only some text ".repeat(100));
  for (const bad of [damaged, empty, text, newPath("missing.db")]) {
    const into = newPath("into");
    await assert.rejects(restoreBackup(bad, into));
    assert.ok(!existsSync(join(into, "plannedplates.db")));
  }

  const into = newPath("into");
  await restoreBackup(good, into);
  await assert.rejects(restoreBackup(good, into), /EEXIST/);
  assert.ok(existsSync(join(into, "plannedplates.db")), "the database that was there is left alone");
});

test("scripts/restore-backup.js restores a copy and prints counts, not contents", async () => {
  const good = newPath("good.db");
  await snapshot(filled("DELETE"), good);
  const script = join(root, "scripts", "restore-backup.js");
  const into = newPath("into");
  const said = execFileSync(process.execPath, [script, good, into], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  assert.match(said, /users\D+3/);
  assert.match(said, /The copy is sound/);
  assert.doesNotMatch(said, /example\.com|Soup/);
  assert.equal(spawnSync(process.execPath, [script, good, into]).status, 1);
  assert.equal(spawnSync(process.execPath, [script]).status, 2);
});
