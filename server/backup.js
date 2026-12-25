import { createHash } from "node:crypto";
import { createReadStream, existsSync, openAsBlob } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Read as a namespace because backup() is missing before Node 22.16.
import * as sqlite from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";
import { assertOnlySchema, assertSound, schemaTables, tablesIn } from "./backup-check.js";

// The daily copy of the database, kept off the host (docs/hosting.md, "Backups").
// This is the only file that talks to Azure Blob Storage.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RECENT = 2 * DAY;
// The temporary folder a copy is made in: mkdtemp adds six characters.
const WORK = "plannedplates-backup-";
const WORK_NAME = /^plannedplates-backup-[A-Za-z0-9]{6}$/;
// The longest one check may take, sending included.
const CHECK_LIMIT = 30 * 60_000;
// How far Azure's clock may be ahead of this one.
const CLOCKS_APART = 5 * 60_000;

// A copy is named by the UTC moment it was taken: plannedplates-20261225T060000Z.db
const nameOf = (time) => `plannedplates-${new Date(time).toISOString().replace(/[-:]|\.\d+/g, "")}.db`;

// Whether an entry in the storage's list can be a copy of the database: named
// as one, and the size of a SQLite file, which is whole pages of 512 bytes or
// a larger power of two.
const isCopy = ({ name, size }) => /^plannedplates-\d{8}T\d{6}Z\.db$/.test(name) && size >= 512 && size % 512 === 0;

// Writes the database open in `db` to a new file, as it stands at one moment,
// while the app goes on using it. backup() works on a thread of its own, a few
// pages at a time, and holds the database only for its last step, which waits
// for the disk. It is given the app's own connection: over a second one it
// starts again at every write the app makes.
export async function snapshot(db, path, backup = sqlite.backup) {
  if (backup) return startBackup(db, path, backup);
  // Node before 22.16: SQLite's other way to copy a database that is in use.
  // Nothing else runs until it is done. The host's Node has backup().
  db.prepare("VACUUM INTO ?").run(path);
}

// A write under way as the first pages are read makes SQLite answer "busy",
// which means "try again". Node tries again by itself only after that first
// step; at the first it rejects with a SQLite error whose code is 0. The app's
// transactions are over within one turn of the event loop, so a short wait does.
async function startBackup(db, path, backup) {
  for (let tries = 1; ; tries++) {
    try {
      await backup(db, path);
      return;
    } catch (err) {
      if (err.code !== "ERR_SQLITE_ERROR" || err.errcode !== 0) throw err;
      if (tries === 10) throw new Error("The database was busy each time a copy was started");
      await new Promise((done) => setTimeout(done, 100));
    }
  }
}

// Checks the copy at `path` in a worker thread, and rejects with what is wrong.
function checkCopy(path) {
  return new Promise((done, fail) => {
    const worker = new Worker(new URL("./backup-check.js", import.meta.url), { workerData: { copy: path } });
    worker.once("error", fail);
    worker.once("exit", (code) => (code === 0 ? done() : fail(new Error(`The check of the copy stopped with ${code}`))));
  });
}

