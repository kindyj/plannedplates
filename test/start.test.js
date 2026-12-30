import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openDb } from "../server/db.js";
import { listen } from "./listen.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function freePort() {
  const probe = await listen({ listen: (...args) => createServer((req, res) => res.end()).listen(...args) });
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

test("the server takes the old marks as ordered once it has started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plates-start-"));
  const db = openDb(join(dir, "plannedplates.db"));
  let child;
  let exited;
  try {
    // A typed meal's mark for the whole week, stored without the column that says it has been looked at.
    db.exec("INSERT INTO households (id) VALUES (1)");
    db.exec("INSERT INTO plan_entries (household_id, date, slot, title) VALUES (1, '2026-12-07', 'dinner', 'Pizza')");
    db.exec("INSERT INTO grocery_ordered (household_id, week_start, key) VALUES (1, '2026-12-07', 'pizza|')");
    const marks = () => db.prepare("SELECT count(*) AS n FROM grocery_ordered").get().n;

    const port = await freePort();
    child = spawn(process.execPath, ["server/index.js"], {
      cwd: root,
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_URL: "http://plates.test", DATA_DIR: dir, FAKE_MAIL: "1", FAKE_AI: "1", BACKUP_CONTAINER_URL: "" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let said = "";
    child.stderr.on("data", (text) => (said += text));
    exited = new Promise((done) => child.once("exit", done));
    for (const until = Date.now() + 20_000; marks() > 0; await wait(100)) {
      assert.ok(Date.now() < until && child.exitCode === null, `The mark is still there. ${said}`);
    }
  } finally {
    child?.kill();
    await exited;
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
