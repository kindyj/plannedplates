# Hosting

The site runs on Azure App Service behind Cloudflare. Set up on 2026-12-09.

## The app and Cloudflare

- Web app **`plannedplates`** in resource group **`plannedplates`** (Central US), Linux, Node 22. It runs on the plan `asp-certdrill` in resource group `Database`, shared with the owner's other apps by the owner's decision, so it shares that plan's CPU and memory.
- **https://plannedplates.com** reaches the app through Cloudflare's proxy. Two DNS records at Cloudflare do it: a TXT record `asuid` holding the app's domain verification id (`az webapp show -g plannedplates -n plannedplates --query customDomainVerificationId -o tsv`), which proves ownership to Azure, and a proxied CNAME at the root to `plannedplates.azurewebsites.net`. Visitors get Cloudflare's certificate; Azure has the hostname attached and holds no certificate for it.
- **Only Cloudflare can reach the app.** The web app's access restrictions allow Cloudflare's published address ranges and deny everything else, so https://plannedplates.azurewebsites.net answers 403 (read back on 2026-12-10: 22 allow rules, default action Deny, and `curl` got a 403). **Check this after any change to the app's networking**: `curl -s -o /dev/null -w "%{http_code}" https://plannedplates.azurewebsites.net/` must print 403. Test the live site through https://plannedplates.com. The rules are `azure/origin-access.json`, applied with: `az rest --method patch --url "https://management.azure.com/subscriptions/<sub>/resourceGroups/plannedplates/providers/Microsoft.Web/sites/plannedplates/config/web?api-version=2023-12-01" --body @azure/origin-access.json`.
- `VISITOR_HEADER=cf-connecting-ip` makes the server count sign-in attempts by the address Cloudflare names. That setting and the access rules above go together: read the private register (see `CLAUDE.md`) before changing either.
- The ranges in `azure/origin-access.json` were copied from cloudflare.com/ips on 2026-12-01 and nothing refreshes them. If Cloudflare adds a range, visitors arriving through it get a 403 until it is added.

## Settings

- Configuration lives in the app's settings, not in the repository: `PUBLIC_URL=https://plannedplates.com`, `DATA_DIR=/home/data`, `SQLITE_JOURNAL=DELETE`, `VISITOR_HEADER=cf-connecting-ip`, `SCM_DO_BUILD_DURING_DEPLOYMENT=true`, and the keys `ANTHROPIC_API_KEY` and `RESEND_API_KEY` once they exist. Without `ANTHROPIC_API_KEY` meal suggestions answer 503; without `RESEND_API_KEY` no email is sent, so nobody can confirm an address.
- **`SQLITE_JOURNAL=DELETE` is required here.** `/home` is a network disk, and SQLite's default WAL mode needs shared memory that a network disk cannot give.
- **A key goes in with `pwsh -NoProfile -File scripts/set-key.ps1 Anthropic` (or `Resend`),** run by the owner with PowerShell 7 as its own process, so nothing the script held outlives it. It asks for the key at a hidden prompt, checks it with the provider, saves it without it ever being a command-line argument, and waits for the site to answer. The Resend run also sets `MAIL_FROM` to an address at `mail.plannedplates.com`, the sending domain set up at Resend (its DKIM, SPF and MX records are at Cloudflare, DNS only). Never set a key with a bare `az ... appsettings set`: the value lands in shell history and az prints every setting back.
- **List setting names only, never values:** `az webapp config appsettings list -g plannedplates -n plannedplates --query "[].name"`. The values include the API keys.
- **Pass `--output none` to `az webapp config appsettings set`.** Without it `az` prints every setting's value.
- **Never pass a key on a command line.** Read it from a hidden prompt or a file outside any repository.

## Deploying

- `bash scripts/deploy.sh` from Git Bash at the repository's root, on `main` with nothing uncommitted. It fetches and refuses to run unless local `main` is the same commit as `origin/main`. It runs the tests, builds the website, zips HEAD with `client/dist` added, and sends it. Azure runs `npm install` for the server itself.
- **Do not deploy within 5 minutes of changing a setting.** A setting change restarts the app and Kudu, its build service; a deploy sent meanwhile is cut off mid-build and the site then fails to start.
- **Look at the plan's memory first.** The plan builds every deploy and is shared. Do not deploy while the five-minute average of `MemoryPercentage` on `asp-certdrill` is 85% or more.
- The truth about a deploy is `https://plannedplates.scm.azurewebsites.net/api/deployments` (status 4 is success), then the site itself: https://plannedplates.com/api/build names the commit it was built from.
- From Git Bash, `MSYS_NO_PATHCONV=1` must be set or `az` arguments that start with `/` are rewritten as Windows paths. The script sets it.

