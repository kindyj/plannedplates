// Shows what the app may do with its backups. Run on the host, where the app's
// identity is (docs/hosting.md, "Setting it up"):
//     node scripts/check-backup-access.js
// The app may list its copies and may not download one, so it must print
//     list: 200
//     download: 403
// and end with "As intended.". It prints no name and nothing from a copy.
import { createBlobStore } from "../server/backup.js";

const { BACKUP_CONTAINER_URL: containerUrl, IDENTITY_ENDPOINT: identityEndpoint, IDENTITY_HEADER: identityHeader } = process.env;
try {
  if (!containerUrl) throw new Error("BACKUP_CONTAINER_URL is not set");
  const store = createBlobStore({ containerUrl, identityEndpoint, identityHeader });
  const found = await store.list("plannedplates-");
  console.log("list: 200");
  if (!found.length) throw new Error("There is no copy yet. Run this again after the first backup.");
  const status = await store.readStatus(found.at(-1).name);
  console.log(`download: ${status}`);
  if (status !== 403) throw new Error("A download was not refused. See the condition on the app's role assignment.");
  console.log("As intended.");
} catch (err) {
  console.error(`Not as intended: ${err.message}`);
  process.exitCode = 1;
}
