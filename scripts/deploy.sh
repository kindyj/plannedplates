#!/usr/bin/env bash
# Deploys the committed code at HEAD, with a fresh build of the website, to the
# Azure web app. Run from Git Bash at the repository's root: bash scripts/deploy.sh
set -euo pipefail
export MSYS_NO_PATHCONV=1   # keeps Git Bash from rewriting az arguments that start with /

GROUP=plannedplates
APP=plannedplates

if [ "$(git rev-parse --abbrev-ref HEAD)" != "main" ]; then
  echo "Not on main. Only reviewed, merged code is deployed." >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "Uncommitted changes. A deploy sends HEAD, so commit or stash first." >&2
  exit 1
fi

npm test
(cd client && npm ci && npx expo export --platform web)
node scripts/prerender.js   # the landing page, privacy policy and terms as HTML

# The zip is HEAD plus client/dist, which git ignores. Azure runs npm install
# for the root package.json itself.
# cygpath: with MSYS_NO_PATHCONV set, git and az (Windows programs) would be
# handed /tmp/... as it stands and look for C:\tmp.
zip="$(cygpath -m "$(mktemp -d)")/app.zip"
extra=()
while IFS= read -r file; do
  extra+=("--prefix=$(dirname "$file")/" "--add-file=$file")
done < <(find client/dist -type f)
git archive --format=zip -o "$zip" "${extra[@]}" --prefix= HEAD

az webapp deploy -g "$GROUP" -n "$APP" --src-path "$zip" --type zip --async true --output none
echo "Sent $(git rev-parse --short HEAD). Watch: https://$APP.scm.azurewebsites.net/api/deployments (status 4 is success)"
