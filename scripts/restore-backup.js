// Turns a downloaded copy of the database into a folder the server can run from:
//     node scripts/restore-backup.js <downloaded copy> <new folder>
// It checks the copy, writes <new folder>/plannedplates.db and prints how many
// rows each table has. It changes nothing on the host: docs/hosting.md,
// "Restoring", has the steps before and after it.
import { resolve } from "node:path";
import { restoreBackup } from "../server/backup.js";

const [copy, dir] = process.argv.slice(2);
if (!copy || !dir) {
  console.error("Usage: node scripts/restore-backup.js <downloaded copy> <new folder>");
  process.exit(2);
}
try {
  const { path, rows } = await restoreBackup(resolve(copy), resolve(dir));
  console.table(rows);
  console.log(`The copy is sound. Restored to ${path}`);
} catch (err) {
  console.error(`Not restored: ${err.message}`);
  process.exit(1);
}
