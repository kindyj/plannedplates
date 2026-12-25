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

## Backups

The app sends a copy of its database to Azure Blob Storage once a day, and Azure deletes each copy after 30 days (the owner's decision, 2026-12-25, issue #2). `server/backup.js` does it.

- **Where:** the private container `backups` in a storage account of its own, in resource group `plannedplates` and in another region (East US 2) than the app. The setup script makes the account's name up and tags the account `use=database-backups`, which is how to find it. A copy is named by the UTC time it was taken: `plannedplates-20261225T060000Z.db`.
- **When:** the app looks at the container as it starts and every hour after that, and takes a copy when the newest is a day old. A restart or a deploy neither skips a day nor adds a copy.
- **How:** SQLite's backup API copies the database while it is in use, a worker thread checks that the copy is undamaged and has every table, and only then is it sent. What a stopped copy left in the temporary folder is removed an hour or more later.
- **What it costs the site:** the daily copy briefly pauses writes.
- **Access:** the web app's managed identity, with a role on that container alone (`azure/backup-role.json`) and a condition on it (`azure/backup-role-condition.txt`). Together they let the app add a blob to the container and list what is in it, and a download is refused. There is no key, and the account refuses key access.
- **How long:** the rule in `azure/backup-retention.json` deletes a block blob, which is what a copy is, 30 days after it was made. It does the same for append blobs, snapshots and versions. Azure applies it about once a day, so a copy goes within a day or so of that. **Leave blob soft delete off:** it keeps what the rule has deleted.
- **Setting:** `BACKUP_CONTAINER_URL` is the container's address. It is not a secret. Without it no copy is made.

### Is there a recent backup?

```bash
curl -sS --max-time 60 -w ' %{http_code}\n' https://plannedplates.com/api/backup
```

- `{"recent":true} 200` means that when the app last looked, within the last hour or so, storage held a copy the size of a real database that Azure received less than two days ago.
- **Anything else means there is no backup:** `{"recent":false} 200`, any other answer or status, no answer or an error. The app answers `false` when it cannot read the storage, and for the first moments after it starts, so ask again a minute after a restart.

To decide by it, compare the whole answer:

```bash
[ "$(curl -sS --max-time 60 -w ' %{http_code}' https://plannedplates.com/api/backup)" = '{"recent":true} 200' ] && echo "backup: recent" || echo "backup: NONE"
```

The workflow `.github/workflows/backup-check.yml` asks the same once a day and fails when the answer is anything else; GitHub emails the owner about the failed run. GitHub turns scheduled workflows off in a public repository after 60 days without activity, so look at it after a quiet spell. The app also writes `NO RECENT BACKUP` to its log every hour that it is true, with the reason on the line before.

### Setting it up

Once, by the owner or a session the owner authorises, in Git Bash at the repository's root, signed in to `az`:

```bash
bash scripts/setup-backups.sh --dry-run   # shows each change and makes none
bash scripts/setup-backups.sh
```

- It stops at the first thing that fails. Run it again to carry on: it finds the account it made by its tag. It also stops, before it changes anything, if there is already a role of that name that differs from `azure/backup-role.json`. A role that was made a moment ago can take a few minutes to be found, so a stop at the role assignment is worth one more try after five minutes.
- Its last step is the app setting, which restarts the app and switches backups on. Before that it checks that the account is in this resource group, that it refuses keys and public access, that the app holds exactly one role on the container, the one in `azure/backup-role.json`, with its condition, and that no deploy is running. **Do not deploy for 5 minutes after it.**
- If the first copy is refused because the role is not in force yet, the app tries again an hour later.

Then check the app's access from the host, once there is a copy and at least 5 minutes after the script: open the web app's SSH console in the Azure portal and run

```bash
cd /home/site/wwwroot && node scripts/check-backup-access.js
```

It must print `list: 200`, `download: 403` and `As intended.` (If it says a setting or the identity is missing, the console was not given the app's settings, and the check has shown nothing.) Run it again after any change to the app's roles.

**A lock is worth adding** once that has passed. It stops the storage account from being deleted by mistake; it does not stop the 30-day rule. It also stops a role on the account from being removed, so a restore lifts it for a while (below).

```bash
ACCOUNT=$(az storage account list -g plannedplates --query "[?tags.use=='database-backups'].name" -o tsv)
az lock create -g plannedplates --resource-type Microsoft.Storage/storageAccounts --resource-name "$ACCOUNT" -n keep-backups --lock-type CanNotDelete --output none
```

### Restoring

A copy holds people's accounts and plans. Download it to a folder outside any repository, never print its rows, and delete the folder when done. Write `<folder>` below as `C:/...`, not `/c/...`: with `MSYS_NO_PATHCONV=1` set, Git Bash passes a path on as it is typed. In one Git Bash shell at the repository's root, after `npm ci`:

1. Give yourself access to download, for this restore only. Owning the subscription does not give it.

   ```bash
   export MSYS_NO_PATHCONV=1
   ACCOUNT=$(az storage account list -g plannedplates --query "[?tags.use=='database-backups'].name" -o tsv)
   SCOPE=$(az storage account show -g plannedplates -n "$ACCOUNT" --query id -o tsv)/blobServices/default/containers/backups
   ME=$(az ad signed-in-user show --query id -o tsv)
   az role assignment create --assignee-object-id "$ME" --assignee-principal-type User --role "Storage Blob Data Reader" --scope "$SCOPE" --output none
   ```

2. List the copies, with the time Azure received each, and download one. Go by that time and not only by the name. A refusal in the first minutes means the role is not in force yet.

   ```bash
   az storage blob list --account-name "$ACCOUNT" -c backups --auth-mode login --query "[].{name:name, created:properties.creationTime, bytes:properties.contentLength}" -o table
   az storage blob download --account-name "$ACCOUNT" -c backups --auth-mode login -n <name> -f <folder>/<name> --output none
   ```

3. Take the access away again:

   ```bash
   az lock delete -g plannedplates --resource-type Microsoft.Storage/storageAccounts --resource-name "$ACCOUNT" -n keep-backups   # if there is a lock
   az role assignment delete --assignee "$ME" --role "Storage Blob Data Reader" --scope "$SCOPE"
   az role assignment list --scope "$SCOPE" --query "length([?principalId=='$ME'])" -o tsv   # must print 0
   ```

   Then put the lock back with the command under "Setting it up".

4. Check the copy and make it ready: `node scripts/restore-backup.js <folder>/<name> <folder>/restored`. It must end with `The copy is sound.` It writes `<folder>/restored/plannedplates.db` and prints how many rows each table has. It refuses a copy that is damaged or that holds a table, index, trigger or view `server/db.js` does not define. In the restored database `sessions` and `email_tokens` are empty and every invitation is closed: everyone signs in again, and an emailed link or an invitation has to be sent again.
5. Run the server on it: `PORT=3055 DATA_DIR=<folder>/restored PUBLIC_URL=http://localhost:3055 FAKE_MAIL=1 FAKE_AI=1 SQLITE_JOURNAL=DELETE node server/index.js`. From another shell, `curl -s -o /dev/null -w "%{http_code}" http://localhost:3055/api/me` must print 401. Stop the server.

**That much is a trial restore, and it does not touch the live site.** To put the copy on the live site, which is the owner's to decide, go on. Everything is then as it was when the copy was taken: what people did after that is not in it. **These come back too, and are put right by hand:**

- passwords: one changed since then is the old one again;
- deleted accounts: one deleted since then exists again;
- household members: a person removed since then is in the household again.

6. **Try the upload with a harmless file first.** Whether the host accepts a path outside `/home/site/wwwroot` has not been verified. Send a small text file to a new folder with the command in step 7, look for it in the web app's SSH console, and delete it. If it is refused, stop: the copy has to reach the host some other way, and the site is as it was.
7. Send the restored database to a new folder on the host, beside the live one (`/home/data`), so that nothing is overwritten. Name the folder for the day:

   ```bash
   az webapp deploy -g plannedplates -n plannedplates --src-path <folder>/restored/plannedplates.db --type static \
     --target-path /home/restored-<YYYYMMDD>/plannedplates.db --clean false --restart false --output none
   ```

8. Point the app at it, which restarts it: `az webapp config appsettings set -g plannedplates -n plannedplates --settings DATA_DIR=/home/restored-<YYYYMMDD> --output none`.
9. Check that https://plannedplates.com answers 200 and `https://plannedplates.com/api/me` 401. To go back, set `DATA_DIR` to what it was.

Steps 6 to 9 have not been tried on the host.

## Deploying

- `bash scripts/deploy.sh` from Git Bash at the repository's root, on `main` with nothing uncommitted. It fetches and refuses to run unless local `main` is the same commit as `origin/main`. It runs the tests, builds the website, zips HEAD with `client/dist` added, and sends it. Azure runs `npm install` for the server itself.
- **Do not deploy within 5 minutes of changing a setting.** A setting change restarts the app and Kudu, its build service; a deploy sent meanwhile is cut off mid-build and the site then fails to start.
- **Look at the plan's memory first.** The plan builds every deploy and is shared. Do not deploy while the five-minute average of `MemoryPercentage` on `asp-certdrill` is 85% or more.
- The truth about a deploy is `https://plannedplates.scm.azurewebsites.net/api/deployments` (status 4 is success), then the site itself.
- From Git Bash, `MSYS_NO_PATHCONV=1` must be set or `az` arguments that start with `/` are rewritten as Windows paths. The script sets it.

## Not in place yet

- Backups are built and not switched on: "Setting it up" has not been run, and no real copy has been restored (issue #2).
- Whether a deploy removes files deleted from the repository off the host has not been checked.
- Other known gaps are in the private register (see `CLAUDE.md`), not here.
