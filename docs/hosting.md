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

- **Where:** the private container `backups` in the storage account `plannedplatesbackups`, resource group `plannedplates`, in another region (East US 2) than the app. A copy is named by the UTC time it was taken: `plannedplates-20261225T060000Z.db`.
- **When:** the app looks at the container as it starts and every hour after that, and takes a copy when the newest is a day old. A restart or a deploy neither skips a day nor adds a copy.
- **How:** SQLite's backup API copies the database while it is in use, the copy is checked, and only a sound copy is sent.
- **Access:** the web app's managed identity, with a role that can add and read copies and cannot change or delete one (`azure/backup-role.json`). There is no key. The account refuses key access.
- **Setting:** `BACKUP_CONTAINER_URL` is the container's address. It is not a secret. Without it no copy is made.

### Is there a recent backup?

```bash
curl -fsS --max-time 60 https://plannedplates.com/api/backup
```

- `{"recent":true}` means a copy taken less than two days ago was in storage the last time the app looked, within the last hour or so.
- **Anything else means there is no backup:** `{"recent":false}`, any other answer, no answer or an error. The app answers `false` when it cannot read the storage, and for the first moments after it starts, so ask again a minute after a restart.

To decide by it, compare the whole answer:

```bash
[ "$(curl -fsS --max-time 60 https://plannedplates.com/api/backup)" = '{"recent":true}' ] && echo "backup: recent" || echo "backup: NONE"
```

The workflow `.github/workflows/backup-check.yml` asks the same once a day and fails when the answer is anything else; GitHub emails the owner about the failed run. GitHub turns scheduled workflows off in a public repository after 60 days without activity, so look at it after a quiet spell. The app also writes `NO RECENT BACKUP` to its log every hour that it is true, with the reason on the line before.

### Setting it up

Once, by the owner or a session the owner authorises, in Git Bash at the repository's root, signed in to `az`. The last command restarts the app: do not deploy for 5 minutes after it.

```bash
export MSYS_NO_PATHCONV=1
SUB=$(az account show --query id -o tsv)
CONTAINER=/subscriptions/$SUB/resourceGroups/plannedplates/providers/Microsoft.Storage/storageAccounts/plannedplatesbackups/blobServices/default/containers/backups

# The account, the private container and the 30-day rule.
az storage account create -g plannedplates -n plannedplatesbackups -l eastus2 --kind StorageV2 --sku Standard_LRS --access-tier Cool \
  --min-tls-version TLS1_2 --https-only true --allow-blob-public-access false --allow-shared-key-access false \
  --public-network-access Enabled --output none
az storage container-rm create -g plannedplates --storage-account plannedplatesbackups -n backups --public-access off --output none
az storage account management-policy create -g plannedplates --account-name plannedplatesbackups --policy @azure/backup-retention.json --output none

# The app's identity, and its access to that container alone.
ROLE="$(cygpath -m "$(mktemp -d)")/role.json"
sed "s/<sub>/$SUB/" azure/backup-role.json > "$ROLE"
az role definition create --role-definition "$ROLE" --output none
APP_ID=$(az webapp identity assign -g plannedplates -n plannedplates --query principalId -o tsv)
az role assignment create --assignee-object-id "$APP_ID" --assignee-principal-type ServicePrincipal \
  --role "PlannedPlates backup writer" --scope "$CONTAINER" --output none

# The owner's own access, to download a copy. Owning the subscription does not give it.
az role assignment create --assignee-object-id "$(az ad signed-in-user show --query id -o tsv)" --assignee-principal-type User \
  --role "Storage Blob Data Reader" --scope "$CONTAINER" --output none

# Switches backups on, and restarts the app.
az webapp config appsettings set -g plannedplates -n plannedplates \
  --settings BACKUP_CONTAINER_URL=https://plannedplatesbackups.blob.core.windows.net/backups --output none
```

- A new role can take some minutes to work. If the first try fails, the app tries again an hour later.
- **Leave blob soft delete and versioning off.** Either keeps a copy after the 30-day rule has deleted it.
- Azure applies the 30-day rule about once a day, so a copy goes within a day or so of turning 30 days old.

### Restoring

A copy holds people's accounts and plans. Download it to a folder outside any repository, never print its rows, and delete the folder when done. In Git Bash at the repository's root, after `npm ci`:

1. List the copies and download one:

   ```bash
   az storage blob list --account-name plannedplatesbackups -c backups --auth-mode login --query "[].{name:name, bytes:properties.contentLength}" -o table
   az storage blob download --account-name plannedplatesbackups -c backups --auth-mode login -n <name> -f <folder>/<name> --output none
   ```

2. Check it and make it ready: `node scripts/restore-backup.js <folder>/<name> <folder>/restored`. It must end with `The copy is sound.` It prints how many rows each table has and writes `<folder>/restored/plannedplates.db`.
3. Run the server on it: `PORT=3055 DATA_DIR=<folder>/restored PUBLIC_URL=http://localhost:3055 FAKE_MAIL=1 FAKE_AI=1 SQLITE_JOURNAL=DELETE node server/index.js`. From another shell, `curl -s -o /dev/null -w "%{http_code}" http://localhost:3055/api/me` must print 401. Stop the server.

**That much is a trial restore, and it touches nothing on the host.** To put the copy on the live site, which is the owner's to decide, go on. What people did after the copy was taken is not in it.

4. Send it to a new folder on the host, beside the live one (`/home/data`), so that nothing is overwritten. Name the folder for the day:

   ```bash
   export MSYS_NO_PATHCONV=1
   az webapp deploy -g plannedplates -n plannedplates --src-path <folder>/restored/plannedplates.db --type static \
     --target-path /home/restored-<YYYYMMDD>/plannedplates.db --clean false --restart false --output none
   ```

5. Point the app at it, which restarts it: `az webapp config appsettings set -g plannedplates -n plannedplates --settings DATA_DIR=/home/restored-<YYYYMMDD> --output none`.
6. Check that https://plannedplates.com answers 200 and `https://plannedplates.com/api/me` 401. To go back, set `DATA_DIR` to what it was.

Steps 4 to 6 have not been tried on the host.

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