## Unattended deploys

The owner decided on 2026-12-25 that the project's daily manager agent deploys without him. It may deploy any merge that is waiting, whoever merged it, when every condition below is met and nothing on the hold list applies. A merge that has to wait may be deployed by a later run, including a run that merged nothing itself.

The commands are for Git Bash, signed in to `az` and `gh`, at the root of a clone that has nothing uncommitted. Run the blocks in one shell, in this order: later ones use `LIVE` and `MAIN` from the first. A command that fails or prints anything other than what is given here means no deploy.

### What is live

The site names the commit it was built from: `curl -fsS https://plannedplates.com/api/build` prints `{"commit":"<40 hex digits>"}`. `git archive` writes the id into `server/commit.js` when `scripts/deploy.sh` makes the zip, and the server reads it as it starts, so the answer is the commit of the server that is running.

```bash
export MSYS_NO_PATHCONV=1
git fetch --quiet origin main
MAIN=$(git rev-parse origin/main)
LIVE=$(curl -fsS --max-time 60 https://plannedplates.com/api/build | sed -nE 's/^\{"commit":"([0-9a-f]{40})"\}$/\1/p')
echo "live: ${LIVE:-unknown}, main: $MAIN"
git merge-base --is-ancestor "$LIVE" "$MAIN" && echo "live is on main"
git log --oneline "${LIVE:?}..$MAIN"
```

- It must print `live is on main`. The last command lists the merges that are waiting; if it lists none, there is nothing to deploy.
- One merge is live when `git merge-base --is-ancestor <its commit on main> "$LIVE" && echo live` prints `live`.
- **Never work out what is live from times.** A deploy sends the commit `main` was at when the script started and ends minutes later, so a merge made in between is older than the deploy's end and is not in it.
- **When the site answers and names no commit, the deploy waits for the owner**, because the hold list cannot be read. That is so until the first deploy that carries `/api/build`.

### Conditions

```bash
code() { curl -s -o /dev/null --max-time 60 -w '%{http_code}' "$1"; }
echo "ci: $(gh run list --repo kindyj/plannedplates --workflow test.yml --event push --commit "$MAIN" --limit 1 --json status,conclusion --jq '.[] | .status + " " + .conclusion')"
echo "site: $(code https://plannedplates.com/)"
echo "api: $(code https://plannedplates.com/api/me)"
echo "origin: $(code https://plannedplates.azurewebsites.net/)"
echo "last deploy: $(az webapp log deployment list -g plannedplates -n plannedplates --query '[0].[complete,status]' -o tsv | xargs)"
echo "setting changes: $(az monitor activity-log list -g plannedplates --offset 10m --query "length([?starts_with(operationName.value, 'Microsoft.Web/sites/') && ends_with(operationName.value, '/write')])" -o tsv)"
PLAN=$(az appservice plan show -g Database -n asp-certdrill --query id -o tsv)
echo "memory: $(az monitor metrics list --resource "$PLAN" --metric MemoryPercentage --interval PT5M --aggregation Average \
  --query 'value[0].timeseries[0].data[?average!=null] | [-1].average' -o tsv | awk '{ print ($1 ~ /^[0-9.]+$/ && $1 < 85) ? "ok" : "too high" }')"
```

| It must print | Which means |
| --- | --- |
| `ci: completed success` | CI passed on the commit to be sent. |
| `site: 200` | The site answers. |
| `api: 401` | The API answers, and refuses a visitor who is not signed in. |
| `origin: 403` | Only Cloudflare reaches the app. |
| `last deploy: true 4` | The last deploy finished and succeeded. |
| `setting changes: 0` | No setting was changed in the last 5 minutes. Azure lists a change a minute or two late, so the command looks back 10. |
| `memory: ok` | The shared plan's newest five-minute average is below 85%. With no figure it prints nothing after `memory:`. |

### Hold list

A deploy sends the whole of `main`, so one held change holds everything waiting with it. The block prints one line for each entry, nine in all, and every line must be the entry's name and `clear`. Anything else is a hold: the manager does not deploy, and tells the owner which entry it was. The owner clears a hold by running the deploy himself; the next read of `LIVE` is then past it.

