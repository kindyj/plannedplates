import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as sqlite from "node:sqlite";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/app.js";
import { assertOnlySchema } from "../server/backup-check.js";
import { closeAccess, createBackups, createBlobStore, restoreBackup, snapshot } from "../server/backup.js";
import { ADDED_COLUMNS, openDb } from "../server/db.js";
import { openDb as openDbBefore } from "./db-before-autoincrement.js";

// Everything here talks to a stand-in for the host's token service and for
// Azure Blob Storage, on this machine. Nothing calls Azure.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOUR = 3_600_000;
const START = Date.parse("2026-12-25T06:00:00Z");
const TOKEN = "stand-in-token";
const HEADER = "stand-in-identity-header";

let dir;
let copies; // where the copies are made, in place of the system's temporary folder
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
  copies = join(dir, "copies");
  mkdirSync(copies);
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
  const left = readdirSync(copies);
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(left, [], "every copy was removed");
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
    db.prepare("INSERT INTO invitations (token_hash, household_id, invited_by, email, created_at, expires_at, closed) VALUES (?, ?, ?, ?, 1, 9999999999999, ?)").run(`invitation${id}`, id, id, `guest${id}@example.com`, id === 3 ? 1 : 0);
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
  const backups = createBackups({ db, store, now: () => clock.now, log: (...words) => logged.push(words.join(" ")), tmp: copies, ...over });
  return { backups, clock, logged };
}

for (const journal of ["DELETE", "WAL"]) {
  test(`a copy sent to storage and restored holds every row of the database (${journal})`, async () => {
    const db = filled(journal);
    const { backups, logged } = backupsOf(db);
    await backups.check();
    assert.deepEqual(logged, []);
    assert.deepEqual([...blobs.keys()], ["plannedplates-20261225T060000Z.db"]);
    const { sessions, email_tokens: links, invitations, ...asCopied } = everything(db);
    assert.equal(sessions.rows.length, 3);
    assert.equal(links.rows.length, 3);
    assert.deepEqual(invitations.rows.map(({ closed }) => closed), [0, 0, 1]);
    // What happens after the copy is not in it.
    db.exec("DELETE FROM users WHERE id = 1");

    const download = newPath("download.db");
    writeFileSync(download, blobs.get("plannedplates-20261225T060000Z.db").bytes);
    const { path, rows } = await restoreBackup(download, newPath("restored"));
    assert.equal(rows.users, 3);
    assert.equal(rows.recipes, 3);
    const restored = track(new sqlite.DatabaseSync(path));
    assert.equal(restored.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    // Everything is as it was, except that nobody is signed in and no emailed link or invitation works.
    const expected = {
      ...asCopied,
      sessions: { ...sessions, rows: [] },
      email_tokens: { ...links, rows: [] },
      invitations: { ...invitations, rows: invitations.rows.map((row) => ({ ...row, closed: 1 })) },
    };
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

test("a copy started while a transaction is open is started again once it is over", { skip: !sqlite.backup && "this Node has no sqlite.backup" }, async () => {
  const db = filled("DELETE");
  const path = newPath("copy.db");
  db.exec("BEGIN IMMEDIATE");
  db.exec("INSERT INTO households (id) VALUES (50)");
  const refusals = [];
  await snapshot(db, path, async (...args) => {
    try {
      return await sqlite.backup(...args);
    } catch (err) {
      refusals.push([err.code, err.errcode]);
      db.exec("COMMIT");
      throw err;
    }
  });
  assert.deepEqual(refusals, [["ERR_SQLITE_ERROR", 0]]);
  const copy = track(new sqlite.DatabaseSync(path));
  assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.equal(copy.prepare("SELECT count(*) AS n FROM households WHERE id = 50").get().n, 1);
  copy.close();
});

test("a copy is not started again for ever, nor after any other error", async () => {
  let tries = 0;
  const failing = (errcode) => async () => {
    tries++;
    throw Object.assign(new Error("not an error"), { code: "ERR_SQLITE_ERROR", errcode });
  };
  await assert.rejects(snapshot(null, "", failing(0)), /busy each time/);
  assert.equal(tries, 10);
  tries = 0;
  await assert.rejects(snapshot(null, "", failing(13)), /not an error/);
  assert.equal(tries, 1);
});

test("a copy that never finishes is reported, and no second one is started beside it", async () => {
  let finish;
  let started = 0;
  const copyTo = () => {
    started++;
    return new Promise((done, fail) => (finish = fail));
  };
  const { backups, logged } = backupsOf(filled("DELETE"), { copyTo, limit: 500 });
  await backups.check();
  assert.deepEqual(logged.map((line) => line.split(":")[0]), ["backup failed", "NO RECENT BACKUP"]);
  assert.match(logged[0], /not over in the time allowed/);
  await until(() => started);
  await backups.check();
  assert.equal(started, 1);
  assert.match(logged.at(-1), /^NO RECENT BACKUP/);
  finish(new Error("stopped"));
  await until(() => !readdirSync(copies).length);
  backups.check();
  await until(() => started === 2);
  assert.equal(started, 2, "the next one starts once the first is over");
  finish(new Error("stopped"));
  await until(() => !readdirSync(copies).length);
});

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
  const folder = (name) => join(tmp, name);
  const stale = folder("plannedplates-backup-aB3xY9");
  const underWay = folder("plannedplates-backup-Zz00aa");
  const others = ["something-else", "plannedplates-backup-notes", "plannedplates-backup-longer1", "plannedplates-backup-a_b-c1", "my-plannedplates-backup-aB3xY9"].map(folder);
  for (const path of [stale, underWay, ...others]) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "copy.db"), "part of a copy");
  }
  const file = folder("plannedplates-backup-aFile1");
  writeFileSync(file, "a plain file");
  const twoHoursAgo = Date.now() / 1000 - 7200;
  for (const path of [stale, file, ...others]) utimesSync(path, twoHoursAgo, twoHoursAgo);
  const { backups, logged } = backupsOf(filled("DELETE"), { tmp });
  await backups.check();
  assert.equal(existsSync(stale), false);
  for (const path of [underWay, file, ...others]) assert.equal(existsSync(path), true, path);
  assert.deepEqual(logged, []);
});

