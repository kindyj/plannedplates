import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/app.js";
import { commit } from "../server/commit.js";
import { openDb } from "../server/db.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", ["-C", root, ...args], { maxBuffer: 1 << 28 });

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

// Starts the server in `dir` as the host does, and gives what GET /api/build answers.
async function buildReportedBy(dir) {
  const port = await freePort();
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: dir,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", PUBLIC_URL: "http://plates.test", DATA_DIR: join(dir, "data"), FAKE_MAIL: "1", FAKE_AI: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((done) => child.once("exit", done));
  try {
    let said = "";
    await new Promise((done, fail) => {
      child.stdout.on("data", (text) => {
        said += text;
        if (said.includes("is listening")) done();
      });
      child.stderr.on("data", (text) => (said += text));
      exited.then((code) => fail(new Error(`The server stopped with ${code}: ${said}`)));
    });
    const answer = await fetch(`http://127.0.0.1:${port}/api/build`);
    assert.equal(answer.status, 200);
    return await answer.json();
  } finally {
    child.kill();
    await exited;
  }
}

// scripts/deploy.sh sends `git archive HEAD`, so this reads the committed files.
test("the archive a deploy sends starts a server that names the commit it was made from", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plates-build-"));
  try {
    execFileSync("tar", ["-xf", "-"], { cwd: dir, input: git("archive", "--format=tar", "HEAD") });
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");
    assert.deepEqual(await buildReportedBy(dir), { commit: git("rev-parse", "HEAD").toString().trim() });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server started from a checkout names no commit", () => {
  assert.equal(commit, null);
});

test("the build is read without signing in and is never cached", async () => {
  const id = "0123456789abcdef0123456789abcdef01234567";
  const db = openDb(":memory:");
  const app = createApp({ db, mailer: { send: async () => {} }, publicUrl: "http://plates.test", commit: id });
  const site = await new Promise((done) => {
    const s = app.listen(0, "127.0.0.1", () => done(s));
  });
  try {
    const answer = await fetch(`http://127.0.0.1:${site.address().port}/api/build`);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get("cache-control"), "no-store");
    assert.equal(await answer.text(), `{"commit":"${id}"}`);
  } finally {
    await new Promise((done) => site.close(done));
    db.close();
  }
});