| Entry | What waits for the owner | Why |
| --- | --- | --- |
| `host` | Any change under `azure/`, or to `server/throttle.js` | The access rules and the visitor header go together, and the private register is read before either changes. |
| `deploy` | Any change under `scripts/` or `.github/`, or to `.gitattributes` | They decide what a deploy sends and what is checked before it. |
| `data` | Any change to `server/db.js` | It runs on the live database as the server starts, and deploying an older commit does not undo what it did. |
| `settings` | A change to `.env.example`, or to a line of the server or app that reads a setting or the visitor header | The host may need a setting first, and only the owner changes settings. |
| `start` | A change to `engines` or `scripts` in the root `package.json` | They decide how the host installs and starts the app, and its Node version is set on the host. |
| `decisions` | A change to "Decisions the owner made" in `CLAUDE.md` | Those are the owner's. |
| `rules` | A change to this section | The manager does not deploy under rules the owner has not seen. |
| `numbers` | A commit on `main` whose title does not end in its pull request's number | Only reviewed, merged code is deployed, and the next entry looks changes up by that number. |
| `register` | A pull request the private register says to ask about first, in the words "before public pull request N is deployed" | The register is the owner's (see `CLAUDE.md`). In public, name the entry and nothing else. |

```bash
REGISTER=../plannedplates-private/risk-register.md   # where the private repository is checked out
: "${LIVE:?}" "${MAIN:?}"
same() { git diff --exit-code --no-ext-diff "$LIVE" "$MAIN" "$@" > /dev/null && echo clear || echo HOLD; }
section() { git show "$1:$2" | sed -n "/^## $3/,/^## /p"; }
starts() { git show "$1:package.json" | node -p 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); JSON.stringify([p.engines, p.scripts])'; }
equal() { [ -n "$1" ] && [ "$1" = "$2" ] && echo clear || echo HOLD; }
titles=$(git log --format=%s "$LIVE..$MAIN")
echo "host: $(same -- azure server/throttle.js)"
echo "deploy: $(same -- scripts .github .gitattributes)"
echo "data: $(same -- server/db.js)"
echo "settings: $(equal "clear clear" "$(same -- .env.example) $(same -G'process\.env|env[.[]|[vV]isitorHeader' -- server client/src)")"
echo "start: $(equal "$(starts "$LIVE")" "$(starts "$MAIN")")"
echo "decisions: $(equal "$(section "$LIVE" CLAUDE.md 'Decisions the owner made')" "$(section "$MAIN" CLAUDE.md 'Decisions the owner made')")"
echo "rules: $(equal "$(section "$LIVE" docs/hosting.md 'Unattended deploys')" "$(section "$MAIN" docs/hosting.md 'Unattended deploys')")"
echo "numbers: $(equal 0 "$(printf '%s\n' "$titles" | grep -cvE '\(#[0-9]+\)$')")"
echo "register: $(equal 0 "$(printf '%s\n' "$titles" | sed -nE 's/.*\(#([0-9]+)\)$/\1/p' | while read -r n; do grep -ciE "before public pull request $n is deployed" "$REGISTER"; done | sort -u)")"
```

### Sending it

1. Write down `LIVE`; a fix for a failed deploy needs it.
2. `git checkout main && git merge --ff-only origin/main`, then `npm ci`: the script runs the tests and does not install the root packages itself.
3. `[ "$(git rev-parse HEAD)" = "$MAIN" ] && echo same` must print `same`. If `main` has moved on, start again from "What is live".
4. `bash scripts/deploy.sh`. Nothing else deploys. It ends with `Sent <commit>`.
5. Every 30 seconds, for up to 10 minutes, read `last deploy` as above and `/api/build`. The deploy worked when the first is `true 4`, the second names `MAIN`, and `site`, `api` and `origin` still print what the table says.

### After a failed deploy

A deploy has failed when the script stops before `Sent`, when its status is not 4, or when step 5 has not come true after 10 minutes. (If the script refuses because `main` moved on, nothing failed: start again from "What is live".) Then, in this order:

1. Page the owner with what was seen.
2. **One retry, only if the host did not answer**: `az` or `curl` reported a timeout or no connection, and no deploy is still running (`last deploy` starts with `true`). Run the script once more.
3. Otherwise read the logs: what the script printed, and `az webapp log deployment show -g plannedplates -n plannedplates` for the build on the host. These are the build's logs, not the app's.
4. Fix the cause through a normal reviewed pull request, then deploy again. If the failed deploy left the site down, `site`, `api` and `origin` do not apply to the next deploy. `last deploy` need only start with `true`: nothing is still running. If `/api/build` does not answer, `LIVE` is the commit written down in step 1 of "Sending it". The other conditions and the hold list apply as always.

Never restart the app, roll back or change a setting. Those are the owner's.

## Not in place yet

- Backups: issue #2.
- Whether a deploy removes files deleted from the repository off the host has not been checked.
- Other known gaps are in the private register (see `CLAUDE.md`), not here.
