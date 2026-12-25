// The commit this copy of the server was built from. `git archive` writes the
// id in place of the marker below (`export-subst` in .gitattributes), and
// scripts/deploy.sh sends the site as an archive of HEAD. In a checkout the
// marker is still there, and the commit is null.
const stamp = "$Format:%H$";

export const commit = /^[0-9a-f]{40}$/.test(stamp) ? stamp : null;
