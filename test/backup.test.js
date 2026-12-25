import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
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
let blobs; // name → { bytes, created, size }, or a text to list in place of its properties
let azureNow; // the time the stand-in gives a new blob
let requests; // "METHOD what" of each call to the container
let refuse; // set by a test: (req) => status to answer instead
const opened = [];

async function listen(handler) {
  const server = createServer(handler);
  // A connection left idle is closed after 5 seconds, and the next request can
  // go down it if the test process stalls; see the same line in api.test.js.
  server.keepAliveTimeout = 0;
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
    const properties = ({ bytes, created, size = bytes.length }) =>
      `<Creation-Time>${new Date(created).toUTCString()}</Creation-Time><Content-Length>${size}</Content-Length><BlobType>BlockBlob</BlobType>`;
    const list = names
      .slice(from, from + 2)
      .map((name) => [name, blobs.get(name)])
      .map(([name, blob]) => `<Blob><Name>${name}</Name><Properties>${typeof blob === "string" ? blob : properties(blob)}</Properties></Blob>`)
      .join("");
    return answer(200, `<?xml version="1.0"?><EnumerationResults><Blobs>${list}</Blobs><NextMarker>${next}</NextMarker></EnumerationResults>`);
  }
  if (req.method === "PUT") {
    const name = url.pathname.slice("/backups/".length);
    const bytes = Buffer.concat(chunks);
    if (req.headers["x-ms-blob-type"] !== "BlockBlob" || Number(req.headers["content-length"]) !== bytes.length) return answer(400);
    if (req.headers["content-md5"] !== createHash("md5").update(bytes).digest("base64")) return answer(400);
    if (req.headers["if-none-match"] !== "*" || blobs.has(name)) return answer(409);
    blobs.set(name, { bytes, created: azureNow() });
    return answer(201);
  }
  if (req.method === "GET" && blobs.has(url.pathname.slice("/backups/".length))) return answer(200, "a blob");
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
  azureNow = Date.now;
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

// A database with rows in it, at `path`. It is made once and copied after that:
// each statement waits for the disk, which is slow on a busy machine.
let made = null;
function filled(journal, path = newPath("live.db")) {
  if (!made) {
    made = newPath("made.db");
    fill(openDb(made, "DELETE"));
  }
  copyFileSync(made, path);
  return track(openDb(path, journal));
}

function fill(db) {
  db.exec("BEGIN");
  for (const id of [1, 2, 3]) {
    db.prepare("INSERT INTO households (id) VALUES (?)").run(id);
    db.prepare("INSERT INTO users (id, household_id, email, password_hash) VALUES (?, ?, ?, 'hash')").run(id, id, `person${id}@example.com`);
    db.prepare("INSERT INTO recipes (id, household_id, title, steps) VALUES (?, ?, 'Soupe à l''oignon', ?)").run(id, id, "Simmer.\n".repeat(2000));
    db.prepare("INSERT INTO plan_entries (household_id, date, slot, recipe_id, title) VALUES (?, '2026-12-25', 'dinner', ?, 'Soup')").run(id, id);
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, 9999999999999)").run(`session${id}`, id);
    db.prepare("INSERT INTO email_tokens (token_hash, user_id, kind, expires_at) VALUES (?, ?, 'reset', 9999999999999)").run(`link${id}`, id);
    db.prepare("INSERT INTO ai_calls (household_id, user_id, utc_day) VALUES (?, ?, '2026-12-25')").run(id, id);
  }
  db.exec("COMMIT");
  db.close();
}

// Waits for something to come true, for up to a minute.
async function until(ready) {
  for (let tries = 0; !ready() && tries < 1200; tries++) await new Promise((done) => setTimeout(done, 50));
}

// Backups with a clock the test sets, and what they logged.
function backupsOf(db, over = {}) {
  const clock = { now: START };
  azureNow = () => clock.now;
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
    const { sessions, email_tokens: links, ...asCopied } = everything(db);
    assert.equal(sessions.rows.length, 3);
    assert.equal(links.rows.length, 3);
    // What happens after the copy is not in it.
    db.exec("DELETE FROM users WHERE id = 1");

    const download = newPath("download.db");
    writeFileSync(download, blobs.get("plannedplates-20261225T060000Z.db").bytes);
    const { path, rows } = await restoreBackup(download, newPath("restored"));
    assert.equal(rows.users, 3);
    assert.equal(rows.recipes, 3);
    const restored = track(new sqlite.DatabaseSync(path));
    assert.equal(restored.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    // Everything is as it was, except that nobody is signed in and no emailed link works.
    const expected = { ...asCopied, sessions: { ...sessions, rows: [] }, email_tokens: { ...links, rows: [] } };
    assert.deepEqual(everything(restored), expected);
    assert.equal(rows.sessions, 0);
    restored.close();

    // The server opens it and changes nothing in it.
    const served = track(openDb(path, "DELETE"));
    assert.deepEqual(everything(served), expected);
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
  const tmp = newPath("tmp");
  mkdirSync(tmp);
  const { backups } = backupsOf(filled("DELETE"), { tmp });
  await Promise.all([backups.check(), backups.check()]);
  assert.equal(requests.filter((r) => r.startsWith("PUT")).length, 1);
  refuse = (req) => req.method === "PUT" && 500;
  blobs.clear();
  await backups.check();
  assert.equal(requests.filter((r) => r.startsWith("PUT")).length, 2);
  assert.deepEqual(readdirSync(tmp), [], "after a copy that could not be sent");
});