test("a folder that goes while the temporary folder is being tidied does not stop the tidying", async (t) => {
  const tmp = newPath("tmp");
  const [gone, stale] = ["plannedplates-backup-aaaaaa", "plannedplates-backup-bbbbbb"].map((name) => join(tmp, name));
  const twoHoursAgo = Date.now() / 1000 - 7200;
  for (const path of [gone, stale]) {
    mkdirSync(path, { recursive: true });
    utimesSync(path, twoHoursAgo, twoHoursAgo);
  }
  const { backups, logged } = backupsOf(filled("DELETE"), { tmp });
  const { readdir } = fsPromises;
  t.mock.method(fsPromises, "readdir", async (path, ...rest) => {
    const found = await readdir(path, ...rest);
    if (path === tmp) rmSync(gone, { recursive: true, force: true });
    return found;
  });
  syncBuiltinESMExports();
  try {
    await backups.check();
    assert.ok(fsPromises.readdir.mock.callCount() > 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(stale), false);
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
  const free = await listen(() => {});
  const { port } = free.address();
  await new Promise((done) => free.close(done));
  // The server is stopped while it may still be tidying up, so what it leaves
  // is in a folder of the test's own.
  const tmp = newPath("tmp");
  mkdirSync(tmp);
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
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
    // Storage has the copy a moment before the server has its answer.
    let read;
    for (let tries = 0; read !== '{"recent":true}' && tries < 200; tries++) {
      read = await (await fetch(`http://127.0.0.1:${port}/api/backup`)).text();
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.equal(read, '{"recent":true}');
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

test("no error holds a token, even one that cannot be sent", async () => {
  let answer;
  const host = await listen((req, res) => res.end(answer));
  const identityEndpoint = `http://127.0.0.1:${host.address().port}/token`;
  const odd = createBlobStore({ containerUrl: `${base}/backups`, identityEndpoint, identityHeader: HEADER });
  const file = newPath("a.db");
  writeFileSync(file, "a copy");
  try {
    for (answer of [JSON.stringify({ access_token: "secret-part\nsecret-rest" }), "secret-part, not JSON", '{"other":"secret-part"}']) {
      for (const call of [() => odd.list("plannedplates-"), () => odd.put(NAME, file), () => odd.readStatus(NAME)]) {
        await assert.rejects(call, (err) => !/secret/.test(`${err.stack} ${err.cause}`));
      }
    }
  } finally {
    host.closeAllConnections();
    host.close();
  }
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

// A copy with a change made to it, at the path returned.
async function changedCopy(change) {
  const path = newPath("changed.db");
  await snapshot(filled("DELETE"), path);
  const db = track(new sqlite.DatabaseSync(path));
  change(db);
  db.close();
  return path;
}

test("a restore takes a copy from before a table, an index or a column was added", async () => {
  const { rows } = await restoreBackup(
    await changedCopy((db) => {
      db.exec("DROP TABLE staple_weeks; DROP INDEX invitations_sender; DROP INDEX ai_calls_user_day; DROP INDEX extras_entry");
      for (const [table, column] of ADDED_COLUMNS) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }),
    newPath("into"),
  );
  assert.equal(rows.users, 3);
  assert.ok(!("staple_weeks" in rows));
});

test("a restore refuses a copy without a column that was there from the start", async () => {
  const path = await changedCopy((db) => db.exec("ALTER TABLE recipes DROP COLUMN steps"));
  await assert.rejects(restoreBackup(path, newPath("into")), /that is not in the schema/);
});

// users and plan_entries have columns in ADDED_COLUMNS beside these.
for (const [table, column] of [["users", "email_verified_at"], ["plan_entries", "note"]]) {
  test(`a restore refuses a copy whose ${table} table lacks ${column}`, async () => {
    const path = await changedCopy((db) => db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`));
    await assert.rejects(restoreBackup(path, newPath("into")), /that is not in the schema/);
  });
}

// The check, given what server/db.js defines with one table's statement altered.
// SQLite itself will not read some of these from a file.
function checkAltered(table, from, to) {
  const db = track(openDb(":memory:"));
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema").all();
  const object = objects.find(({ name }) => name === table);
  assert.ok(object.sql.includes(from), `${table} has ${from}`);
  object.sql = object.sql.replace(from, () => to);
  assertOnlySchema({ prepare: () => ({ all: () => objects }) });
}

test("the schema check reads as space what SQLite reads as space", () => {
  for (const space of ["\t", "\n", "\r", "\f", " \v", "\f\v ", "\t\v ", "\n\v ", "\r\v ", "\r\n\v ", " \ufeff", "/* a note */", " -- a note\n"]) {
    assert.doesNotThrow(() => checkAltered("users", "email TEXT NOT", `email TEXT${space}NOT`), JSON.stringify(space));
  }
});

test("the schema check reads nothing else as space", () => {
  const refused = (written) => assert.throws(() => checkAltered("users", "email TEXT NOT", `email TEXT${written}NOT`), /not in the schema/, JSON.stringify(written));
  // A vertical tab is space only when it follows other space.
  refused("\v");
  for (const other of ["\u0085", "\u00a0", "\u1680", "\u2003", "\u2028", "\u3000"]) {
    // Between two words, and on its own between two spaces.
    refused(other);
    refused(` ${other} `);
  }
  // A byte order mark is not the start of a run of space.
  refused(" \ufeff\v");
  // A byte order mark that ends a word is part of it.
  assert.throws(() => checkAltered("users", "email TEXT NOT", "email TEXT\ufeff NOT"), /not in the schema/);
});

test("the schema check reads only ASCII letters the same in either case", () => {
  assert.doesNotThrow(() => checkAltered("sessions", "token_hash", "TOKEN_HASH"));
  // U+212A, the kelvin sign, is a small k to JavaScript and not to SQLite.
  assert.throws(() => checkAltered("sessions", "token_hash", "to\u212Aen_hash"), /not in the schema/);
});

test("the schema check reads a plain name the same quoted, and a quoted value as written", () => {
  assert.doesNotThrow(() => checkAltered("sessions", "token_hash", '"TOKEN_HASH"'));
  assert.throws(() => checkAltered("plan_entries", "DEFAULT 'main'", "DEFAULT 'Main'"), /not in the schema/);
});

test("the schema check refuses a copy whose table is declared differently before its columns", () => {
  assert.throws(() => checkAltered("users", "CREATE TABLE users", "CREATE TEMP TABLE users"), /not in the schema/);
});

test("the schema check refuses a copy whose table is declared differently after its columns", () => {
  assert.throws(() => checkAltered("users", "joined_at INTEGER NOT NULL DEFAULT 0)", "joined_at INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID"), /not in the schema/);
});

test("the schema check refuses a column or a constraint that is there twice", () => {
  assert.throws(() => checkAltered("recipes", "title TEXT NOT NULL,", "title TEXT NOT NULL, title TEXT NOT NULL,"), /not in the schema/);
  const key = "PRIMARY KEY (household_id, week_start, key)";
  assert.throws(() => checkAltered("grocery_checks", key, `${key}, ${key}`), /not in the schema/);
});

test("the schema check lets a column be absent only from the table it was added to", () => {
  // user_id was added to ai_calls; these two tables have had it from the start.
  for (const table of ["sessions", "email_tokens"]) {
    assert.throws(() => checkAltered(table, "user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,", ""), /not in the schema/, table);
  }
  const key = ",\n  PRIMARY KEY (household_id, week_start, key)";
  assert.throws(() => checkAltered("grocery_checks", key, ""), /not in the schema/);
});

// The check, given what server/db.js defines with other values for one object.
function checkChanged(name, change) {
  const db = track(openDb(":memory:"));
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema").all();
  const at = objects.findIndex((object) => object.name === name);
  assert.ok(at >= 0, `there is ${name}`);
  objects[at] = { ...objects[at], ...change };
  assertOnlySchema({ prepare: () => ({ all: () => objects }) });
}

test("the schema check reads a quoted value that is more than one word as written", () => {
  assert.throws(() => checkAltered("recipes", "steps TEXT", '"steps TEXT"'), /not in the schema/);
});

test("the schema check refuses a copy with an object that is on another table", () => {
  for (const name of ["recipes", "recipes_household", "sqlite_autoindex_sessions_1"]) {
    assert.doesNotThrow(() => checkChanged(name, {}), name);
    assert.throws(() => checkChanged(name, { tbl_name: "users" }), /not in the schema/, name);
  }
});

test("the schema check refuses a copy with an object that is of another type", () => {
  for (const [name, type] of [["recipes", "view"], ["recipes_household", "trigger"], ["sqlite_autoindex_sessions_1", "table"]]) {
    assert.throws(() => checkChanged(name, { type }), /not in the schema/, name);
  }
});

test("the schema check lets the columns of a table, and not of an index, be in another order", () => {
  // recipes.servings, moved to before title.
  const db = track(openDb(":memory:"));
  const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'recipes'").get();
  const moved = sql.replace("servings INTEGER,", "").replace("title TEXT NOT NULL,", "servings INTEGER, title TEXT NOT NULL,");
  assert.notEqual(moved, sql);
  assert.doesNotThrow(() => checkChanged("recipes", { sql: moved }));
  assert.throws(() => checkAltered("plan_household_date", "(household_id, date)", "(date, household_id)"), /not in the schema/);
});

test("the schema check takes an object with no statement only where the schema has none", () => {
  // SQLite keeps no statement for an index it makes for a key.
  const made = "sqlite_autoindex_sessions_1";
  assert.doesNotThrow(() => checkChanged(made, { sql: null }));
  assert.throws(() => checkChanged(made, { sql: "CREATE INDEX x ON sessions(user_id)" }), /not in the schema/);
  for (const name of ["recipes", "recipes_household"]) assert.throws(() => checkChanged(name, { sql: null }), /not in the schema/, name);
});

test("the schema check refuses a copy that defines something twice", () => {
  const db = track(openDb(":memory:"));
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema").all();
  for (const name of ["recipes", "recipes_household"]) {
    const object = objects.find((found) => found.name === name);
    // The second has the same statement, or one that differs only in its spacing.
    for (const again of [object, { ...object, sql: `${object.sql} ` }]) {
      assert.throws(() => assertOnlySchema({ prepare: () => ({ all: () => [...objects, again] }) }), /^Error: The copy defines something twice$/, name);
    }
  }
});

test("the schema check ends a -- comment at a line feed and nowhere else", () => {
  const written = (text) => () => checkAltered("users", "email TEXT NOT", `email TEXT${text}NOT`);
  for (const other of ["\r", "\f", "\v", "\u0085", "\u2028", "\u2029"]) {
    assert.doesNotThrow(written(` -- a note${other}more of it\n`), JSON.stringify(other));
  }
  assert.throws(written(" -- a note\nmore "), /not in the schema/);
});

test("a restore's refusal names the kind of thing with the right article", () => {
  for (const [type, said] of [["table", "a table"], ["index", "an index"], ["trigger", "a trigger"], ["view", "a view"]]) {
    const objects = [{ type, name: "spare", tbl_name: "spare", sql: null }];
    assert.throws(() => assertOnlySchema({ prepare: () => ({ all: () => objects }) }), { message: `The copy has ${said} that is not in the schema: "spare"` });
  }
});

test("a name goes into a restore's message with its control characters written out", async () => {
  const plain = (...written) => (err) => {
    assert.doesNotMatch(err.message, /\p{Cc}/u);
    for (const text of written) assert.ok(err.message.includes(text), err.message);
    return true;
  };
  const name = "a\u001b\u007f\u009bz";
  const table = (db) => db.exec(`CREATE TABLE "${name}" (a)`);
  await assert.rejects(restoreBackup(await changedCopy(table), newPath("into")), plain("table", "a\\u001b\\u007f\\u009bz"));
  // A statement SQLite cannot read: its own message names the table.
  const unreadable = await changedCopy((db) => {
    table(db);
    rewrite("UPDATE sqlite_schema SET sql = 'CREATE TABLE ???' WHERE name LIKE 'a%z'")(db);
  });
  await assert.rejects(restoreBackup(unreadable, newPath("into")), plain("malformed", "a\\u001b\\u007f\\u009bz"));
  // What kind of thing it is comes from the file as well.
  const objects = [{ type: "ta\u009bble", name: "spare", tbl_name: "spare", sql: null }];
  assert.throws(() => assertOnlySchema({ prepare: () => ({ all: () => objects }) }), plain("ta\\u009bble"));
  objects[0].type = null;
  assert.throws(() => assertOnlySchema({ prepare: () => ({ all: () => objects }) }), /that is not in the schema/);
});

test("a restore takes a copy of a database that began as an older version", async () => {
  const path = newPath("older.db");
  openDbBefore(path, "DELETE").close();
  const db = track(openDb(path, "DELETE"));
  const copy = newPath("copy.db");
  await snapshot(db, copy);
  assert.equal((await restoreBackup(copy, newPath("into"))).rows.users, 0);
});

const SPARE = "CREATE TRIGGER spare AFTER DELETE ON sessions BEGIN INSERT INTO sessions VALUES (old.token_hash, old.user_id, old.expires_at); END";
const rewrite = (sql) => (db) => {
  db.exec("PRAGMA writable_schema = ON");
  db.exec(sql);
};
for (const [what, change] of [
  ["a table", (db) => db.exec('CREATE TABLE "x""; DROP TABLE users; --" (a)')],
  ["a view", (db) => db.exec("CREATE VIEW everyone AS SELECT * FROM users")],
  ["an index", (db) => db.exec("CREATE INDEX extra ON users(created_at)")],
  ["a trigger", (db) => db.exec(SPARE)],
  [
    "a trigger renamed to look like SQLite's own",
    (db) => {
      db.exec(SPARE);
      rewrite("UPDATE sqlite_schema SET name = 'sqlite_spare', sql = replace(sql, 'spare', 'sqlite_spare') WHERE name = 'spare'")(db);
    },
  ],
  [
    "a trigger with the name of a table",
    (db) => {
      db.exec(SPARE);
      rewrite("UPDATE sqlite_schema SET name = 'sessions', sql = replace(sql, 'spare', 'sessions') WHERE name = 'spare'")(db);
    },
  ],
  ["another column", (db) => db.exec("ALTER TABLE users ADD COLUMN extra TEXT")],
  ["another default", rewrite("UPDATE sqlite_schema SET sql = replace(sql, 'closed INTEGER NOT NULL DEFAULT 0', 'closed INTEGER NOT NULL DEFAULT 1') WHERE name = 'invitations'")],
  ["an index on another column", rewrite("UPDATE sqlite_schema SET sql = 'CREATE INDEX recipes_household ON recipes(title)' WHERE name = 'recipes_household'")],
]) {
  test(`a restore refuses a copy with ${what} the schema does not define`, async () => {
    const path = await changedCopy(change);
    const into = newPath("into");
    await assert.rejects(restoreBackup(path, into), /that is not in the schema/);
    assert.deepEqual(readdirSync(into), []);
  });
}

for (const [what, trigger] of [
  ["a session", "BEFORE DELETE ON sessions"],
  ["an emailed link", "BEFORE DELETE ON email_tokens"],
  ["an open invitation", "BEFORE UPDATE ON invitations"],
]) {
  test(`a restore does not go on when ${what} is still there`, () => {
    const db = filled("DELETE");
    db.exec(`CREATE TRIGGER keep ${trigger} BEGIN SELECT RAISE(IGNORE); END`);
    assert.throws(() => closeAccess(db), /still has a session, an email link or an open invitation/);
  });
}

test("a restore refuses a copy whose index does not match its table", async () => {
  const say = (column) => rewrite(`UPDATE sqlite_schema SET sql = 'CREATE INDEX recipes_household ON recipes(${column})' WHERE name = 'recipes_household'`);
  // A row put in while the index is said to be on another column.
  const path = await changedCopy(say("title"));
  for (const change of [(db) => db.exec("INSERT INTO recipes (household_id, title) VALUES (1, 'Stew')"), say("household_id")]) {
    const db = track(new sqlite.DatabaseSync(path));
    change(db);
    db.close();
  }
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
