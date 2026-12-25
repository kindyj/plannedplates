import { createHash } from "node:crypto";
import { constants, createReadStream, openAsBlob } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Read as a namespace because backup() is missing before Node 22.16.
import * as sqlite from "node:sqlite";
import { pipeline } from "node:stream/promises";

// The daily copy of the database, kept off the host (docs/hosting.md, "Backups").
// This is the only file that talks to Azure Blob Storage.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RECENT = 2 * DAY;

// A copy is named by the UTC moment it was taken: plannedplates-20261225T060000Z.db
const nameOf = (time) => `plannedplates-${new Date(time).toISOString().replace(/[-:]|\.\d+/g, "")}.db`;
const NAME = /^plannedplates-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\.db$/;
const timeOf = (name) => {
  const m = NAME.exec(name);
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : NaN;
};

// Writes the database open in `db` to a new file, as it stands at one moment,
// while the app goes on using it.
export async function snapshot(db, path, backup = sqlite.backup) {
  if (backup) await backup(db, path);
  // Node before 22.16: SQLite's other way to copy a database that is in use.
  else db.prepare("VACUUM INTO ?").run(path);
}

function assertSound(db, check) {
  const [found] = db.prepare(`PRAGMA ${check}`).all();
  if (found[check] !== "ok") throw new Error(`The copy is damaged: ${found[check]}`);
}

// A container in Azure Blob Storage, reached as the web app's managed identity:
// the host hands out a short-lived token, so there is no key to keep. Errors
// carry a status and Azure's error code, never a header or a token.
export function createBlobStore({ containerUrl, identityEndpoint, identityHeader }) {
  async function ask(what, url, options) {
    let response;
    try {
      response = await fetch(url, { redirect: "error", ...options });
    } catch (err) {
      throw new Error(`${what}: no answer (${err.cause?.code ?? err.name})`);
    }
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
    const { access_token: token } = await answer.json();
    return { authorization: `Bearer ${token}`, "x-ms-version": "2023-11-03", "x-ms-date": new Date().toUTCString() };
  }

  return {
    async list(prefix) {
      const names = [];
      let marker = "";
      do {
        const url = new URL(containerUrl);
        url.search = new URLSearchParams({ restype: "container", comp: "list", prefix, ...(marker && { marker }) });
        const xml = await (await ask("Listing the copies", url, { headers: await headers(), signal: AbortSignal.timeout(60_000) })).text();
        // An answer that is not a list must not read as an empty container.
        if (!xml.includes("</EnumerationResults>")) throw new Error("Listing the copies: the answer is not a list");
        names.push(...[...xml.matchAll(/<Name>([^<]*)<\/Name>/g)].map((m) => m[1]));
        marker = /<NextMarker>([^<]+)<\/NextMarker>/.exec(xml)?.[1] ?? "";
      } while (marker);
      return names;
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
export function createBackups({ db, store, now = Date.now, log = console.error }) {
  // When the newest copy known to be in the store was taken; null when there
  // is none or the store could not be read.
  let newest = null;
  let running = null;

  const recent = () => newest !== null && now() - newest < RECENT;

  async function takeCopy() {
    const dir = await mkdtemp(join(tmpdir(), "plannedplates-backup-"));
    try {
      const path = join(dir, "copy.db");
      const taken = Math.floor(now() / 1000) * 1000;
      await snapshot(db, path);
      // A damaged copy is not sent, so it never counts as a backup.
      const copy = new sqlite.DatabaseSync(path);
      try {
        assertSound(copy, "quick_check");
      } finally {
        copy.close();
      }
      await store.put(nameOf(taken), path);
      newest = taken;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function run() {
    try {
      if (!store) throw new Error("BACKUP_CONTAINER_URL is not set");
      let names;
      try {
        names = await store.list("plannedplates-");
      } catch (err) {
        newest = null;
        throw err;
      }
      const times = names.map(timeOf).filter((time) => time <= now());
      newest = times.length ? Math.max(...times) : null;
      if (newest === null || now() - newest >= DAY) await takeCopy();
    } catch (err) {
      log("backup failed:", err.message);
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
    start() {
      check();
      const timer = setInterval(check, HOUR);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

// Checks a downloaded copy and puts it in `dir` under the name the server
// opens. Refuses to replace a database that is already there. Returns the
// number of rows in each table, and nothing from the rows.
export async function restoreBackup(copy, dir) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "plannedplates.db");
  await copyFile(copy, path, constants.COPYFILE_EXCL);
  try {
    const db = new sqlite.DatabaseSync(path);
    try {
      // The host's network disk cannot hold a database in WAL mode.
      db.exec("PRAGMA journal_mode = DELETE");
      assertSound(db, "integrity_check");
      if (db.prepare("PRAGMA foreign_key_check").all().length) throw new Error("The copy has rows that refer to missing rows");
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all();
      if (!tables.some(({ name }) => name === "users")) throw new Error("The copy is not a PlannedPlates database");
      return { path, rows: Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n])) };
    } finally {
      db.close();
    }
  } catch (err) {
    await rm(path, { force: true });
    throw err;
  }
}