test("what a stopped process left in the temporary folder is removed, and nothing else", async () => {
  const tmp = newPath("tmp");
  const [stale, underWay, other] = ["plannedplates-backup-old", "plannedplates-backup-new", "something-else"].map((name) => join(tmp, name));
  for (const path of [stale, underWay, other]) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "copy.db"), "part of a copy");
  }
  const twoHoursAgo = Date.now() / 1000 - 7200;
  for (const path of [stale, other]) utimesSync(path, twoHoursAgo, twoHoursAgo);
  const { backups, logged } = backupsOf(filled("DELETE"), { tmp });
  await backups.check();
  assert.deepEqual([stale, underWay, other].map((path) => existsSync(path)), [false, true, true]);
  assert.deepEqual(logged, []);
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

const NAME = "plannedplates-20261225T050000Z.db";
const HOUR_AGO = `<Creation-Time>${new Date(START - HOUR).toUTCString()}</Creation-Time>`;
for (const [what, name, entry, counts] of [
  ["a copy", NAME, { size: 8192, created: START - HOUR }, true],
  ["a copy made while Azure's clock is a minute ahead", NAME, { size: 8192, created: START + 60_000 }, true],
  ["the smallest database there can be", NAME, { size: 512, created: START - HOUR }, true],
  ["another file", "plannedplates-notes.txt", { size: 8192, created: START - HOUR }, false],
  ["a copy with something after its name", `${NAME}.part`, { size: 8192, created: START - HOUR }, false],
  ["an empty blob", NAME, { size: 0, created: START - HOUR }, false],
  ["a blob too small to be a database", NAME, { size: 100, created: START - HOUR }, false],
  ["a blob that is not whole pages", NAME, { size: 8200, created: START - HOUR }, false],
  ["a blob listed with no size", NAME, HOUR_AGO, false],
  ["a blob listed with no time of creation", NAME, "<Content-Length>8192</Content-Length>", false],
  ["a blob created days before the time in its name", NAME, { size: 8192, created: START - 49 * HOUR }, false],
  ["a blob created well ahead of the clock", NAME, { size: 8192, created: START + 24 * HOUR }, false],
]) {
  test(`${what} ${counts ? "counts" : "does not count"} as a backup`, async () => {
    blobs.set(name, typeof entry === "string" ? entry : { bytes: Buffer.alloc(0), ...entry });
    refuse = (req) => req.method === "PUT" && 500;
    const { backups, logged } = backupsOf(filled("DELETE"));
    await backups.check();
    assert.equal(backups.recent(), counts);
    assert.equal(requests.some((r) => r.startsWith("PUT")), !counts, `a copy is taken when there is none that counts: ${logged}`);
  });
}

test("backups are checked at the start and then every hour, until stopped", async () => {
  const { backups, clock, logged } = backupsOf(filled("DELETE"));
  const timers = [];
  const stopped = [];
  const stop = backups.start((fn, every) => timers.push({ fn, every }) && "the timer", (timer) => stopped.push(timer));
  await until(() => backups.recent());
  assert.equal(blobs.size, 1, "a copy at the start");
  await backups.check(); // waits for the end of that one
  assert.equal(timers.length, 1);
  assert.equal(timers[0].every, HOUR);
  clock.now += 24 * HOUR;
  await timers[0].fn();
  assert.equal(blobs.size, 2, "a copy by the timer");
  assert.deepEqual(logged, []);
  assert.deepEqual(stopped, []);
  stop();
  assert.deepEqual(stopped, ["the timer"]);
});

test("the server sends a copy when it starts", async () => {
  const served = newPath("served");
  mkdirSync(served);
  filled("DELETE", join(served, "plannedplates.db")).close();
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: "0",
      HOST: "127.0.0.1",
      PUBLIC_URL: "http://plates.test",
      DATA_DIR: served,
      SQLITE_JOURNAL: "DELETE",
      FAKE_MAIL: "1",
      FAKE_AI: "1",
      BACKUP_CONTAINER_URL: `${base}/backups`,
      IDENTITY_ENDPOINT: `${base}/token`,
      IDENTITY_HEADER: HEADER,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  child.stderr.on("data", (text) => (said += text));
  const exited = new Promise((done) => child.once("exit", done));
  try {
    await until(() => blobs.size || child.exitCode !== null);
    assert.equal(blobs.size, 1, said);
    const [[name, { bytes }]] = blobs;
    const download = newPath("download.db");
    writeFileSync(download, bytes);
    assert.match(name, /^plannedplates-\d{8}T\d{6}Z\.db$/);
    assert.equal((await restoreBackup(download, newPath("restored"))).rows.users, 3);
  } finally {
    child.kill();
    await exited;
  }
});

