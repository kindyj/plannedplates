// Writes the landing page, the privacy policy and the terms into the
// website's export as HTML (see pages.js). Run after `npx expo export
// --platform web`; `npm run build:web` runs both.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prerender } from "./pages.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const written = prerender({ contentDir: join(root, "client", "src", "content"), distDir: join(root, "client", "dist") });
console.log(`Wrote ${written.join(", ")} into client/dist.`);
