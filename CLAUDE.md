# PlannedPlates

Weekly meal planner for phones: a week's plan, a recipe library, a grocery list built from the plan, and meal suggestions from Claude. A public product with open sign-up, at plannedplates.com. The repository is public: nothing secret or personal goes in a file, a commit message or an issue.

## Decisions the owner made (2026-12-09)

- **One codebase for the website and the iPhone app.** The client is Expo (React Native); the website is its web export. Do not add a web-only front end or a separate native app.
- Public product from the first version: anyone can sign up.
- First version: week plan, recipe library, grocery list, AI suggestions, copy a past week.
- Separate from `OrderGroceries` (the Kroger cart project) for now.
- Open source from day one.

## Layout

- `server/index.js` reads the environment and starts the server. `server/app.js` holds every route and `LIMITS`. `server/db.js` is the schema. `server/auth.js` is password hashing and tokens. `server/throttle.js` slows password guessing. `server/ingredients.js` reads typed ingredient lines and builds the grocery list; it touches neither the clock nor the database. `server/suggest.js` is the only file that talks to Claude. `server/mail.js` is the only file that talks to Resend. `server/dates.js` is date arithmetic.
- `client/src/app/` holds the screens (Expo Router: one file per route). `(tabs)/` holds the four tabs. `client/src/lib/api.ts` is the only place the app calls the server. `client/src/lib/session.tsx` holds who is signed in and the week on screen. `client/src/components/ui.tsx` holds the shared controls.
- `docs/hosting.md` is how the site is hosted and deployed (Azure behind Cloudflare). Read it before touching Azure, DNS, an app setting or a deploy. `scripts/deploy.sh` deploys; `azure/origin-access.json` is the rule that only Cloudflare reaches the app.
- `test/api.test.js` drives the real HTTP API against an in-memory database with email and Claude replaced by stand-ins.

## Commands

- `npm test` runs the server tests (about 5 seconds; every sign-up hashes a password at the real cost).
- `npm run build:web` exports the client to `client/dist`, which `npm start` serves. The server reads `client/dist` from disk, so rebuild after a client change.
- `npm start` runs on port 3000 and reads `.env` if present. `.env.example` lists every setting.
- In `client/`: `npx tsc --noEmit` and `npx expo lint`. Both must be clean before a change is done.

## Rules that hold everywhere

- **Every query on a household's data filters by `req.household`.** Keep the test "one household cannot read or change another's recipes and plan" passing, and extend it for a new table.
- **A new table that holds a household's data follows `households` or `users` by `ON DELETE CASCADE`.** A test fails otherwise. Deleting an account must take everything with it (Apple requires in-app account deletion).
- **Sign-in is a bearer token, never a cookie.** The iPhone app and the website use the same routes. Only the token's hash is stored.
- **A day is the device's local date,** sent as `YYYY-MM-DD`. The server never decides what day it is for a plan; the one exception is the daily cap on suggestions, counted by UTC day.
- **A Claude call goes through `server/suggest.js`, is counted in `ai_calls` before it is made, and needs a confirmed email.** Open sign-up means anyone can spend the API key.
- **A transaction is one synchronous call** (`transaction()` in `server/db.js`), never held open across an `await`.
- **Every server a test starts listens on `127.0.0.1`.** With no host it is reachable from the local network and opens a Windows firewall prompt.
- **Limits are `LIMITS` in `server/app.js`,** the same for everyone.

## Risks and edge cases stay off the board and out of this repository

This repository is public, and so are its issues, pull requests, review comments and commit messages.

- **Known risks and edge cases live in a private register:** `risk-register.md` in the private repository `kindyj/plannedplates-private`, checked out beside this one at `../plannedplates-private`. Read it before reviewing a pull request or filing anything about security, abuse or an edge case. A risk listed there is not a finding unless the change makes it worse.
- **Never describe a weakness that is not yet fixed anywhere public:** not in an issue, a pull request body, a review comment, a commit message or a doc. That covers how a limit can be got round, what an attacker would send, and which protection is missing. Write it in the register instead.
- **A newly found risk or edge case becomes a register row, not an issue.** It becomes a board issue only when the owner says it is to be worked on, or when it is an ordinary bug whose description helps nobody misuse the site. An issue that tracks a fix for a register row has a neutral title ("Harden the sign-in throttle") and a body that says what to build, not how the gap is used.
- **A review comment on a pull request carries the verdict and the findings that are safe to publish.** A reviewer returns security findings to the session that launched it, which records them in the register. Brief every reviewer with this rule.
- **If the register is not on the machine, stop and say so** rather than reviewing or filing without it.

## Expo

- **Before using an Expo or Expo Router API, read the docs for the installed SDK** (`expo` major version in `client/package.json`; docs index at https://docs.expo.dev/llms.txt). Expo renames and removes APIs every release, so remembered usage is often wrong.
- **Add client packages with `npx expo install <package>`,** not `npm install`: it picks the version that matches the SDK.
- **Never pass an array as `style` to the child of an `asChild` component** (`TabList`, `TabTrigger`, `Link`). The slot merges styles by spreading them, an array becomes the keys `0`, `1`, and the page crashes with "Failed to set an indexed property [0] on 'CSSStyleDeclaration'". Build one object instead.
- **A `Stack.Protected` group names where to send people with `redirectTo`.** Without it the router picks "the first available screen", which sent signed-out visitors to the password-reset screen.
- **A screen that finishes with "go back" uses `leave(fallback)` from `client/src/lib/nav.ts`.** A screen opened from a link or a reload has no history, and `router.back()` then does nothing.
- `Alert.alert` does nothing on the web. Use `confirm()` from `ui.tsx`.
- Tab files come in pairs: `app-tabs.tsx` (native tabs) and `app-tabs.web.tsx` (the website's bottom bar). A new tab goes in both.
- `ios/` and `android/` are generated. Never create or edit them by hand; configure native behavior in `client/app.json`.

## Not yet true

- The iPhone build has never been run: only the website has been tried (in a desktop browser at phone size). Native-only code (`app-tabs.tsx`, secure storage) is type-checked and nothing more.
- No real email or real Claude call has been made.