test("scripts/check-backup-access.js passes only when the list is allowed and a download is refused", async () => {
  const run = async () => {
    const child = spawn(process.execPath, [join(root, "scripts", "check-backup-access.js")], {
      env: { ...process.env, BACKUP_CONTAINER_URL: `${base}/backups`, IDENTITY_ENDPOINT: `${base}/token`, IDENTITY_HEADER: HEADER },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => (said += text));
    const code = await new Promise((done) => child.once("close", done));
    return { code, said };
  };
  const none = await run();
  assert.equal(none.code, 1);
  assert.match(none.said, /There is no copy yet/);

  blobs.set(NAME, { bytes: Buffer.alloc(512), created: START });
  const open = await run();
  assert.equal(open.code, 1);
  assert.match(open.said, /list: 200\s+download: 200/);

  refuse = (req) => req.url.includes(NAME) && 403;
  const right = await run();
  assert.equal(right.code, 0);
  assert.match(right.said, /list: 200\s+download: 403\s+As intended\./);
  for (const secret of [TOKEN, HEADER, NAME]) assert.ok(!right.said.includes(secret));

  refuse = () => 403;
  assert.equal((await run()).code, 1, "a refused list");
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

test("a database cut to nothing while the app has it open is not sent to storage as a backup", async () => {
  const path = newPath("emptied.db");
  const { backups, logged } = backupsOf(filled("DELETE", path));
  truncateSync(path, 0);
  await backups.check();
  assert.deepEqual(requests, ["GET /backups"]);
  assert.match(logged[0], /^backup failed: The copy has no table ai_calls, /);
  assert.equal(backups.recent(), false);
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
    assert.deepEqual(readdirSync(into), [], "nothing is left behind");
  }

  const into = newPath("into");
  await restoreBackup(good, into);
  const there = readFileSync(join(into, "plannedplates.db"));
  await assert.rejects(restoreBackup(good, into), /already a database/);
  assert.ok(readFileSync(join(into, "plannedplates.db")).equals(there), "the database that was there is left alone");
});

test("a restore that fails part way through reading the copy leaves nothing behind", async () => {
  const into = newPath("into");
  const cutShort = async (from, to) => {
    writeFileSync(to, "SQLite format 3");
    throw new Error("the disk is full");
  };
  await assert.rejects(restoreBackup("anything", into, cutShort), /the disk is full/);
  assert.deepEqual(readdirSync(into), []);
});

test("a restore puts no table name from the copy into a statement, and takes a copy from before a table was added", async () => {
  const path = newPath("names.db");
  await snapshot(filled("DELETE"), path);
  const db = track(new sqlite.DatabaseSync(path));
  const hostile = 'x"; DROP TABLE users; --';
  db.exec(`CREATE TABLE "${hostile.replaceAll('"', '""')}" (a)`);
  db.exec("DROP TABLE staple_weeks");
  db.close();
  const { path: restored, rows } = await restoreBackup(path, newPath("into"));
  assert.equal(rows.users, 3);
  assert.ok(!(hostile in rows) && !("staple_weeks" in rows));
  const after = track(new sqlite.DatabaseSync(restored));
  assert.equal(after.prepare("SELECT count(*) AS n FROM users").get().n, 3);
  after.close();
});

test("a restore refuses a copy whose index does not match its table", async () => {
  const path = newPath("index.db");
  await snapshot(filled("DELETE"), path);
  const db = track(new sqlite.DatabaseSync(path));
  // The index keeps the entries made for household_id and is now said to be on another column.
  db.exec("PRAGMA writable_schema = ON");
  db.exec("UPDATE sqlite_master SET sql = 'CREATE INDEX recipes_household ON recipes(title)' WHERE name = 'recipes_household'");
  db.close();
  await assert.rejects(restoreBackup(path, newPath("into")), /The copy is damaged/);
});

test("a restore refuses a copy with a row that refers to a missing one", async () => {
  const path = newPath("orphan.db");
  await snapshot(filled("DELETE"), path);
  const db = track(new sqlite.DatabaseSync(path));
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("INSERT INTO recipes (household_id, title) VALUES (99, 'Stew')");
  db.close();
  await assert.rejects(restoreBackup(path, newPath("into")), /refer to missing rows/);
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
