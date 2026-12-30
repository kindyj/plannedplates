import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { commit } from "./commit.js";
import { openDb } from "./db.js";
import { createMailer } from "./mail.js";
import { createPricer, createSuggester } from "./suggest.js";
import { createBackups, createBlobStore } from "./backup.js";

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

// Canned ideas, so the suggestion screens can be tried with no key or spend.
// From tastes: as many of these dinners as were asked for, whatever was typed.
const CANNED_DINNERS = [
  ["Lemon chicken with rice", "chicken thighs", "meat"],
  ["Black bean tacos", "black beans", "pantry"],
  ["Salmon with green beans", "salmon fillets", "meat"],
  ["Pasta with spinach", "spaghetti", "pantry"],
  ["Tofu stir-fry", "firm tofu", "produce"],
  ["Turkey chili", "ground turkey", "meat"],
  ["Lentil curry", "red lentils", "pantry"],
];
const fakeDinners = ({ most }) =>
  CANNED_DINNERS.slice(0, most).map(([title, main, section]) => ({
    saved: null,
    missing: [],
    title,
    servings: 4,
    ingredients: [
      { quantity: 1, unit: "lb", name: main, section, on_hand: false },
      { quantity: 1, unit: "", name: "onion", section: "produce", on_hand: false },
      { quantity: 2, unit: "clove", name: "garlic", section: "produce", on_hand: false },
    ],
    steps: ["Cook the onion and garlic.", `Add the ${main} and cook through.`],
  }));

// From what is on hand: each saved recipe that uses something typed, as if
// all of it were on hand, then one meal for each thing typed, each needing
// one thing bought.
const fakeFromOnHand = ({ onHand, saved, most }) =>
  [
    ...saved.map((recipe, i) => ({
      saved: i + 1,
      missing: [],
      title: recipe.title,
      servings: 4,
      ingredients: [],
      steps: [],
    })),
    ...onHand
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => ({
        saved: null,
        missing: [],
        title: item[0].toUpperCase() + item.slice(1),
        servings: 4,
        ingredients: [
          { quantity: null, unit: "", name: item, section: "other", on_hand: true },
          { quantity: 1, unit: "", name: "lemon", section: "produce", on_hand: false },
        ],
        steps: ["Cook it.", "Squeeze the lemon over it."],
      })),
  ].slice(0, most);

const fakeSuggest = async (input) => ({
  ideas: input.tastes != null ? fakeDinners(input) : fakeFromOnHand(input),
  usage: { input_tokens: 0, output_tokens: 0 },
});

// Canned prices: every item costs $6, and anything with "paper", "soap" or "water" in its name is a household item.
const fakePrice = async ({ items }) => ({
  items: items.map((label) => ({ price: 6, kind: /paper|soap|water/i.test(label) ? "household" : "food" })),
  usage: { input_tokens: 0, output_tokens: 0 },
});

let suggest = null;
let price = null;
if (env.FAKE_AI === "1") {
  suggest = fakeSuggest;
  price = fakePrice;
} else if (env.ANTHROPIC_API_KEY) {
  suggest = createSuggester();
  price = createPricer();
}

const app = createApp({
  db,
  mailer,
  suggest,
  price,
  publicUrl,
  webDir: join(root, "client", "dist"),
  corsOrigin: env.CORS_ORIGIN,
  visitorHeader: env.VISITOR_HEADER,
  commit,
});

const host = env.HOST ?? (live ? "0.0.0.0" : "127.0.0.1");
const server = app.listen(port, host, () => console.log(`PlannedPlates is listening on http://${host}:${port}`));
const stopTidying = app.startTidying();
server.on("close", stopTidying);
server.on("close", app.startRemovingOldMealMarks());

// The host sets IDENTITY_ENDPOINT and IDENTITY_HEADER itself once the web app
// has a managed identity.
const containerUrl = env.BACKUP_CONTAINER_URL;
const backups = createBackups({
  db,
  store: containerUrl
    ? createBlobStore({ containerUrl, identityEndpoint: env.IDENTITY_ENDPOINT, identityHeader: env.IDENTITY_HEADER })
    : null,
});
app.locals.backups = backups;
// On the live site a missing setting is reported every hour; locally it is normal.
if (live || containerUrl) server.on("close", backups.start());
