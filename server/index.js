import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { openDb } from "./db.js";
import { createMailer } from "./mail.js";
import { createSuggester } from "./suggest.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;

const port = Number(env.PORT ?? 3000);
const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
const dataDir = resolve(env.DATA_DIR ?? join(root, "data"));
const live = publicUrl.startsWith("https://");

for (const fake of ["FAKE_MAIL", "FAKE_AI"]) {
  if (env[fake] === "1" && live) {
    console.error(`${fake}=1 is for local use and PUBLIC_URL is an https address. Refusing to start.`);
    process.exit(1);
  }
}

mkdirSync(dataDir, { recursive: true });
const db = openDb(join(dataDir, "plannedplates.db"), env.SQLITE_JOURNAL || undefined);

const mailer = createMailer({
  resendKey: env.RESEND_API_KEY,
  from: env.MAIL_FROM ?? "PlannedPlates <hello@plannedplates.com>",
  fakeDir: env.FAKE_MAIL === "1" ? join(dataDir, "fake-mail") : null,
});

// A canned week, so the suggestion screens can be tried with no key or spend.
const fakeSuggest = async ({ openSlots }) => ({
  meals: openSlots.map((slot, i) => ({
    ...slot,
    title: ["Sheet-pan chicken fajitas", "Tomato basil pasta", "Black bean tacos"][i % 3],
    servings: 4,
    ingredients: [
      { quantity: 2, unit: "", name: "bell peppers", section: "produce" },
      { quantity: 1, unit: "", name: "onion", section: "produce" },
      { quantity: 1, unit: "tbsp", name: "olive oil", section: "pantry" },
    ],
    steps: ["Heat the oven to 425°F.", "Slice the vegetables.", "Roast for 20 minutes."],
  })),
  usage: { input_tokens: 0, output_tokens: 0 },
});

let suggest = null;
if (env.FAKE_AI === "1") suggest = fakeSuggest;
else if (env.ANTHROPIC_API_KEY) suggest = createSuggester();

const app = createApp({
  db,
  mailer,
  suggest,
  publicUrl,
  webDir: join(root, "client", "dist"),
  corsOrigin: env.CORS_ORIGIN,
  visitorHeader: env.VISITOR_HEADER,
});

const host = env.HOST ?? (live ? "0.0.0.0" : "127.0.0.1");
app.listen(port, host, () => console.log(`PlannedPlates is listening on http://${host}:${port}`));
