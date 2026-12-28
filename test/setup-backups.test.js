import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// Runs scripts/setup-backups.sh with a stand-in for `az` first on the PATH.
// Nothing here calls Azure.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUB = "00000000-0000-0000-0000-000000000000";
const CONDITION = readFileSync(join(root, "azure", "backup-role-condition.txt"), "utf8").trim();

// On Windows a plain "bash" can be the Linux subsystem's; Git's own is wanted.
const bash = process.platform === "win32" ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe") : "bash";

// What the script reads of a role: its name, how many permission blocks it has,
// its actions, not-actions, data actions and not-data-actions, and where it can
// be given.
const BLOBS = "Microsoft.Storage/storageAccounts/blobServices/containers/blobs";
const GROUP_SCOPE = `/subscriptions/${SUB}/resourceGroups/plannedplates`;
const ROLE = `PlannedPlates backup writer\t1\t\t\t${BLOBS}/add/action,${BLOBS}/read\t\t${GROUP_SCOPE}`;
const ROLE_ID = "22222222-2222-2222-2222-222222222222";

// The stand-in writes each call down, one argument to a line, and answers from
// variables the test sets. FAIL names a call that fails.
const AZ = `#!/usr/bin/env bash
{ printf '%s\\n' "$@"; echo "--end--"; } >> "$CALLS"
if [ -n "\${FAIL-}" ] && [[ "$*" == "$FAIL"* ]]; then echo "az: refused" >&2; exit 1; fi
# A query that does not ask where the role can be given is not told.
role() { if [[ "$2" == *"sort(assignableScopes[])"* ]]; then printf '%s' "$1"; else printf '%s' "\${1%$'\\t'*}"; fi; }
case "$*" in
  "account show"*) echo "${SUB}" ;;
  "storage account list"*) printf '%s' "\${EXISTING-}" ;;
  "storage account show"*allowSharedKeyAccess*) echo "\${CLOSED-true}" ;;
  "storage account show"*) while [ "$1" != -n ]; do shift; done; echo "\${ID-/subscriptions/${SUB}/resourcegroups/plannedplates/providers/Microsoft.Storage/storageAccounts/$2}" ;;
  "role definition list"*"[?roleName=="*) role "\${ROLE_THERE-}" "$*" ;;
  "role definition list"*"[?name=='${ROLE_ID}']"*) role "$HELD_ROLE" "$*"; echo ;;
  "webapp identity assign"*) echo "11111111-1111-1111-1111-111111111111" ;;
  "role assignment create"*) touch "$CALLS.assigned" ;;
  "role assignment list"*length*) if [ -n "\${ASSIGNED-}" ]; then echo "$ASSIGNED"; elif [ -e "$CALLS.assigned" ]; then echo 1; else echo 0; fi ;;
  "role assignment list"*roleDefinitionId*) echo "/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${ROLE_ID}" ;;
  "role assignment list"*) printf '%s\\n' "$FOUND_CONDITION" ;;
  "webapp log deployment list"*) echo "\${DEPLOYED-true}" ;;
esac
`;

let dir;
let calls;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "plates-setup-"));
  writeFileSync(join(dir, "az"), AZ);
  chmodSync(join(dir, "az"), 0o755);
});
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  calls = join(dir, "calls.txt");
  for (const file of [calls, `${calls}.assigned`]) rmSync(file, { force: true });
});

function run(args = [], env = {}) {
  const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH");
  const done = spawnSync(bash, [join(root, "scripts", "setup-backups.sh").replaceAll("\\", "/"), ...args], {
    encoding: "utf8",
    env: { ...process.env, [pathName]: dir + delimiter + process.env[pathName], CALLS: calls.replaceAll("\\", "/"), FOUND_CONDITION: CONDITION, HELD_ROLE: ROLE, ...env },
  });
  const made = existsSync(calls) ? readFileSync(calls, "utf8").split("--end--\n").slice(0, -1).map((call) => call.split("\n").slice(0, -1)) : [];
  return { code: done.status, said: done.stdout + done.stderr, made };
}

const READS = /^(account show|storage account (list|show)|role definition list|role assignment list|webapp log deployment list) /;
const changes = (made) => made.map((call) => call.join(" ")).filter((call) => !READS.test(call));
const argOf = (call, name) => call[call.indexOf(name) + 1];

