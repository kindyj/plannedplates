import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// Runs commands of docs/hosting.md ("Unattended deploys") as they are written
// there, in a repository made for the test: the condition on a database change,
// with a stand-in for `curl`, and the checks after a failed deploy. The rules
// there that are only text are read. Nothing here calls the site.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// On Windows a plain "bash" can be the Linux subsystem's; Git's own is wanted.
const bash = process.platform === "win32" ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe") : "bash";

const document = readFileSync(join(root, "docs", "hosting.md"), "utf8").replaceAll("\r\n", "\n");
const section = document.split("\n## Unattended deploys\n")[1].split("\n## ")[0];
const conditions = section.split("\n### Conditions\n")[1].split("\n### ")[0];
const blocksOf = (text) => Array.from(text.matchAll(/^ *```(?:bash|sh)\n([\s\S]*?)^ *```$/gm), (block) => block[1]);
const judges = (block) => block.includes("server/db.js");
const [condition] = blocksOf(conditions).filter(judges);
const failed = section.split("\n### After a failed deploy\n")[1];

// The stand-in writes its arguments down and answers as -w would have it.
const CURL = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$CALLED"
while [ "$#" -gt 1 ] && [ "$1" != -w ]; do shift; done
format=$2
printf '%s' "$BODY\${format//'%{http_code}'/$CODE}"
exit "$EXIT"
`;

// A shell may put its own folders ahead of an inherited PATH, so the script
// puts the stand-in first itself and stops unless that is the curl it would run.
const SCRIPT = `set -u
PATH="$(cd ../bin && pwd):$PATH"
[ "$(command -v curl)" = "$(cd ../bin && pwd)/curl" ] || exit 99
${condition}`;

let dir;
let repo;
const commits = {};
before(() => {
  dir = mkdtempSync(join(tmpdir(), "plates-deploy-"));
  repo = join(dir, "repo");
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(repo, "server"), { recursive: true });
  writeFileSync(join(dir, "bin", "curl"), CURL);
  chmodSync(join(dir, "bin", "curl"), 0o755);
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "--quiet");
  const commit = (name, change) => {
    change();
    git("add", "--all");
    git("commit", "--quiet", "--allow-empty", "-m", name);
    commits[name] = git("rev-parse", "HEAD");
  };
  commit("live", () => writeFileSync(join(repo, "server", "db.js"), "one\n"));
  // Another file of server/, which stays when db.js is gone.
  commit("same", () => writeFileSync(join(repo, "server", "other.js"), "other\n"));
  commit("changed", () => writeFileSync(join(repo, "server", "db.js"), "two\n"));
  commit("removed", () => rmSync(join(repo, "server", "db.js")));
  git("checkout", "--quiet", commits.same);
  commit("moved", () => renameSync(join(repo, "server", "db.js"), join(repo, "server", "schema.js")));
  commit("after", () => writeFileSync(join(repo, "server", "other.js"), "after\n"));
  git("checkout", "--quiet", commits.moved);
});
after(() => rmSync(dir, { recursive: true, force: true }));

function database({ live = commits.live, main = commits.changed, body = '{"recent":true}', code = "200", exit = "0" } = {}) {
  const called = join(dir, "called.txt");
  rmSync(called, { force: true });
  const done = spawnSync(bash, ["-c", SCRIPT], {
    cwd: repo,
    encoding: "utf8",
    // The proxy is a port nothing answers on, should a real curl ever be run.
    env: { ...process.env, https_proxy: "http://127.0.0.1:9", LIVE: live, MAIN: main, CALLED: called.replaceAll("\\", "/"), BODY: body, CODE: code, EXIT: exit },
  });
  assert.equal(done.status, 0, done.stderr);
  return { said: done.stdout.trim(), asked: existsSync(called) ? readFileSync(called, "utf8").split("\n").slice(0, -1) : null };
}

test("no list of changes makes a deploy wait for the owner", () => {
  assert.doesNotMatch(section, /^#+ .*hold list/im);
  assert.doesNotMatch(section, /\bfor\s+\w+\s+in\b/);
  assert.doesNotMatch(section, /waits for the owner/i);
});

test("one block judges a database change, and it is one of the conditions", () => {
  assert.deepEqual(blocksOf(section).filter(judges), [condition]);
  assert.match(conditions, /^It must print `database: may deploy`\./m);
});

test("the comparison of server/db.js does not follow renames", () => {
  assert.match(condition, /\$\(git diff --name-only --no-renames --text --no-ext-diff --no-textconv "\$\{LIVE:\?\}" "\$MAIN" -- server\/db\.js\)/);
});

test("an unchanged server/db.js may deploy, and the site is not asked", () => {
  assert.deepEqual(database({ main: commits.same, body: '{"recent":false}' }), { said: "database: may deploy", asked: null });
});

test("a changed server/db.js may deploy when the site says there is a recent backup", () => {
  const { said, asked } = database();
  assert.equal(said, "database: may deploy");
  assert.deepEqual(asked, ["-sS", "--max-time", "60", "-w", " %{http_code}", "https://plannedplates.com/api/backup"]);
});

for (const [what, answer] of [
  ["there is no recent backup", { body: '{"recent":false}' }],
  ["the status is another", { code: "503" }],
  ["there is text before a true answer", { body: 'x{"recent":true}' }],
  ["there is text after a true answer", { body: '{"recent":true}x' }],
  ["there is text after the status", { code: "200x" }],
  ["the answer holds more than the one field", { body: '{"recent":true,"other":1}' }],
  ["the status is another success", { code: "201" }],
  ["the answer is spaced out", { body: '{"recent": true}' }],
  ["the answer is in capitals", { body: '{"recent":TRUE}' }],
  ["there is no answer", { body: "", code: "000", exit: "28" }],
  ["curl fails after a true answer", { exit: "18" }],
]) {
  test(`a changed server/db.js is not deployed when ${what}`, () => {
    assert.equal(database(answer).said, "database: NO DEPLOY");
  });
}

test("nothing is deployed when git cannot compare, or server/db.js is gone or moved", () => {
  assert.equal(database({ live: "0".repeat(40) }).said, "database: NO DEPLOY");
  assert.equal(database({ main: commits.removed }).said, "database: NO DEPLOY");
  assert.equal(database({ main: commits.moved }).said, "database: NO DEPLOY");
});

// Runs the one command after a failed deploy that prints `line`.
function says(line, ids) {
  const blocks = blocksOf(failed).filter((block) => block.includes(`echo ${line}\n`));
  assert.equal(blocks.length, 1);
  const env = { ...process.env, ...ids };
  const done = spawnSync(bash, ["-c", blocks[0]], { cwd: repo, encoding: "utf8", env });
  assert.equal(done.error, undefined);
  return done.stdout.trim();
}
const short = (id) => id.slice(0, 7);
const unknown = "0".repeat(40);

test("a failed deploy is recovered when its commit or a later one is live", () => {
  const recovered = (SENT, LIVE) => says("recovered", { SENT, LIVE });
  assert.equal(recovered(commits.same, commits.same), "recovered");
  assert.equal(recovered(commits.same, commits.changed), "recovered");
  assert.equal(recovered(commits.changed, commits.same), "");
  assert.equal(recovered(commits.changed, commits.moved), "");
  assert.equal(recovered(unknown, commits.same), "");
  assert.equal(recovered("", commits.same), "");
});

test("a retry is of the commit that failed", () => {
  const same = (SENT, MAIN) => says('"same commit"', { SENT, MAIN });
  assert.match(failed, /This must print `same commit`:$/m);
  assert.equal(same(commits.same, commits.same), "same commit");
  assert.equal(same(short(commits.same), commits.same), "same commit");
  assert.equal(same(commits.same, commits.changed), "");
  assert.equal(same(commits.changed, commits.same), "");
  assert.equal(same(unknown, unknown), "");
  assert.equal(same("", ""), "");
});

const fixed = (SENT, FIX, MAIN) => says('"fix is on main"', { SENT, FIX, MAIN });

test("a fix is a later commit that holds the failed one and is on main", () => {
  assert.match(failed, /This must print `fix is on main`:$/m);
  assert.equal(fixed(commits.same, commits.changed, commits.removed), "fix is on main");
  assert.equal(fixed(commits.same, commits.changed, commits.changed), "fix is on main");
  assert.equal(fixed(commits.same, commits.same, commits.removed), "", "the failed commit itself");
  assert.equal(fixed(commits.changed, commits.same, commits.removed), "", "an older commit");
  assert.equal(fixed(commits.same, commits.moved, commits.removed), "", "a commit that is not on main");
});

test("the two commits are compared by their full ids", () => {
  const sent = commits.moved; // the commit checked out
  const main = commits.after;
  assert.equal(fixed(short(sent), short(main), main), "fix is on main");
  assert.equal(fixed(sent, short(sent), main), "");
  assert.equal(fixed(sent, "HEAD", main), "");
  assert.equal(fixed(short(sent), sent, main), "");
  for (const fix of [sent, short(sent), "HEAD", main]) assert.equal(fixed(sent, fix, sent), "");
  assert.equal(fixed(sent, unknown, main), "");
  assert.equal(fixed(unknown, main, main), "");
  assert.equal(fixed(sent, "", main), "");
  // The other comparisons imply this one, so no case can show it on its own.
  assert.match(failed, /&& \[ "\$main" != "\$sent" \] &&/);
});

for (const [what, ...sentences] of [
  ["a failed deploy is checked for before every deploy", "**Before every deploy, check whether a failed one is still open.** Set `SENT` to the last `MAIN` written down (skip this if none ever was)."],
  [
    "there is one retry and no more",
    "\n3. If the host did not answer, the manager may retry once, as below.\n",
    "\n- **The one retry,** of the same commit.",
    'Write "retried" beside the commit in the state file first; a commit marked so is not retried again.\n',
  ],
  [
    "a retry is only for a host that did not answer",
    "It is only for a host that did not answer. That means one of two things: the script's `az` command got no answer from it; or none of the reads in the ten minutes of step 5 under \"Sending it\" got an answer, and `last deploy` never printed `true 3`.",
  ],
  ["every condition is run again before a retry or a fix", "\nRun every condition again before either one. All of them apply, with one difference: for these two deploys only, "],
  ["the manager never restarts the app, rolls back or changes a setting", "\nThe manager never restarts the app, rolls back or changes a setting. "],
  ["the origin must refuse before any deploy", " `origin` must print `403` before any deploy, whatever else has failed.\n"],
]) {
  test(what, () => {
    for (const sentence of sentences) assert.ok(failed.includes(sentence), `missing: ${sentence.trim()}`);
  });
}

test("only a retry and a fix may be deployed while a failed deploy is open", () => {
  const [, after] = failed.split("If it does not, only these two deploys may be made:\n");
  assert.ok(after, "the sentence is missing");
  assert.deepEqual(Array.from(after.split("\nRun every condition")[0].matchAll(/^- \*\*(.+?)\*\*/gm), (item) => item[1]), ["The one retry,", "The fix."]);
});

test("only a retry and a fix may follow a deploy that finished and failed", () => {
  assert.match(conditions, /^\| `last deploy: true 4` \| The last deploy finished and succeeded\. \|$/m);
  assert.ok(!section.replace(failed, "").includes("true 3"));
  assert.ok(failed.includes("for these two deploys only, `last deploy` may print `true 3` (finished and failed) in place of `true 4`."));
  assert.equal(failed.split("true 3").length - 1, 2);
});
