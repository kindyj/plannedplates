# PlannedPlates

Weekly meal planner for phones: a week's plan, a recipe library, a grocery list built from the plan, and meal suggestions from Claude. A public product with open sign-up, at plannedplates.com. The repository is public: nothing secret or personal goes in a file, a commit message or an issue.

## Decisions the owner made (2026-12-09)

- **One codebase for the website and the iPhone app.** The client is Expo (React Native); the website is its web export. Do not add a web-only front end or a separate native app.
- Public product from the first version: anyone can sign up.
- First version: week plan, recipe library, grocery list, AI suggestions, copy a past week.
- Separate from `OrderGroceries` (the Kroger cart project) for now.
- Open source from day one.

## Layout

- `server/index.js` reads the environment and starts the server. `server/app.js` holds every route and `LIMITS`. `server/db.js` is the schema. `server/auth.js` is password hashing and tokens. `server/throttle.js` slows password guessing. `server/ingredients.js` reads typed ingredient lines and builds the grocery list; it touches neither the clock nor the database. `server/batches.js` splits a week's list into orders that each reach the delivery minimum; it too touches neither the clock nor the database. `server/suggest.js` is the only file that talks to Claude (meal suggestions and reading photos of food on Opus, price estimates on Haiku). `server/photos.js` tells a photo's type and pixel size from its first bytes, without decoding it. `server/mail.js` is the only file that talks to Resend. `server/dates.js` is date arithmetic.
- `client/src/app/` holds the screens (Expo Router: one file per route). `(tabs)/` holds the four tabs. `client/src/lib/api.ts` is the only place the app calls the server. `client/src/lib/session.tsx` holds who is signed in and the week on screen. `client/src/components/ui.tsx` holds the shared controls. `client/src/app/invite.tsx` is the screen an invitation link opens.
- `docs/hosting.md` is how the site is hosted and deployed (Azure behind Cloudflare). Read it before touching Azure, DNS, an app setting or a deploy. `scripts/deploy.sh` deploys; `scripts/set-key.ps1` puts an API key on the host; `azure/origin-access.json` is the rule that only Cloudflare reaches the app.
- `test/api.test.js` drives the real HTTP API against an in-memory database with email and Claude replaced by stand-ins.

## Commands

- `npm test` runs the server tests (about 5 seconds; every sign-up hashes a password at the real cost).
- `npm run build:web` exports the client to `client/dist`, which `npm start` serves. The server reads `client/dist` from disk, so rebuild after a client change.
- `npm start` runs on port 3000 and reads `.env` if present. `.env.example` lists every setting.
- In `client/`: `npx tsc --noEmit` and `npx expo lint`. Both must be clean before a change is done.

## Rules that hold everywhere

- **Every query on a household's data filters by `req.household`.** Keep the test "one household cannot read or change another's recipes and plan" passing, and extend it for a new table.
- **A new table that holds a household's data follows `households` or `users` by `ON DELETE CASCADE`.** A test fails otherwise. Deleting an account must take everything with it (Apple requires in-app account deletion).
- **A person is in exactly one household, and several people can share one.** Someone joins by accepting an invitation emailed to their address, and what they had before is left behind. Leaving or being removed puts them in a new household of their own. The member who has been in a household longest is the one who may remove others.
- **A household is deleted in one place, `dissolveIfEmpty` in `server/app.js`,** when its last member leaves it or deletes their account. A person changes household only through `rehome`. What is counted per person by the day (Claude calls, invitations sent) must survive both.
- **Sign-in is a bearer token, never a cookie.** The iPhone app and the website use the same routes. Only the token's hash is stored.
- **A day is the device's local date,** sent as `YYYY-MM-DD`. The server never decides what day it is for a plan; the one exception is the daily cap on suggestions, counted by UTC day.
- **Suggestions come two ways, with no day or meal of the day, and nothing is planned until the person places one.** Both share the household's daily cap.
  - From what the person has on hand: only the meals it can make, however few, kept to the work they choose (Simple: about 30 minutes, few steps, common techniques; or Any). A placed one is planned as already had, and what it still needs goes on the week's list as added items. The household's saved recipes that use something on hand are sent with their ingredients (`recipesUsing` in `server/ingredients.js`); one of those that comes back is shown as it was saved and planned as that recipe, not saved again.
  - The list of what is on hand can start from photos. `POST /on-hand/photos` reads them into lines the person checks and corrects before asking; it is a call of its own and counts as one of the day's suggestions. Photos are never stored or logged, and their count, size and type are bounded by `LIMITS` and checked before the call is counted. Only this route reads a body larger than the 64 kb every other route takes. What the photos were read as is untrusted text, sent on escaped inside `<on_hand>` like typed text. The list itself is used once and not saved.
  - From a line of tastes the person types: dinners only, at most one for each dinner not yet planned from the device's today to the end of the week, and no call when none is open. The call is told the line and that week's planned dinners, nothing else of the household's. A placed one is planned like any meal (`from: "tastes"` on `POST /plan/accept`), so its recipe's ingredients are on the list.