test("the setup makes everything in order, and the app setting last", () => {
  const { code, said, made } = run();
  assert.equal(code, 0, said);
  assert.deepEqual(
    changes(made).map((call) => call.split(" -")[0]),
    [
      "storage account create",
      "storage container-rm create",
      "storage account management-policy create",
      "role definition create",
      "webapp identity assign",
      "role assignment create",
      "webapp config appsettings set",
    ],
  );
  assert.equal(made.at(-1).slice(0, 4).join(" "), "webapp config appsettings set", "nothing follows it, not even a read");

  const find = (...words) => made.find((call) => call.join(" ").startsWith(words.join(" ")));
  const account = argOf(find("storage account create"), "-n");
  assert.match(account, /^ppbackups[0-9a-f]{12}$/);
  for (const [name, value] of [["--allow-shared-key-access", "false"], ["--allow-blob-public-access", "false"], ["-g", "plannedplates"]]) {
    assert.equal(argOf(find("storage account create"), name), value);
  }
  assert.equal(argOf(find("storage container-rm create"), "--public-access"), "off");
  assert.equal(argOf(find("webapp config"), "--settings"), `BACKUP_CONTAINER_URL=https://${account}.blob.core.windows.net/backups`);
  assert.equal(argOf(find("webapp config"), "--output"), "none");

  const assignment = find("role assignment create");
  assert.equal(argOf(assignment, "--condition"), CONDITION);
  assert.equal(argOf(assignment, "--condition-version"), "2.0");
  assert.ok(argOf(assignment, "--scope").endsWith(`/storageAccounts/${account}/blobServices/default/containers/backups`));
  const definition = find("role definition create").join("\n");
  const role = JSON.parse(definition.slice(definition.indexOf("{"), definition.lastIndexOf("}") + 1));
  assert.deepEqual(role.AssignableScopes, [`/subscriptions/${SUB}/resourceGroups/plannedplates`]);
});

test("a dry run changes nothing and shows every change", () => {
  const { code, said, made } = run(["--dry-run"]);
  assert.equal(code, 0, said);
  assert.deepEqual(changes(made), []);
  assert.equal(said.match(/^would run: az /gm).length, 7);
  assert.match(said, /Nothing was changed\./);
});

test("the setup stops at the first change that fails, and does not switch backups on", () => {
  const steps = changes(run().made).map((call) => call.split(" -")[0]);
  for (const [i, step] of steps.entries()) {
    for (const file of [calls, `${calls}.assigned`]) rmSync(file, { force: true });
    const { code, made, said } = run([], { FAIL: step });
    assert.notEqual(code, 0, step);
    assert.equal(changes(made).length, i + 1, `${step} was the last thing tried`);
    assert.doesNotMatch(said, /Done\./);
  }
});

for (const [what, env, reason] of [
  ["the storage account is in another resource group", { ID: `/subscriptions/${SUB}/resourceGroups/other/providers/Microsoft.Storage/storageAccounts/x` }, /not in the resource group/],
  ["the storage account accepts keys or public access", { CLOSED: "false" }, /accepts keys or public access/],
  ["the app's role has no condition", { FOUND_CONDITION: "" }, /exactly one role/],
  ["the app's role has another name", { HELD_ROLE: ROLE.replace("writer", "reader") }, /is not the one in/],
  ["the app's role allows more on the data", { HELD_ROLE: ROLE.replace(`${BLOBS}/read`, `${BLOBS}/delete,${BLOBS}/read`) }, /is not the one in/],
  ["the app's role can be given in more places", { HELD_ROLE: `${ROLE},/subscriptions/${SUB}` }, /is not the one in/],
  ["the app's role is not a custom one", { HELD_ROLE: "" }, /is not the one in/],
  ["the app holds a second role", { ASSIGNED: "2" }, /exactly one role/],
  ["a deploy is running", { DEPLOYED: "false" }, /a deploy is running/],
]) {
  test(`backups are not switched on when ${what}`, () => {
    const { code, said, made } = run([], env);
    assert.equal(code, 1);
    assert.match(said, reason);
    assert.ok(!made.some((call) => call.join(" ").startsWith("webapp config")));
  });
}

test("a second run carries on with the same account and role", () => {
  const { code, made } = run([], { EXISTING: "ppbackups0123456789ab", ROLE_THERE: ROLE, ASSIGNED: "1" });
  assert.equal(code, 0);
  const list = changes(made).join("\n");
  assert.match(list, /storage account create -g plannedplates -n ppbackups0123456789ab /);
  assert.doesNotMatch(list, /role (definition|assignment) create/);
});

test("a role of the same name that differs stops the setup before anything changes", () => {
  for (const other of [
    ROLE.replace("\t1\t\t", "\t1\tMicrosoft.Storage/storageAccounts/read\t"),
    ROLE.replace(`${BLOBS}/read`, `${BLOBS}/read,${BLOBS}/write`),
    ROLE.replace("\t1\t", "\t2\t"),
    ROLE.replace(GROUP_SCOPE, `/subscriptions/${SUB}`),
    ROLE.replace(GROUP_SCOPE, `${GROUP_SCOPE},${GROUP_SCOPE}-other`),
    `${ROLE}\n${ROLE}`,
  ]) {
    for (const args of [[], ["--dry-run"]]) {
      rmSync(calls, { force: true });
      const { code, said, made } = run(args, { ROLE_THERE: other });
      assert.equal(code, 1);
      assert.match(said, /differs from azure\/backup-role\.json/);
      assert.deepEqual(changes(made), []);
    }
  }
});

test("two tagged accounts, and an unknown argument, stop the setup before anything changes", () => {
  assert.equal(run([], { EXISTING: "one\ntwo" }).code, 1);
  assert.equal(run(["--dryrun"]).code, 2);
  assert.deepEqual(changes(run(["--dry-run", "more"]).made), []);
});