// A container in Azure Blob Storage, reached as the web app's managed identity:
// the host hands out a short-lived token, so there is no key to keep. Errors
// carry a status and Azure's error code, never a header or a token.
export function createBlobStore({ containerUrl, identityEndpoint, identityHeader }) {
  async function send(what, url, options) {
    try {
      return await fetch(url, { redirect: "error", ...options });
    } catch (err) {
      throw new Error(`${what}: no answer (${err.cause?.code ?? err.name})`);
    }
  }

  async function ask(what, url, options) {
    const response = await send(what, url, options);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${what}: answered ${response.status} ${response.headers.get("x-ms-error-code") ?? ""}`.trimEnd());
    }
    return response;
  }

  async function headers() {
    const { protocol, hostname } = new URL(containerUrl);
    const azure = protocol === "https:" && hostname.endsWith(".blob.core.windows.net");
    if (!azure && hostname !== "127.0.0.1") throw new Error("BACKUP_CONTAINER_URL is not the https address of a blob container");
    if (!identityEndpoint || !identityHeader) throw new Error("The web app has no managed identity");
    const url = new URL(identityEndpoint);
    url.searchParams.set("resource", "https://storage.azure.com/");
    url.searchParams.set("api-version", "2019-08-01");
    const answer = await ask("Managed identity", url, {
      headers: { "x-identity-header": identityHeader },
      signal: AbortSignal.timeout(60_000),
    });
    // The error for text that is not JSON quotes the text.
    const { access_token: token } = await answer.json().catch(() => ({}));
    if (typeof token !== "string") throw new Error("Managed identity: the answer holds no token");
    return { authorization: `Bearer ${token}`, "x-ms-version": "2023-11-03", "x-ms-date": new Date().toUTCString() };
  }

  return {
    // The name, size and time of creation Azure gives for each blob. What it
    // does not give is NaN.
    async list(prefix) {
      const found = [];
      let marker = "";
      do {
        const url = new URL(containerUrl);
        url.search = new URLSearchParams({ restype: "container", comp: "list", prefix, ...(marker && { marker }) });
        const xml = await (await ask("Listing the copies", url, { headers: await headers(), signal: AbortSignal.timeout(60_000) })).text();
        // An answer that is not a list must not read as an empty container.
        if (!xml.includes("</EnumerationResults>")) throw new Error("Listing the copies: the answer is not a list");
        for (const [, blob] of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
          const text = (tag) => new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(blob)?.[1];
          found.push({ name: text("Name") ?? "", size: Number(text("Content-Length")), created: Date.parse(text("Creation-Time")) });
        }
        marker = /<NextMarker>([^<]+)<\/NextMarker>/.exec(xml)?.[1] ?? "";
      } while (marker);
      return found;
    },

    // The status of a request to download a blob; the blob itself is not read.
    async readStatus(name) {
      const response = await send("Asking for a copy", `${containerUrl.replace(/\/$/, "")}/${name}`, {
        headers: await headers(),
        signal: AbortSignal.timeout(60_000),
      });
      await response.body?.cancel();
      return response.status;
    },

    // One request, so the copy is there whole or not at all. Azure compares the
    // bytes it received with the MD5.
    async put(name, path) {
      const md5 = createHash("md5");
      await pipeline(createReadStream(path), md5);
      await ask("Sending the copy", `${containerUrl.replace(/\/$/, "")}/${name}`, {
        method: "PUT",
        headers: {
          ...(await headers()),
          "x-ms-blob-type": "BlockBlob",
          "content-type": "application/vnd.sqlite3",
          "content-md5": md5.digest("base64"),
          "if-none-match": "*",
        },
        body: await openAsBlob(path),
        signal: AbortSignal.timeout(10 * 60_000),
      });
    },
  };
}

// Takes a copy when the newest one in `store` is a day old. What is in the
// store decides, so a restart or a deploy neither skips a day nor adds a copy.
export function createBackups({ db, store, now = Date.now, log = console.error, tmp = tmpdir(), limit = CHECK_LIMIT, copyTo = snapshot }) {
  // When the newest copy known to be in the store was made; null when there
  // is none or the store could not be read.
  let newest = null;
  let running = null;
  let copying = false;

  const recent = () => newest !== null && now() - newest < RECENT;

  // Removes what a process that was stopped part way through a copy left. A
  // folder less than an hour old may belong to one that is still at it.
  async function removeStale() {
    for (const entry of await readdir(tmp, { withFileTypes: true })) {
      if (!entry.isDirectory() || !WORK_NAME.test(entry.name)) continue;
      const path = join(tmp, entry.name);
      const changed = await stat(path).catch((err) => {
        if (err.code !== "ENOENT") throw err;
      });
      // With no answer it has gone since the folder was read.
      if (changed && Date.now() - changed.mtimeMs > HOUR) await rm(path, { recursive: true, force: true });
    }
  }

  async function takeCopy() {
    // A check that ran out of time does not stop its copy.
    if (copying) throw new Error("the copy started by an earlier check has not finished");
    copying = true;
    let dir;
    try {
      dir = await mkdtemp(join(tmp, WORK));
      const path = join(dir, "copy.db");
      const taken = Math.floor(now() / 1000) * 1000;
      await copyTo(db, path);
      // A damaged copy is not sent, so it never counts as a backup.
      await checkCopy(path);
      await store.put(nameOf(taken), path);
      newest = taken;
    } finally {
      copying = false;
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }

  async function copyIfDue() {
    await removeStale().catch((err) => log("old copies not removed:", err.message));
    if (!store) throw new Error("BACKUP_CONTAINER_URL is not set");
    let found;
    try {
      found = await store.list("plannedplates-");
    } catch (err) {
      newest = null;
      throw err;
    }
    const times = found.filter(isCopy).map(({ created }) => created).filter((time) => time <= now() + CLOCKS_APART);
    newest = times.length ? Math.max(...times) : null;
    if (newest === null || now() - newest >= DAY) await takeCopy();
  }

  async function run() {
    let timer;
    const late = new Promise((done, fail) => {
      timer = setTimeout(() => fail(new Error("it was not over in the time allowed")), limit);
      timer.unref();
    });
    try {
      await Promise.race([copyIfDue(), late]);
    } catch (err) {
      log("backup failed:", err.message);
    } finally {
      clearTimeout(timer);
    }
    if (!recent()) log("NO RECENT BACKUP: no copy of the database from the last two days is known to be in storage.");
  }

  // One check at a time; a second call waits for the one under way.
  const check = () => (running ??= run().finally(() => (running = null)));

  return {
    recent,
    check,
    // Checks now and every hour. Returns a function that stops it. The timer
    // does not keep the process alive.
    start(repeat = setInterval, stopRepeating = clearInterval) {
      check();
      const timer = repeat(check, HOUR);
      timer.unref?.();
      return () => stopRepeating(timer);
    },
  };
}

// Checks a downloaded copy and puts it in `dir` under the name the server
// opens, with nobody signed in, no emailed link that works and no invitation
// open. Refuses a copy with anything in it the schema does not define, and
// refuses to replace a database that is already there. The work is done in a
// folder of its own, so a restore that fails leaves nothing behind. Returns the
// number of rows in each table, and nothing from the rows.
export async function restoreBackup(copy, dir, copyIn = copyFile) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "plannedplates.db");
  if (existsSync(path)) throw new Error(`There is already a database at ${path}`);
  const work = await mkdtemp(join(dir, "restoring-"));
  try {
    const working = join(work, "copy.db");
    await copyIn(copy, working);
    const rows = prepareRestored(working);
    await rename(working, path);
    return { path, rows };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// Ends every session, emailed link and open invitation in a restored database,
// and makes sure of it: some of them had ended after the copy was taken.
export function closeAccess(db) {
  db.exec("DELETE FROM sessions; DELETE FROM email_tokens; UPDATE invitations SET closed = 1 WHERE closed = 0;");
  const { n } = db
    .prepare("SELECT (SELECT count(*) FROM sessions) + (SELECT count(*) FROM email_tokens) + (SELECT count(*) FROM invitations WHERE closed = 0) AS n")
    .get();
  if (n) throw new Error("The copy still has a session, an email link or an open invitation");
}

function prepareRestored(path) {
  const db = new sqlite.DatabaseSync(path);
  try {
    // Before anything is changed in it.
    assertOnlySchema(db);
    // The host's network disk cannot hold a database in WAL mode.
    const { journal_mode: mode } = db.prepare("PRAGMA journal_mode = DELETE").get();
    if (mode !== "delete") throw new Error(`The copy stays in journal mode ${mode}`);
    // A copy from before a table was added is still good: the server adds it.
    assertSound(db, "integrity_check", ["households", "users", "sessions", "email_tokens", "invitations"]);
    if (db.prepare("PRAGMA foreign_key_check").all().length) throw new Error("The copy has rows that refer to missing rows");
    closeAccess(db);
    // Only names from the schema go into a statement, never one read from the file.
    const there = tablesIn(db);
    const known = schemaTables().filter((name) => there.includes(name));
    return Object.fromEntries(known.map((name) => [name, db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n]));
  } finally {
    db.close();
  }
}