- **A price or a food-or-household mark the person set is never replaced by an estimate.** Both are remembered per household in `item_facts`.
- **A Claude call goes through `server/suggest.js`, is counted in `ai_calls` before it is made, and needs a confirmed email.** Open sign-up means anyone can spend the API key.
- **A column added to a table that already exists goes in `ADDED_COLUMNS` in `server/db.js`,** not in `SCHEMA`, and an index on such a column in `ADDED_INDEXES`. `CREATE TABLE IF NOT EXISTS` leaves the live database's table as it is, so a column written only into `SCHEMA` exists in tests and is missing on the host.
- **A row read before an `await` is checked again in the write that follows it.** SQLite gives the id of a deleted row to the next one made, so an id alone does not say it is still the same account, household or call. Match something that cannot be reused as well: the session's token hash, the password hash, or the row's own content.
- **A transaction is one synchronous call** (`transaction()` in `server/db.js`), never held open across an `await`.
- **Every server a test starts listens on `127.0.0.1`.** With no host it is reachable from the local network and opens a Windows firewall prompt.
- **Limits are `LIMITS` in `server/app.js`,** the same for everyone.

## Risks stay in a private register, out of this repository

This repository is public, and so is everything attached to it: issues, pull request titles and bodies, review comments, commit messages, branch names, docs, code comments and test names.

- **The test for what is sensitive:** could a stranger use the description to abuse the site, cost the owner money or reach someone else's data? If yes, it is a risk and it stays private. If no, it is an ordinary bug or edge case and goes on the board as usual. When unsure, treat it as a risk and ask the owner.
- **Known risks live in a private register:** `risk-register.md` in the private repository `kindyj/plannedplates-private`, checked out beside this one at `../plannedplates-private`. Read it before reviewing a pull request or filing anything about security or abuse. A risk listed there is not a finding unless the change makes it worse. A row marked as not ruled on is known, but is not the owner's decision.
- **Never describe a weakness publicly until its fix is deployed.** That covers how a limit can be got round, what an attacker would send, and which protection is missing. Write it in the register instead, and never copy the register or its rows into this repository.
- **A newly found risk becomes a register row, not an issue.** It becomes a board issue only when the owner says it is to be worked on. That issue, the branch and the pull request for the fix have neutral names ("Tighten request handling") and say what to build, not how the gap is used. The fix itself is public once pushed, so keep code comments and test names to what the code does.
- **A review comment on a pull request carries the verdict and the findings that are safe to publish.** A reviewer returns security findings to the session that launched it, which records them in the register; if such a finding blocks the change, the comment says "Verdict: REQUEST CHANGES" and that the reason was returned privately. Brief every reviewer with this rule.
- **Public text that already describes an unfixed weakness** is reported to the owner, who decides whether it is edited. Do not edit or delete it unasked: the history keeps the old text, and an edit draws attention.
- **If the register is not on the machine, stop and say so** rather than reviewing or filing without it.
- This is separate from the rule at the top that no secret or personal detail goes in a file, a commit message or an issue; both apply.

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
- Real email works on the live site (confirmed 2026-12-10). The prompts in `server/suggest.js` (meals from what is on hand; reading photos of food; dinners from tastes; price estimates) have not been run against the real API by a test: tests and the local stand-in never call Claude.
