#!/usr/bin/env bash
# Creates the storage for the database backups and gives the web app access to
# it (docs/hosting.md, "Backups"). Run from Git Bash, signed in to az:
#     bash scripts/setup-backups.sh --dry-run    says what it would do
#     bash scripts/setup-backups.sh              does it
# It stops at the first thing that fails. Running it again carries on with the
# same storage account. Its last step is the app setting that switches backups
# on, which restarts the app: do not deploy for 5 minutes after it.
set -euo pipefail
export MSYS_NO_PATHCONV=1   # keeps Git Bash from rewriting az arguments that start with /
cd "$(dirname "${BASH_SOURCE[0]}")/.."

GROUP=plannedplates
APP=plannedplates
REGION=eastus2              # another region than the app's
ROLE="PlannedPlates backup writer"
CONTAINER=backups

DRY=0
case "$#:${1-}" in
  0:) ;;
  1:--dry-run) DRY=1 ;;
  *) echo "Usage: bash scripts/setup-backups.sh [--dry-run]" >&2; exit 2 ;;
esac

stop() { echo "Stopped: $*" >&2; exit 1; }
# Every az command that changes something goes through here.
change() {
  if [ "$DRY" = 1 ]; then
    printf 'would run: az'; printf ' %q' "$@"; echo
  else
    az "$@"
  fi
}
lower() { tr '[:upper:]' '[:lower:]'; }

SUB=$(az account show --query id -o tsv)
[ -n "$SUB" ] || stop "az named no subscription."

# The account is found by its tag, because its name is made up here.
ACCOUNT=$(az storage account list -g "$GROUP" --query "[?tags.use=='database-backups'].name" -o tsv)
case "$ACCOUNT" in
  *$'\n'*) stop "more than one storage account in $GROUP is tagged use=database-backups." ;;
  "") ACCOUNT="ppbackups$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"; echo "New storage account: $ACCOUNT" ;;
  *) echo "Carrying on with storage account: $ACCOUNT" ;;
esac
ACCOUNT_ID="/subscriptions/$SUB/resourceGroups/$GROUP/providers/Microsoft.Storage/storageAccounts/$ACCOUNT"
SCOPE="$ACCOUNT_ID/blobServices/default/containers/$CONTAINER"

echo "1. The storage account, the private container and the 30-day rule"
change storage account create -g "$GROUP" -n "$ACCOUNT" -l "$REGION" --kind StorageV2 --sku Standard_LRS --access-tier Cool \
  --min-tls-version TLS1_2 --https-only true --allow-blob-public-access false --allow-shared-key-access false \
  --public-network-access Enabled --tags use=database-backups --output none
change storage container-rm create -g "$GROUP" --storage-account "$ACCOUNT" -n "$CONTAINER" --public-access off --output none
change storage account management-policy create -g "$GROUP" --account-name "$ACCOUNT" --policy @azure/backup-retention.json --output none

echo "2. The app's identity and its access"
if [ -z "$(az role definition list --custom-role-only true -g "$GROUP" --query "[?roleName=='$ROLE'].name" -o tsv)" ]; then
  change role definition create --role-definition "$(sed "s/<sub>/$SUB/" azure/backup-role.json)" --output none
fi
CONDITION=$(cat azure/backup-role-condition.txt)
if [ "$DRY" = 1 ]; then
  change webapp identity assign -g "$GROUP" -n "$APP" --query principalId -o tsv
  APP_ID="<the app's identity>"
else
  APP_ID=$(change webapp identity assign -g "$GROUP" -n "$APP" --query principalId -o tsv)
  [ -n "$APP_ID" ] || stop "the web app has no identity."
fi
# The roles the app holds on the container, wherever they were given.
app_condition() { az role assignment list --scope "$SCOPE" --include-inherited --query "[?principalId=='$APP_ID'] | [0].condition" -o tsv; }
assigned() { az role assignment list --scope "$SCOPE" --include-inherited --query "length([?principalId=='$APP_ID'])" -o tsv; }
if [ "$DRY" = 1 ] || [ "$(assigned)" = 0 ]; then
  change role assignment create --assignee-object-id "$APP_ID" --assignee-principal-type ServicePrincipal --role "$ROLE" --scope "$SCOPE" \
    --condition "$CONDITION" --condition-version 2.0 --output none
fi

echo "3. Checks before the app is pointed at the storage"
if [ "$DRY" = 1 ]; then
  echo "would check: the account is in the resource group $GROUP and refuses keys and public access; the app holds one role on the container, with its condition; no deploy is running"
else
  id=$(az storage account show -g "$GROUP" -n "$ACCOUNT" --query id -o tsv)
  [ "$(printf %s "$id" | lower)" = "$(printf %s "$ACCOUNT_ID" | lower)" ] || stop "storage account $ACCOUNT is not in the resource group $GROUP."
  open=$(az storage account show -g "$GROUP" -n "$ACCOUNT" --query "allowSharedKeyAccess==\`false\` && allowBlobPublicAccess==\`false\`" -o tsv)
  [ "$open" = true ] || stop "storage account $ACCOUNT accepts keys or public access."
  [ "$(assigned)" = 1 ] && [ "$(app_condition)" = "$CONDITION" ] || stop "the app does not hold exactly one role on the container with the condition in azure/backup-role-condition.txt."
  [ "$(az webapp log deployment list -g "$GROUP" -n "$APP" --query '[0].complete' -o tsv)" = true ] || stop "a deploy is running, and the next step would cut it off. Run this again when it has finished."
fi

echo "4. The app setting, which switches backups on and restarts the app"
change webapp config appsettings set -g "$GROUP" -n "$APP" \
  --settings "BACKUP_CONTAINER_URL=https://$ACCOUNT.blob.core.windows.net/$CONTAINER" --output none

if [ "$DRY" = 1 ]; then echo "Nothing was changed."; else echo "Done. Do not deploy for 5 minutes."; fi
