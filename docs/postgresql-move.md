# Moving the database to PostgreSQL: the plan

This is step 1 of issue #153. It says what in this repository reaches the database, what has to change, and in what order. It changes nothing by itself. Build one slice from this document, the slice's issue and the code.

Line numbers are those of commit `21dda809cd176b1a3fade1d353a755cb592dc276`. They move as slices merge: find a place by its function or route.

**What was not checked.** The PostgreSQL forms below were written from PostgreSQL's documented behaviour and have not been run. Slice 2 gives the test database that runs them. The standard's database layer had not arrived in this repository when this was written, so nothing here describes its interface.

## Decided already

The owner decided these on issue #153. Do not ask them again.

On 2026-12-30, for every app's move:

> 1. **Migrations.** PostgreSQL gets its own list starting at 1, whose first entry is the whole current schema. The SQLite entries stay untouched and are deleted with SQLite. Until then one test proves the two schemas match.
> 2. **What a schema deploy waits for.** Nothing: on PostgreSQL a deploy that changes the schema does not wait for a backup, because the server's point-in-time restore can return to any minute. The health route reports the age of the last nightly dump.
> 3. **The setting that chooses the database.** The code merges first and keeps using SQLite while the setting is absent. The setting is added only at the switch, after the data is copied and compared.
> 4. **The owner's files.** Each pull request changes the lines of `CLAUDE.md` and the decision records that it makes untrue, saying only what the standard and the owner's recorded decisions say, with two independent reviews.

> On a developer's machine and the PC that deploys, tests run on PGlite; the whole suite meets a real PostgreSQL in CI (`STANDARD.md`, "Database").

In the issue itself (2026-12-29):

> **Here** the existing tables keep their integer row ids (a decided exception).

The issue's own rules also hold in every slice: plain SQL with parameters and no ORM; every row read back is parsed with zod; every query has a test against a real database; every transaction runs on one client and takes the app's advisory lock first; the app signs in with its own login, never an administrator's; no test is skipped or weakened, and a missing test database fails the run.

Two things follow:

- Rule 1 replaces the sentence in step 3 of the issue about rewriting the first entries in place.
- Rule 3 means the same code runs on both databases from slice 3 until slice 16. So each statement is written once, in a form both databases take, wherever such a form exists.

## The inventory

### How it was made

Each search was run in Git Bash at the repository's root, on the commit above, in this form:

```bash
git grep -nE '<pattern>' -- server scripts test | wc -l
```

A search counts lines. One line can be in more than one search.

| Pattern | Lines | Slices (lines in each) |
| --- | --- | --- |
| `\.prepare\(` | 262 | 3 (48), 4 (30), 5 (16), 6 (25), 7 (12), 8 (31), 9 (21), 10 (10), 11 (3), 16 (66) |
| `\b(db\|old\|opened\|fresh\|raw\|holder\|direct\|writer\|database)\.exec\(` | 79 | 3 (1), 5 (4), 16 (74) |
| `\btransaction\(` | 28 | 3 (5), 4 (2), 5 (1), 6 (3), 7 (2), 8 (3), 9 (5), 10 (2), 16 (5) |
| `\bopenDb(Before)?\(` | 52 | 11 (11), 12 (1), 16 (40) |
| `DatabaseSync\(` | 23 | 16 (23) |
| `node:sqlite` | 7 | 16 (7) |
| `PRAGMA` | 28 | 11 (1), 16 (27) |
| `sqlite\.backup\|VACUUM INTO\|\bsnapshot\b` | 18 | 16 (18) |

Together these are **468 different lines**. Each belongs to exactly one slice, and each slice below lists its lines. That was checked by a script that ran the searches again and gave every line one slice; none was left over.

Four more searches, for what the first eight do not show:

- `\.exec\(` prints 89 lines. 79 are the database's (above). The other 10 are regular expressions: `server/app.js` 1487 and 1596, `server/auth.js` 39, `server/backup.js` 124 and 127, `server/ingredients.js` 144, 231, 233 and 242, `test/api.test.js` 134.
- `from "(\./|\.\./server/)db\.js"` prints 7 lines, the files that import `server/db.js`: `server/app.js` (slice 10), `server/index.js` (slice 12), `test/build.test.js` (slice 11), `server/backup-check.js`, `test/db.test.js`, `test/backup.test.js` and `test/api.test.js` (slice 16).
- `from "\.\./server/backup(-check)?\.js"` prints 4 lines: `scripts/restore-backup.js`, `scripts/check-backup-access.js` and two in `test/backup.test.js`. All are slice 16. The first script opens a database through `restoreBackup`; the second opens none.
- `\bcreateApp\(` prints 14 lines: the definition, `server/index.js`, and 12 in `test/`. Slice 1 keeps them unchanged, and slice 11 changes them.

Outside `server`, `scripts` and `test`, no code reaches the database. These files talk about it: `CLAUDE.md`, `README.md`, `docs/hosting.md`, `.env.example`, `.gitignore`, `.github/workflows/backup-check.yml` and the `azure/backup-*` files. `scripts/deploy.sh` runs the tests, so it runs them on PGlite from slice 11. `scripts/setup-backups.sh` makes the storage for the file backup. The client reaches the database only through the API.

### By file

| File | How it reaches the database | Slices |
| --- | --- | --- |
| `server/app.js` | Every route's statements (122 `prepare`, 23 `transaction`) | 3 to 10 |
| `server/db.js` | Opens the file, sets its `PRAGMA`s, makes and changes the schema: `openDb`, `addColumn`, `numberAiCallsForGood`, `transaction` | 16 (this move leaves it alone until then) |
| `server/index.js` | `openDb`, and passes the connection to `createApp` and `createBackups` | 12 |
| `server/backup.js` | `snapshot` and `startBackup` (the backup API, or `VACUUM INTO`), `closeAccess`, `prepareRestored` | 16 |
| `server/backup-check.js` | `objectsIn`, `schemaObjects`, `assertSound`, and the worker that opens a copy | 16 |
| `test/api.test.js` | Opens databases, and reads and fills tables directly | 3 to 6, 8, 9, 11, 16 |
| `test/build.test.js` | Opens one database for an app | 11 |
| `test/db.test.js`, `test/db-before-autoincrement.js`, `test/backup.test.js` | Old and copied SQLite files | 16 |

`server/auth.js`, `server/batches.js`, `server/dates.js`, `server/ingredients.js`, `server/mail.js`, `server/suggest.js` and `server/throttle.js` reach no database. `recipesThatFit` in `server/ingredients.js` reads from a generator that does, so slice 10 covers it.

## Why the slices are in this order

**A caller moves before the helpers it shares.** Code inside a synchronous transaction cannot await. A moved route can still call a synchronous helper on the same SQLite connection. So orders move before the list they read, the list before staples, and the plan before recipes. No helper then needs two forms, and each slice only adds `await` to callers that are already async.

Four mistakes to look for in every slice:

- An `await` left out before a helper whose result goes into an answer. The answer then holds `{}`.
- A `try` around a promise that is not awaited. It catches nothing.
- `map` or `Promise.all` over database calls inside a transaction. A transaction is one connection: use a loop that awaits.
- A count compared or added while it is still text (see "Numbers" below).

## The slices

One pull request each, in this order. "Makes untrue" names the sentences the slice's pull request changes. Any slice that changes a line of `CLAUDE.md` or `docs/hosting.md` gets two independent reviews (rule 4). There is no `docs/decisions` folder in this repository today; if one exists by then, the same holds for its records.

| Slice | What it is | Size | Inventory lines |
| --- | --- | --- | --- |
| 1 | Add an async database interface over SQLite | M | 0 |
| 2 | Add the PostgreSQL schema as its own migrations list | M | 0 |
| 3 | Move sharing a household and deleting an account to the async database interface | M | 54 |
| 4 | Move sign-in and sessions to the async database interface | M | 32 |
| 5 | Move suggestions and the count of Claude calls to the async database interface | S | 21 |
| 6 | Move orders and prices to the async database interface | M | 28 |
| 7 | Move the grocery list to the async database interface | S | 14 |
| 8 | Move staples to the async database interface | M | 34 |
| 9 | Move the week's plan to the async database interface | L | 26 |
| 10 | Move recipes to the async database interface | S | 12 |
| 11 | Run the whole test suite on PostgreSQL | L | 14 |
| 12 | Choose the database by a setting, SQLite while it is absent | M | 1 |
| 13 | Report the age of the last nightly database dump | M | 0 |
| 14 | Add a script that copies a SQLite database to PostgreSQL and proves the copy | L | 0 |
| 15 | Switch the live site to PostgreSQL | S | 0 |
| 16 | Remove SQLite and the file backup | L | 232 |

The lines add up to 468. Slices 1 to 10 are step 2 of the issue (slice 2, the schema, is taken early from step 3), 11 to 13 are step 3, 14 and 15 are step 4, and 16 is step 5.

### Slice 1. Add an async database interface over SQLite

**Size M.** Every later slice moves code onto one interface. This one adds the interface, with SQLite behind it, and moves no route.

**Covers.** `transaction` in `server/db.js` stays as it is for the code not moved yet. `createApp` in `server/app.js` wraps the connection it is given, so the 14 lines that make an app do not change.

**Inventory lines (0).**

**What changes.**

- A SQLite implementation of the standard's database interface, in a file of its own. It takes the connection `openDb` returns. It turns the interface's parameter markers into the form `node:sqlite` binds.
- Statements and transactions wait in one queue for the connection. A statement sent from outside a transaction never runs inside it.
- The SQLite implementation answers within the same turn of the event loop, and a transaction waits for nothing but its own statements. This is what lets a moved route and a route not moved yet share one connection (see "One writer at a time", fact 2).
- One error for a refused unique value, naming the table and column, so no route reads a SQLite error number.
- `asPerson(req, work)` (or another name): runs `work` in a transaction that first reads the session and its account again and gives `work` the account row read there, and with it the household (fact 1). `rehome`, `moveOut` and `countAiCall` take the whole account row and use its `household_id`.
- Each row read through the interface is parsed with a zod schema, and a row that does not fit is an error.

**What its tests must show.** A transaction that throws leaves nothing behind. Two transactions started together run one after the other. A statement sent while a transaction is open waits for it. A synchronous route not moved yet, called while an async transaction is running, never runs in the middle of it. `asPerson` answers 401 when the session has gone, and gives `work` the account as it is now, so a changed household is the one used. The whole present suite passes unchanged.

**Waits on.** The standard's database layer, in an "Adopt version X of the app standard" issue. Question 1 under "Not settled". Issue #140 first, so the work is checked on one Node version.

**Makes untrue.** `CLAUDE.md`: "A transaction is one synchronous call (`transaction()` in `server/db.js`), never held open across an `await`" (from here it may await its own statements and nothing else); the "Layout" line gains the new file.

### Slice 2. Add the PostgreSQL schema as its own migrations list

**Size M.** PostgreSQL gets its own list, whose first entry is the whole current schema. It comes early so that each later slice can run its statements on both databases.

**Covers.** No line of the inventory changes. It reads `SCHEMA`, `ADDED_COLUMNS`, `ADDED_INDEXES` and the rebuilt `ai_calls` in `server/db.js` and leaves them untouched.

**Inventory lines (0).**

**What changes.**

- A migrations list for PostgreSQL that starts at 1. Entry 1 is all 15 tables, their 14 named indexes (2 of them partial), checks, defaults and references, as `openDb` leaves a new database.
- The forms in "SQLite's own dialect" for ids, times, `REAL`, defaults and text order.
- The list runs through the standard's migrations runner.
- A helper for tests that gives an empty PGlite database with the list applied.

**What its tests must show.** The two schemas match: same tables, columns, which may be null, defaults, checks, primary and unique keys, references with what happens on delete, and indexes with their conditions. The test fails when a column is added to one side only. Running the list twice changes nothing the second time. An id is never given again after its row is deleted.

**Waits on.** The standard's database layer (runner and test database). Questions 1, 2 and 4. Issue #46 (pull request #61) merged first; if it merges later, this slice's test and entry 1 take it in. It does not need slice 1 and can be built beside it.

**Makes untrue.** `CLAUDE.md`: "A column added to a table that already exists goes in `ADDED_COLUMNS`" is no longer the whole rule until slice 16 (see question 4); the "Layout" sentence "`server/db.js` is the schema".

### Slice 3. Move sharing a household and deleting an account to the async database interface

**Size M.** Sharing and account deletion change which household a person is in. They call the shared helpers of no other database feature inside their transactions, so they can go first.

**Covers.** `server/app.js`: `membersOf`, `openInvitations`, `forgetOldInvitations`, `tidy`, `startTidying`, `invitationFor`, `dissolveIfEmpty`, `rehome`, `moveOut`; `GET /household`, `POST /household/invitations`, `DELETE /household/invitations/:id`, `POST /invitations/show`, `POST /invitations/accept`, `POST /household/leave`, `DELETE /household/members/:id`, `DELETE /account`.

**Inventory lines (54).**

- `server/app.js` (30): 422, 426, 430, 432, 1058, 1061, 1067, 1096, 1106, 1107, 1110, 1118, 1119, 1127, 1146, 1150, 1155, 1159, 1176, 1183, 1191, 1193, 1204, 1209, 1214, 1216, 1220, 1224, 1228, 1231
- `test/api.test.js` (24): 1258, 1261, 2622, 2648, 2665, 2696, 2699, 2718, 2719, 2720, 2808, 2821, 2843, 2854, 2872, 2916, 2930, 2940, 2949, 2958, 2964, 2965, 2984, 3065

**What changes.**

- The functions and routes above use the async interface.
- `forgetOldInvitations()` runs once inside `createApp`, which cannot wait. It moves to a start-up step that is awaited before the server listens.
- `startTidying` awaits the tidy inside its `try`. A `try` around a promise nobody awaits catches nothing, and the failure would end the process.
- `datetime('now')` in `POST /invitations/accept` becomes a value the app passes in, in the same text form.
- `POST /invitations/accept` and `POST /household/leave` read the account again after their write and take it as given. That read stays in the write's transaction, or a missing row is handled.

**What its tests must show.** The sharing and account-deletion tests, with their direct statements moved to the interface. A tidy whose database call is refused is logged and goes no further. Two people accepting the last place at once: one joins, one is refused. Each statement also runs on the PostgreSQL schema.

**Waits on.** Slices 1 and 2. Question 7.

**Makes untrue.** None expected. `dissolveIfEmpty` and `rehome` keep their names and stay in `server/app.js`.

### Slice 4. Move sign-in and sessions to the async database interface

**Size M.** Every route past sign-in begins with the session read, so this slice carries fact 1 for the whole app.

**Covers.** `server/app.js`: `publicUser`, `startSession`, `emailToken`, `redeemEmailToken`, `sendVerification`; the middleware that reads the session; `POST /auth/signup`, `/auth/signin`, `/auth/verify`, `/auth/forgot`, `/auth/reset`, `/auth/signout`, `/auth/resend-verification`; `GET /me`; `PUT /household`; the constant `SQLITE_CONSTRAINT_UNIQUE`.

**Inventory lines (32).**

- `server/app.js` (20): 215, 217, 226, 234, 235, 246, 286, 295, 296, 298, 318, 326, 332, 339, 359, 361, 364, 380, 394, 413
- `test/api.test.js` (12): 2887, 2888, 2893, 2894, 2895, 2906, 3361, 3365, 3366, 3367, 3380, 3382

**What changes.**

- The functions and routes above use the async interface. Every caller of `publicUser` awaits it, those of slice 3 included: a promise put in an answer is sent as `{}`.
- Redeeming a link and what it does (confirm the address; set the password and end the sessions) become one transaction.
- An expired link is deleted today and then refused. A refusal thrown inside the transaction would undo the deletion. Whether the link is still deleted is question 12.
- `POST /auth/signin` reads the account again after making the session and takes it as given. That read stays in one transaction with the session, or a missing row is handled.
- Replacing an emailed link (delete the old, insert the new) becomes one transaction.
- The refused second sign-up is read from the interface's unique error, not from `errcode` 2067.
- `datetime('now')` in `/auth/verify` and `/auth/reset` becomes a value the app passes in, in the same text form.

**What its tests must show.** The sign-in, session, verify and reset tests, with their direct statements moved. Two sign-ups for one address at once answer 201 and 409. One link used twice at once works once. A reset that fails part way leaves the link usable and the password as it was. Each statement also runs on the PostgreSQL schema.

**Waits on.** Slice 3. Question 12.

**Makes untrue.** None expected.

### Slice 5. Move suggestions and the count of Claude calls to the async database interface

**Size S.** The count of calls is used by suggestions and by price estimates, so it moves before orders.

**Covers.** `server/app.js`: `countAiCall`, `recordUsage`, `unansweredCall`, `savedUsing`, `countSuggestion`; `POST /weeks/:start/suggest`, `POST /weeks/:start/suggest/dinners`.

**Inventory lines (21).**

- `server/app.js` (7): 1246, 1248, 1250, 1253, 1263, 1287, 1353
- `test/api.test.js` (14): 3205, 3270, 3280, 3290, 3291, 3298, 3304, 3413, 3416, 3417, 3419, 3442, 3450, 3455

**What changes.**

- The functions and routes above use the async interface. `recordUsage` awaits its write inside its `try`, and every caller awaits it.
- `savedUsing` needs no order among one recipe's ingredients: `recipesUsing` only counts them.
- The tests that refuse a usage write with a SQLite trigger refuse it through a stand-in for the interface instead, so they run on either database and check the same thing.

**What its tests must show.** The suggestion, daily-cap and token-use tests, with their direct statements moved. Calls started together count one by one and stop at the cap. A failure to record token use still returns the answer. Each statement also runs on the PostgreSQL schema.

**Waits on.** Slice 4.

**Makes untrue.** None expected.

### Slice 6. Move orders and prices to the async database interface

**Size M.** Orders read the grocery list and the staples, and nothing calls orders, so they move before both.

**Covers.** `server/app.js`: `orderLines` (its price read), `placedKeys`, `itemNames`, `unlistedMarks`, `saveFact`; `GET /weeks/:start/orders`, `PUT /weeks/:start/orders/placed`, `PUT /items/fact`, `POST /weeks/:start/orders/estimate`; the constant `NEAR_WEEK`, which slices 7, 8 and 9 also use.

**Inventory lines (28).**

- `server/app.js` (18): 1412, 1464, 1498, 1502, 1515, 1565, 1592, 1597, 1602, 1612, 1619, 1630, 1632, 1634, 1640, 1660, 1683, 1686
- `test/api.test.js` (10): 1966, 2049, 2050, 2051, 2060, 2179, 2182, 2212, 3392, 3393

**What changes.**

- The functions and routes above use the async interface.
- A replacement for `NEAR_WEEK` whose two dates are worked out in JavaScript with `addDays` and passed in. The SQL then has no date function. Slices 7, 8 and 9 change their own uses; the old constant goes with the last.
- `INSERT OR IGNORE` into `grocery_ordered` becomes `ON CONFLICT DO NOTHING`.
- `boughtBy` has a default argument that calls `itemNames`; it must be awaited.
- `placedKeys` names its order. `unlistedMarks` spells a row as the first mark read. Today the marks come in the order of the primary key: `week_start`, then `key`. PostgreSQL refuses `SELECT DISTINCT key ... ORDER BY week_start`, so keeping that order needs a grouped form: `GROUP BY key ORDER BY min(week_start), key`.

**What its tests must show.** The orders, prices and marks tests, with their direct statements moved. Two requests that mark items at once never pass the week's limit. A price a person sets while an estimate is awaited is kept. Each statement also runs on the PostgreSQL schema.

**Waits on.** Slice 5. Issue #46 (pull request #61) merged first, or held until this slice has merged.

**Makes untrue.** None expected.

### Slice 7. Move the grocery list to the async database interface

**Size S.** Its only callers with a transaction are orders, which have moved by now.

**Covers.** `server/app.js`: `weekRows`, `weekList`, the constant `SHOWN`; `GET /weeks/:start/grocery`, `PUT /weeks/:start/grocery/check`, `POST /weeks/:start/grocery/extras`, `PUT` and `DELETE /grocery/extras/:id`.

**Inventory lines (14).**

- `server/app.js` (14): 791, 803, 855, 860, 881, 883, 886, 889, 899, 903, 910, 920, 921, 923

**What changes.**

- The functions and routes above use the async interface. `weekList` has a default argument that calls `weekRows`; it must be awaited.
- Counting a week's added items and adding one become one transaction.
- `INSERT OR IGNORE` into `grocery_checks` becomes `ON CONFLICT DO NOTHING`.

**What its tests must show.** The grocery tests. New: two items added at once to a week with one place left give one 201 and one 400. Each statement also runs on the PostgreSQL schema.

**Waits on.** Slice 6.

**Makes untrue.** None expected.

### Slice 8. Move staples to the async database interface

**Size M.** Staples are read by the list and by orders, which have both moved by now.

**Covers.** `server/app.js`: `staplesOn`, `ownStaple`, `startsWeek`, `stapleWeek`, `setStapleWeek`; `POST /weeks/:start/staples`, `PUT` and `DELETE /weeks/:start/staples/:id`.

**Inventory lines (34).**

- `server/app.js` (20): 827, 931, 940, 958, 960, 971, 973, 976, 979, 984, 986, 987, 1008, 1010, 1028, 1031, 1035, 1038, 1041, 1045
- `test/api.test.js` (14): 1586, 1588, 1605, 1633, 1634, 1705, 1731, 1747, 1760, 1770, 1771, 1772, 1782, 1783

**What changes.**

- The functions and routes above use the async interface.
- `staplesOn` groups by the keys of both tables it reads columns from, orders names without `COLLATE NOCASE`, and is given its last date instead of working it out with `date()`.
- Whether the date starts one of the household's weeks is read in the same transaction as the write that depends on it.
- `INSERT OR IGNORE` into `grocery_ordered` becomes `ON CONFLICT DO NOTHING`.

**What its tests must show.** The staples tests, with their direct statements moved. The order of staples is the same for names in mixed case and with accents. Two items made staples at once never pass the household's limit. Each statement also runs on the PostgreSQL schema.

**Waits on.** Slice 7.

**Makes untrue.** None expected.

### Slice 9. Move the week's plan to the async database interface

**Size L.** The plan has the most routes and the most work inside its transactions.

**Covers.** `server/app.js`: `entriesBetween`, `requireRoomOn`, `addEntry`, `releaseItems`, `changesWeek`, `resolveEntry`, `TITLES_SQL`; `GET /weeks/:start`, `POST /plan`, `PUT` and `DELETE /plan/:id`, `PUT /plan/:id/have`, `PUT /plan/:id/recipe`, `GET /plan/titles`, `POST /weeks/:start/copy`, `POST /plan/accept`.

**Inventory lines (26).**

- `server/app.js` (24): 537, 542, 551, 564, 566, 573, 575, 584, 587, 611, 621, 622, 633, 647, 658, 666, 672, 674, 686, 688, 690, 749, 761, 767
- `test/api.test.js` (2): 440, 442

**What changes.**

- The functions and routes above use the async interface. Inside a transaction, work on each meal is a loop that awaits, never `map` or `Promise.all`: one transaction is one connection.
- The recipe a meal names, and the week a copy is made from, are read inside the transaction that writes.
- `TITLES_SQL` stops relying on SQLite's choice of row in a group (the form is under "SQLite's own dialect").
- The last use of `NEAR_WEEK` goes, and the constant with it.

**What its tests must show.** The plan, copy and accept tests, with their direct statements moved. A recipe deleted while a meal is being planned from it: the meal is refused, or planned and then kept with its title, and nothing answers 500. Two meals added at once to a day with one place left: one is refused. Each statement also runs on the PostgreSQL schema.

**Waits on.** Slice 8.

**Makes untrue.** None expected.

### Slice 10. Move recipes to the async database interface

**Size S.** The recipe helpers are called by the plan and by suggestions, so they move last. After this no route holds a SQLite call.

**Covers.** `server/app.js`: `ingredientsOf`, `ownRecipe`, `recipeJson`, `writeRecipe`; `GET` and `POST /recipes`, `GET`, `PUT` and `DELETE /recipes/:id`; the import of `transaction`. `server/ingredients.js`: `recipesThatFit`, whose list of recipes is read one at a time from the database. `test/api.test.js`: the direct tests of `recipesThatFit` (1241 to 1245).

**Inventory lines (12).**

- `server/app.js` (12): 443, 447, 474, 477, 480, 488, 490, 499, 507, 517, 520, 527

**What changes.**

- The functions and routes above use the async interface, and their callers in slices 5 and 9 await them.
- `ranked()` in `savedUsing` becomes an async generator, and `recipesThatFit` takes one. It still reads no recipe once enough fit. Its direct tests call it synchronously today: they await it and check what they check now.
- Checking that a recipe is the household's and changing or deleting it become one transaction.
- The recipe list is ordered without `COLLATE NOCASE`, and names the order of recipes with equal titles (see "Order that SQLite gives without being asked").
- `createApp` uses the connection it is given for nothing but the interface it wraps around it.

**What its tests must show.** The recipe tests and the household-separation test. The order of recipes is the same for titles in mixed case, with accents and for equal titles. A search shows no `.prepare(`, `.exec(` on a database or synchronous `transaction(` in `server/app.js`. Each statement also runs on the PostgreSQL schema.

**Waits on.** Slice 9.

**Makes untrue.** `CLAUDE.md`: the "Layout" sentence that `server/ingredients.js` "touches neither the clock nor the database" stays true only if `recipesThatFit` is handed its rows; keep it true.

### Slice 11. Run the whole test suite on PostgreSQL

**Size L.** The switch is safe only if every test passes on the database it switches to.

**Covers.** `test/api.test.js`: the shared database, every `openDb(":memory:")` that serves an app, the query-plan check and the cascade check. `test/build.test.js`: its database. `.github/workflows/test.yml`.

**Inventory lines (14).**

- `test/api.test.js` (13): 36, 446, 1266, 1268, 1281, 1301, 1397, 1433, 2991, 3001, 3028, 3041, 3058
- `test/build.test.js` (1): 70

**What changes.**

- The suite runs on SQLite, on PGlite (a developer's machine and the PC that deploys) and on a real PostgreSQL 17 (CI).
- `createApp` is handed the interface instead of a SQLite connection, by the tests and by `server/index.js`.
- In CI a missing or unreachable database fails the run.
- The cascade check and the query-plan check read PostgreSQL's catalogs and `EXPLAIN`, beside their SQLite forms until slice 16.
- Tests that hold for SQLite alone (old database files, `PRAGMA`, the file backup) keep running on SQLite. They are named in slice 16.

**What its tests must show.** Every test of the API passes on all three. The number of tests run on PostgreSQL is checked, so a test cannot drop out unseen. Requests at the same moment are tried on the real PostgreSQL, for each fact under "One writer at a time": PGlite has one connection and cannot show them.

**Waits on.** Slice 10.

**Makes untrue.** `CLAUDE.md`: "`test/api.test.js` drives the real HTTP API against an in-memory database"; "`npm test` runs the server tests (about 20 seconds...)". `README.md`: the `test/` row.

### Slice 12. Choose the database by a setting, SQLite while it is absent

**Size M.** The code merges first and keeps using SQLite. The setting is added only at the switch.

**Covers.** `server/index.js`: `openDb`, `DATA_DIR`, start-up and shut-down. `.env.example`.

**Inventory lines (1).**

- `server/index.js` (1): 27

**What changes.**

- With the setting absent the server starts as it does today. With it present it uses PostgreSQL, runs the migrations list first, and never opens or makes the SQLite file.
- With the setting present and the database out of reach the server does not fall back to SQLite.
- Closing the server closes its connections.
- The hourly file backup is not started on PostgreSQL.
- No message or log line holds the connection's password.

**What its tests must show.** Setting absent: the start-up tests as today. Setting present: the server answers from PostgreSQL and no SQLite file is made. A wrong address stops the start with a message that holds no secret.

**Waits on.** Slice 11. Question 5 (the logins and how they reach the host). The app's database and its two logins are needed to try it on the host, not to merge it.

**Makes untrue.** `docs/hosting.md`, "Settings": the list of settings. `CLAUDE.md`: "`.env.example` lists every setting" must stay true.

### Slice 13. Report the age of the last nightly database dump

**Size M.** The owner decided that the health route reports the age of the last nightly dump, and that no deploy waits for it.

**Covers.** `GET /backup` in `server/app.js`, `createBackups` in `server/backup.js` (its answer only), `.github/workflows/backup-check.yml`.

**Inventory lines (0).**

**What changes.**

- On PostgreSQL the health route reports the age of the last nightly dump. What makes the dump, where it is kept and how the app learns its age are question 8.
- On SQLite `/api/backup` answers as it does today.
- The steps to restore from a dump and to return the server to a point in time, written in `docs/hosting.md`.

**What its tests must show.** The age with a fresh dump, an old one, none, and storage that cannot be read. The route says nothing else about the dump. The daily check fails on an old age.

**Waits on.** Slice 12. Question 8.

**Makes untrue.** `docs/hosting.md`: "Backups" and "Is there a recent backup?" gain the PostgreSQL form. `CLAUDE.md`: "`server/backup.js` copies the database to Azure Blob Storage each day and is the only file that talks to it", if another file does.

### Slice 14. Add a script that copies a SQLite database to PostgreSQL and proves the copy

**Size L.** The live data has to reach PostgreSQL unchanged, and the owner needs proof that it did.

**Covers.** A new file in `scripts/` and its tests. It changes no line of the inventory. It uses made-up data only.

**Inventory lines (0).**

**What changes.**

- It opens the SQLite file read-only and changes nothing in it. It refuses a file whose tables or columns are not the ones it knows.
- It copies all 15 tables in an order that puts a row after the rows it refers to: `households`, `users`, `sessions`, `email_tokens`, `invitations`, `recipes`, `recipe_ingredients`, `plan_entries`, `grocery_checks`, `grocery_extras`, `grocery_ordered`, `ai_calls`, `item_facts`, `staples`, `staple_weeks`. Row ids are kept.
- All of it is one transaction in PostgreSQL. A failure leaves the target as it was.
- It sets each id's next value past the highest id copied. For `ai_calls` it uses the number SQLite kept in `sqlite_sequence`, because an id there is never given twice.
- It names columns, never relying on their order: a database in use since the first version has them in another order.
- It stops at a value that does not fit its column (SQLite lets text sit in a number column) and at a reference to a missing row. It names the table, the column and the row's id, never the value.
- It then proves the copy: the count of every table, and every row compared column by column. It prints counts and `same` or `different`, never a row.
- Run twice, it ends with the same result. It must not be able to overwrite a database the live site already uses; the pull request says how it knows.
- The owner's steps, written in `docs/hosting.md`: the exact commands, and what to check before and after.

**What its tests must show.** On made-up data that fills every table: counts and rows match; a second run gives the same; the file's bytes are unchanged; the next id is new in every table; a database in the shape of `test/db-before-autoincrement.js`, once opened by the present code, copies; a changed row in the target is reported; a value of the wrong type stops it with nothing written.

**Waits on.** Slice 12. Questions 2, 6, 9 and 10.

**Makes untrue.** `docs/hosting.md`: a new section. No sentence becomes untrue.

### Slice 15. Switch the live site to PostgreSQL

**Size S.** Running the copy on the live data and pointing the site at PostgreSQL are the owner's steps (`needs: josh`).

**Covers.** No code. The steps of slice 14, run by the owner, and a pull request that changes the docs.

**Inventory lines (0).**

**What changes.**

- The owner runs the copy, reads its proof, adds the setting and checks the site, with the commands in `docs/hosting.md`.
- Nothing is written to the SQLite file between the start of the copy and the switch (question 9).
- A pull request, on the day of the switch, makes the docs say what is now live.

**What its tests must show.** The copy reports every count and row the same. The site answers 200, `/api/me` answers 401, and the health route reports the dump's age. A person signed in before the switch is still signed in.

**Waits on.** Slices 13 and 14 deployed. The app's database and its two logins. Questions 5, 8, 9 and 10. The owner.

**Makes untrue.** `docs/hosting.md`: "`SQLITE_JOURNAL=DELETE` is required here"; `DATA_DIR` and `SQLITE_JOURNAL` in "Settings"; "Backups" (what is copied, when and how); "Is there a recent backup?"; "Restoring"; in "Unattended deploys", whatever then makes a database change wait for a recent backup.

### Slice 16. Remove SQLite and the file backup

**Size L.** Once the owner says the switch has held, the old path is dead code.

**Covers.** `server/db.js`, `server/backup-check.js`, the SQLite parts of `server/backup.js` (`snapshot`, `startBackup`, `checkCopy`, `restoreBackup`, `closeAccess`, `prepareRestored`), the SQLite implementation of slice 1, `scripts/restore-backup.js`, `scripts/check-backup-access.js`, `scripts/setup-backups.sh` and `azure/backup-*` if nothing uses them, the copy script, `test/db.test.js`, `test/db-before-autoincrement.js`, `test/backup.test.js`, `test/setup-backups.test.js`, the SQLite-only tests in `test/api.test.js`, and the uses of `server/db.js` in `test/deploy-conditions.test.js`.

**Inventory lines (232).**

- `server/backup-check.js` (5): 1, 12, 21, 109, 119
- `server/backup.js` (10): 7, 39, 43, 165, 281, 283, 289, 294, 298, 303
- `server/db.js` (20): 1, 165, 168, 169, 173, 175, 176, 179, 236, 238, 240, 242, 263, 265, 267, 271, 292, 293, 296, 299
- `test/api.test.js` (27): 6, 464, 465, 472, 473, 480, 481, 482, 490, 491, 501, 502, 503, 504, 506, 507, 508, 3095, 3096, 3098, 3102, 3105, 3111, 3113, 3114, 3117, 3121
- `test/backup.test.js` (81): 10, 15, 126, 128, 137, 140, 144, 146, 147, 148, 149, 150, 151, 152, 153, 155, 185, 192, 193, 206, 212, 213, 216, 218, 219, 220, 221, 223, 224, 225, 226, 231, 234, 235, 237, 239, 242, 247, 248, 249, 259, 262, 611, 614, 622, 649, 685, 686, 695, 696, 705, 712, 720, 721, 785, 786, 812, 813, 829, 830, 862, 879, 880, 882, 888, 889, 892, 893, 894, 895, 899, 906, 910, 929, 938, 939, 948, 949, 950, 951, 958
- `test/db-before-autoincrement.js` (16): 1, 162, 164, 165, 169, 170, 171, 173, 226, 228, 230, 232, 238, 239, 242, 245
- `test/db.test.js` (73): 5, 38, 41, 47, 51, 52, 53, 54, 55, 56, 57, 59, 60, 62, 63, 64, 65, 66, 76, 77, 78, 80, 81, 92, 100, 105, 106, 111, 115, 124, 125, 126, 129, 133, 142, 143, 144, 147, 150, 169, 172, 177, 178, 180, 192, 193, 194, 196, 197, 199, 200, 213, 217, 220, 229, 230, 234, 244, 245, 249, 259, 262, 266, 269, 276, 277, 278, 279, 280, 281, 282, 283, 284

**What changes.**

- Remove the files and parts above, the two-schema test, the setting's SQLite branch, and `SQLITE_JOURNAL`. `DATA_DIR` stays only if fake mail still uses it.
- A test that goes is named in the pull request with the reason: what it checked no longer exists, or which test on PostgreSQL checks it.
- The database condition in `docs/hosting.md` names `server/db.js` today, and a `main` without that file means no deploy. So this slice takes that condition out, with its tests in `test/deploy-conditions.test.js`: on PostgreSQL a deploy that changes the schema waits for nothing (rule 2).
- What is kept of the blob store code follows from question 8.

**What its tests must show.** The whole suite passes on PGlite and on PostgreSQL. A search for `node:sqlite`, `DatabaseSync`, `PRAGMA` and `openDb` finds nothing.

**Waits on.** The owner's word that the switch has held (question 10). Question 11. Issue #149 is done (merged on 2026-12-30).

**Makes untrue.** `CLAUDE.md`: in "Layout", the words on `server/db.js`, `server/backup.js`, `scripts/restore-backup.js` and the `backup-*` files; the `ADDED_COLUMNS` rule; "SQLite gives the id of a deleted row to the next one made" (the rule it explains stays). `README.md`: "Node's built-in SQLite". `docs/hosting.md`: every line left on the SQLite file, its backup and its restore. `.env.example`: `SQLITE_JOURNAL`, `DATA_DIR`.

## SQLite's own dialect

Counts are lines in `server/` unless another folder is named. The forms keep each column's present kind, because the first PostgreSQL entry is the current schema. Question 2 asks whether any of them changes.

### Statements

| What the code has | Where | Form |
| --- | --- | --- |
| `INSERT OR IGNORE`: 3 | `app.js` 886 (`grocery_checks`, slice 7), 1041 (`grocery_ordered`, slice 8), 1612 (`grocery_ordered`, slice 6) | `INSERT ... ON CONFLICT DO NOTHING`. SQLite takes it too. |
| `datetime('now')` in a statement: 3 | `app.js` 332, 362 (slice 4), 1214 (slice 3) | A parameter: the app's clock written as `YYYY-MM-DD HH:MM:SS` in UTC. |
| `datetime('now')` as a default: 3 (and 3 in `test/db-before-autoincrement.js`) | `db.js` 6, 15, 59: `created_at` of `households`, `users`, `recipes` | `DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')` |
| `date(?, '-3 days')` and `date(?, '+3 days')`: 2 lines | `NEAR_WEEK`, `app.js` 109, used on 18 lines in slices 6 to 9; and `staplesOn`, 833 (slice 8) | Work the date out with `addDays` and pass it in. No date function in the SQL. |
| `COLLATE NOCASE`: 2 | `app.js` 499 (slice 10), 835 (slice 8) | `ORDER BY lower(title)`, with the text columns made `COLLATE "C"`. Both then fold the letters A to Z only and compare the rest by code. |
| `lower(title)` in a group: 1 | `TITLES_SQL`, `app.js` 140 (slice 9) | The same, for the same reason. |
| A column outside the group: 2 | `TITLES_SQL`, `app.js` 137 to 140 (slice 9); `staplesOn`, 828 to 835 (slice 8) | See below. PostgreSQL refuses both as written. |
| `'extra:' \|\| id`, text joined to a number: 1 | `releaseItems`, `app.js` 568 (slice 9) | `'extra:' \|\| CAST(id AS text)`. SQLite takes it too. |
| A parameter as a selected value: 1 | `startSession`, `app.js` 226 (slice 4); also `test/api.test.js` 2699, 2808 | Give each parameter its type with `CAST`. |
| `coalesce(?, column)`: 1 | `PUT /household`, `app.js` 414 (slice 4) | The same statement; the parameter takes the column's type. |
| `RETURNING`: 15 in `app.js` | Slices 3 to 5 and 7 to 10 | The same. |
| `INSERT INTO households DEFAULT VALUES`: 1 | `app.js` 296 (slice 4); also in tests | The same. |
| A column or table name put into the text: 4 | `app.js` 958, 960 (`setStapleWeek`), 1191 (`POST /invitations/show`), 1640 (`saveFact`) | The same. The names come from the code, never from a request. |
| `?` for a parameter: every statement with one | Everywhere | The standard's interface decides the marker. A value used twice may be passed once. |

`TITLES_SQL` takes the title from the newest row of each group, which SQLite does because the query has one `max()`. A form that says so, and that gave the same rows as the present one on SQLite with made-up titles on 2026-12-30:

```sql
SELECT title, role FROM (
  SELECT id, title, role, row_number() OVER (PARTITION BY lower(title), role ORDER BY id DESC) AS n
  FROM (SELECT id, title, role FROM plan_entries
        WHERE household_id = ? AND recipe_id IS NULL ORDER BY id DESC LIMIT 1000) AS newest
) AS ranked WHERE n = 1 ORDER BY id DESC LIMIT 200
```

`staplesOn` groups by `s.id` and also reads `r.every` and `r.week_start`. Group by `s.id, r.staple_id, r.week_start`, the keys of both tables.

### Order that SQLite gives without being asked

A statement with no `ORDER BY` comes back in the order of the index SQLite read. PostgreSQL promises none, and none for rows that an `ORDER BY` leaves tied. Two places to keep:

- `placedKeys` (`app.js` 1464, slice 6): the marks come by `week_start`, then `key`, and `unlistedMarks` spells a row as the first mark read.
- `GET /recipes` (`app.js` 499, slice 10): recipes with the same favorite mark and equal titles (ignoring the case of A to Z) come by `id`, lowest first, as tried on 2026-12-30 with made-up rows.

`savedUsing` (`app.js` 1287, slice 5) has no `ORDER BY` for the ingredients of one recipe and needs none: `recipesUsing` only counts them.

`NULL` sorts first in SQLite and last in PostgreSQL. No statement in `server/` orders by a column that can be null.

### Schema

| What the schema has | Where | PostgreSQL form |
| --- | --- | --- |
| `INTEGER PRIMARY KEY`: 9 tables | `households`, `users`, `invitations`, `recipes`, `recipe_ingredients`, `plan_entries`, `grocery_extras`, `ai_calls`, `staples` | `GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`. "By default", because the copy and some tests give the id. |
| `AUTOINCREMENT`: 1 table | `ai_calls`, `db.js` 106 and the rebuild at 273 | The same identity. PostgreSQL never gives an id twice, so all 9 tables get what only `ai_calls` has today. |
| Times in milliseconds in an `INTEGER`: 5 columns | `sessions.expires_at`, `email_tokens.expires_at`, `invitations.created_at` and `expires_at`, `users.joined_at` | `bigint`. PostgreSQL's `integer` is too small for them. |
| `REAL`: 3 columns | `recipe_ingredients.quantity`, `item_facts.price`, `households.order_minimum` | `double precision`. PostgreSQL's `real` is half the size and would change stored numbers. |
| 0 or 1 in an `INTEGER`: 7 columns | `invitations.closed`, `recipes.favorite`, `grocery_extras.checked`, `plan_entries.have`, `staple_weeks.checked`, `skipped`, `ordered` | `integer`, as today. The code compares with `=== 1` and writes `? 1 : 0`. |
| Partial indexes: 2 | `staple_rhythms`, `db.js` 159; `extras_entry`, `db.js` 227 | The same statement. |
| Text columns | All tables | `text COLLATE "C"`, so order and `lower()` match SQLite's. |
| Column checks, references, `ON DELETE CASCADE`, `ON DELETE SET NULL` | All tables | The same. `PRAGMA foreign_keys = ON` has no counterpart: PostgreSQL always enforces them. |

`ai_calls.user_id` refers to `users` without a declared reference, on purpose: a call stays counted after its maker has gone. Keep it so.

### Values

- **Numbers.** `count(*)` is a `bigint` in PostgreSQL, and a driver may hand a `bigint` back as text. `extras + buying` (`app.js` 763) would then join two texts. The row's zod schema turns it into a number. This covers every `count(*)`, the ids if they are `bigint`, and the 5 columns of times.
- **`NEAR_WEEK` as a selected value** (`changesWeek`, `app.js` 587): 1 or 0 in SQLite, true or false in PostgreSQL. The code tests it with `!`, which holds for both; the zod schema must take both.
- **An id from an address or a key.** `Number(...)` of an id is on 11 lines of `app.js`: 447, 620, 648, 659, 671, 912, 919, 931, 1183, 1231, 1597. SQLite finds no row for a value that is not a whole number or is too large. PostgreSQL refuses the statement. The same holds for the ids in a body: `recipe_id` (`EntryBody`, `SideBody`, `PUT /plan/:id/recipe`, `POST /plan/accept`) and `extra_id`. The answer must stay what it is today.
- **Text with a NUL character.** SQLite stores it and PostgreSQL's `text` cannot. See question 6.
- **Loose types.** SQLite keeps a text in a number column if it is given one. zod checks every request body, so none is expected. The copy script checks rather than expects.

### Errors, transactions and the file itself

| What the code has | Where | PostgreSQL form |
| --- | --- | --- |
| `errcode` 2067 and the message's `users.email` | `app.js` 51, 303 (slice 4) | SQLSTATE `23505` and the constraint's name, behind the interface's one error. |
| `changes`: 3 | `app.js` 228 (slice 4), 923 (slice 7), 959 (slice 8) | The number of rows changed, from the interface. |
| `BEGIN IMMEDIATE`, `COMMIT`, `ROLLBACK` | `transaction`, `db.js` 293 to 299 | The standard's transaction, with the advisory lock first. |
| `PRAGMA`: 28 lines in `server` and `test` | `foreign_keys`, `busy_timeout`, `journal_mode`, `table_info`, `table_xinfo`, `index_info`, `foreign_key_list`, `foreign_key_check`, `integrity_check`, `quick_check`, `writable_schema`, `ignore_check_constraints` | None is needed by the app. The cascade check in `test/api.test.js` 1268 reads PostgreSQL's catalog (slice 11). The rest go in slice 16. |
| `sqlite_master`, `sqlite_schema` and SQLite's own table and index names: 23 lines | `db.js`, `backup-check.js`, tests | The catalog in slice 11 for `test/api.test.js` 1266. The rest go in slice 16. |
| The backup API and `VACUUM INTO` | `backup.js` 39 to 61 | None. The dump is question 8. |
| `EXPLAIN QUERY PLAN`: 1 | `test/api.test.js` 446 (slice 11) | `EXPLAIN` |
| `CREATE TRIGGER ... RAISE(...)`: 3 | `test/api.test.js` 3270, 3291 (slice 5), `test/backup.test.js` 929 (slice 16) | A stand-in that refuses the write (slice 5). |
| `rowid`: 1 | `test/db.test.js` 41 (slice 16) | None. |

In PostgreSQL an error inside a transaction ends the whole transaction. No transaction in `app.js` catches an error and goes on, and none may start to.

`now()` in PostgreSQL is the time the transaction began. The app's clock is passed in, so tests that set it keep working.

**Not in the server's statements:** `json_extract`, `lastInsertRowid`, `ON CONFLICT`, `GLOB`, `LIKE`, `WITHOUT ROWID`, row-value comparisons. `LIKE` is on 6 lines, all in tests: `api.test.js` 1258, 1266, 1634, `backup.test.js` 867, `db.test.js` 38, 100. SQLite's `LIKE` takes either case and PostgreSQL's does not; the two that read the app's rows (1258, slice 3, and 1634, slice 8) are written in the case that is stored.

## One writer at a time

SQLite runs one statement at a time on the server's one thread, and a route's database work is one stretch with no wait in it. So what a route reads is still true when it writes. After the move there is a wait at every statement, and on PostgreSQL other requests run in it. What follows is correct today. Each item is a fact its slice must keep true, and the slice's pull request names it.

### Facts that hold for the whole app

1. **The session read and the route's work are one stretch.** For a route past sign-in with no wait of its own, the person still has that session, and is still in `req.household`, when the route writes. Keep it with `asPerson` (slice 1): the transaction reads the session and the account again first and uses the account it finds, and so its household. The outcome is then one that is possible today, as if the request had come a moment later. The rule in `CLAUDE.md` asks for this: a row read before an `await` is checked again in the write that follows it.
2. **Until slice 10, moved and unmoved code share one SQLite connection.** An unmoved route must never run in the middle of a moved one's transaction. The SQLite implementation keeps this by answering within the same turn of the event loop. This was tried on 2026-12-30 on Node 22 with a scratch server: 2,000 requests, 1,000 of them running 300 awaited statements each. No request's handler began while another's run of statements was open. Slice 1 turns it into a test.
3. **A statement outside a transaction does not take the advisory lock on PostgreSQL,** so it does not wait for a transaction. Every write that changes what a transaction reads therefore goes in a transaction itself. The single writes are listed below.
4. **The file backup needs each transaction to be over within one turn of the event loop** (`startBackup` in `server/backup.js`). Fact 2 keeps this true on SQLite.
5. **The throttles are in memory** (`server/throttle.js`) and are not part of a transaction. `POST /household/invitations` counts an email inside its transaction, last before the insert. Keep it there, and never run a transaction's work twice.

### Already one transaction

These 23 calls of `transaction` become the interface's transaction. The reads named here stay inside it.

| Route or function (line in `app.js`) | What is read | What is written on the strength of it | Slice |
| --- | --- | --- | --- |
| `POST /auth/signup` (295) | The new account's password hash | `households`, `users`, `sessions` | 4 |
| `POST /auth/reset` (359) | The account the link names (read just before) | `users`, `sessions` | 4 |
| `DELETE /account` (422) | The session still stands; who is left in the household | `users`, `invitations`, `ai_calls`, `households` | 3 |
| `POST /recipes` (507) | How many recipes the household has | `recipes`, `recipe_ingredients` | 10 |
| `PUT /recipes/:id` (517) | (the recipe is read before it) | `recipes`, `recipe_ingredients`, `plan_entries` | 10 |
| `POST /plan` (611) | How many meals the day has, once for each meal | `plan_entries`, one or two | 9 |
| `PUT /plan/:id` (621) | The meal's date; the new day's count; the week start; the meal's items and marks | `plan_entries`, `grocery_extras` | 9 |
| `DELETE /plan/:id` (672) | The meal's items and their marks | `grocery_extras`, `plan_entries` | 9 |
| `POST /weeks/:start/copy` (686) | The meals to replace, their items and marks; each day's count | `grocery_extras`, `plan_entries` | 9 |
| `POST /plan/accept` (749) | The recipes and ingredients as they are now; the week's added items; the recipes; each day's count | `recipes`, `recipe_ingredients`, `plan_entries`, `grocery_extras` | 9 |
| `PUT .../grocery/check` (881) | How many ticks the week has | `grocery_checks` | 7 |
| `DELETE /grocery/extras/:id` (920) | Whether the item was there | `grocery_extras`, `grocery_ordered` | 7 |
| `POST .../staples` (971) | The item, its tick and mark; how many staples there are | `staples`, `grocery_ordered`, `grocery_extras`, `staple_weeks` | 8 |
| `PUT .../staples/:id` (1008) | The staple is the household's; whether the week lists it; its rhythm | `staples`, `staple_weeks` | 8 |
| `DELETE .../staples/:id` (1028) | The staple; its week; the week's added items | `grocery_extras`, `grocery_ordered`, `staples` | 8 |
| `POST /household/invitations` (1146) | The members; the open invitations; the sender's invitations of the day | `invitations` | 3 |
| `POST /invitations/accept` (1204) | The invitation is open; the members; who is left behind | `invitations`, `users`, `ai_calls`, `households` | 3 |
| `POST /household/leave` (1220) | The members; the household's settings; who is left | `households`, `invitations`, `users`, `ai_calls` | 3 |
| `DELETE /household/members/:id` (1228) | Who has been there longest; the member is in the household | `households`, `invitations`, `users`, `ai_calls` | 3 |
| `countAiCall` (1246) | The day's calls of the household and of the person | `ai_calls` | 5 |
| `PUT .../orders/placed` (1592) | The week's list as it is; the staples; the week start; the marks after the change | `grocery_ordered`, `staple_weeks` | 6 |
| `PUT /items/fact` (1660) | Whether the item is known; how many are | `item_facts` | 6 |
| `POST .../orders/estimate` (1683) | The person still has the session and the household; as above for each item | `item_facts` | 6 |

### One stretch today, with no transaction around all of it

Each becomes one transaction that holds the read and the write, unless the row says otherwise.

| Route or function (line in `app.js`) | What is read | What is written or answered on the strength of it | Slice |
| --- | --- | --- | --- |
| `emailToken` (232), called by `sendVerification` and `POST /auth/forgot` | The account | The old link of that kind goes, the new one is stored: one working link of a kind | 4 |
| `POST /auth/verify` (329) | The link, deleted as it is read | The address is confirmed | 4 |
| `POST /auth/reset` (354) | The link, deleted as it is read | The password and the sessions, in the transaction at 359 | 4 |
| `POST /auth/resend-verification` (398) | The address is not confirmed | A new link | 4 |
| `POST /auth/signup` (308), after its transaction | The account just made | The link in its first email | 4 |
| `POST /auth/signin` (326), after its session is made | The account, read again | The answer, which takes the row as given | 4 |
| `POST /invitations/accept` (1216), after its transaction | The account, read again | The answer, which takes the row as given | 3 |
| `POST /household/leave` (1224), after its transaction | The account, read again | The answer, which takes the row as given | 3 |
| `PUT /household` (408) | (none) | The settings, then the answer read back | 4 |
| `PUT /recipes/:id` (514) | The recipe is the household's | Updated by its id alone | 10 |
| `DELETE /recipes/:id` (526) | The recipe is the household's | Deleted by its id alone | 10 |
| `POST /recipes` (508), `PUT /recipes/:id` (522) | (none) | The recipe is read back for the answer | 10 |
| `POST /plan` (609), `PUT /plan/:id` (619), through `resolveEntry` | The recipe is the household's, and its title | `plan_entries.recipe_id` and `title` | 9 |
| `PUT /plan/:id/recipe` (656) | The recipe is the household's, and its title | `plan_entries.recipe_id` and `title` | 9 |
| `POST /weeks/:start/copy` (684) | The meals of the week copied from | The new meals, in the transaction at 686 | 9 |
| `POST .../grocery/extras` (898) | How many added items the week has | A new added item | 7 |
| `stapleWeek` (946), in the three staple routes | The day the household's weeks start on | `staple_weeks`, against that week | 8 |
| `POST .../staples` (996) | (none) | The staple is read back, and must be found | 8 |
| `POST /weeks/:start/suggest/dinners` (1376) | Which dinners are open | A call is counted only if one is | 5 |
| `POST .../orders/estimate` (1672) | Which items have no price or kind | A call is counted only if there is one | 6 |

For the three that read the account again (`signin`, `accept` and `leave`), slices 3 and 4 keep that read in the transaction with the write, or handle a missing row.

For the last two the count itself is one transaction (`countAiCall`). The read before it decides only whether to ask. A dinner planned a moment later is the same case as one planned while the answer is awaited, which happens today.

### Single writes that a transaction elsewhere depends on

Each is one statement and right by itself. On PostgreSQL each goes in a transaction, for fact 3 and, past sign-in, fact 1.

- Slice 3: `forgetOldInvitations` (1067), run at the start, each hour, and by two routes; `DELETE /household/invitations/:id` (1183); closing an invitation whose email failed (1176).
- Slice 4: `startSession` at sign-in (226), which also checks the password hash in the same statement; `POST /auth/signout` (394).
- Slice 5: `recordUsage` (1263), by an id that is never given twice.
- Slice 7: taking a tick off (889); `PUT /grocery/extras/:id` (910).
- Slice 9: `PUT /plan/:id/have` (647).

### Answers put together from several reads

These routes write nothing, and today all their reads see one state: `GET /weeks/:start/orders` (up to 12 statements), `GET /weeks/:start/grocery`, `GET /recipes/:id`, `POST /invitations/show`, `GET /me`, and `GET /household` after its clean-up. On PostgreSQL each statement outside a transaction sees the state at its own start. `GET /household` takes the first member as given (`members[0].id`), `POST /invitations/show` takes the sender as given, and `GET /weeks/:start/orders` (1565, slice 6) takes the household's row as given, so all three must keep reading one state. For the others, see question 7.

`POST /weeks/:start/suggest` also reads several times before it asks, but it does write: its call is counted first. `savedUsing` then lists the saved recipes and reads each one again through `ownRecipe`, which answers 404 if the recipe has gone. Today nothing runs between the count and these reads. Slices 5 and 10 keep a recipe that goes in between from failing a call that has been counted.

## Which comes first: this move or issue #152

Issue #152 moves the server to TypeScript, a folder for each feature. Both touch every line of `server/app.js`. **For every feature this move comes first,** in place, in `server/app.js`. #152 then moves code that is already async, already in both databases' SQL and already parsed with zod, and changes none of it. This move is P0 and #152 is P2, and a statement moved to TypeScript first would be opened again for its SQL.

| Feature | First | Then |
| --- | --- | --- |
| Sharing, account deletion | Slice 3 | #152 |
| Sign-in and sessions | Slice 4 | #144 and #145, then #152 |
| Suggestions, count of calls | Slice 5 | #152 |
| Orders and prices | Slice 6 | #152 |
| Grocery list | Slice 7 | #152 |
| Staples | Slice 8 | #152 |
| The week's plan | Slice 9 | #152 |
| Recipes | Slice 10 | #152 |
| Schema and migrations | Slice 2 | #152, step 3 (question 3) |
| `server/index.js`, start-up | Slice 12 | #152 |
| Backup | Slices 13 and 16 | #152, for what is left |
| `auth.js`, `batches.js`, `dates.js`, `ingredients.js`, `mail.js`, `suggest.js`, `throttle.js` | Either: they hold no SQL | Slice 10 touches `recipesThatFit` only |
| Workspaces and tooling (#152's first slice) | Question 1 | |

#152 may take a feature as soon as slice 10 has merged. It does not wait for the switch. It must not move a feature whose slice is open.

### Other open issues that touch the same code

- **#140 (Node 26) before slice 1.** It changes no route. It comes first so that no slice is checked on two Node versions.
- **#46 (pull request #61) before slice 2.** It is under way, it changes `server/db.js`, and it removes some stored marks as it goes live. If it merges later, slice 2's test and entry 1 take it in, and slice 6 waits for it.
- **#144 (Argon2id) and #145 (the website's cookie) after slice 4.** Both rewrite the sign-in routes and neither needs a new column. #144 adds a write at sign-in: it goes in the same transaction as the new session. #145 rewrites the session middleware.
- **#146 (ending a session) after the switch, slice 15.** It needs new columns in `sessions` and a write when a session is used. Before the switch that column would go in two schemas and in the copy.
- **#52 (staples), #120 (connecting another product) and #137 (the jar) after the switch, for any part that adds a column or a table.** The reason is the same. A new table with household data keeps the rules in `CLAUDE.md`.
- **#147, #148 and #150** change `createApp` outside the database code. They fit at any time.
- **#149 (no hold list) is done,** merged on 2026-12-30, so it is ahead of slice 12, which changes `server/index.js`, and slice 16, which removes `server/db.js`. The PostgreSQL migrations list is not added to the database condition: rule 2 says such a deploy waits for nothing.
- **#122 (the restore's schema check)** is about SQLite files alone. It is worth doing only if it is done well before the switch.
- **#154 (standard 0.2.0)** touches no route. Whether it brings the database layer is not said on this board.
- **Any other open issue whose work changes a route in `server/app.js`** (#10 and pull request #58 for one; look at #21, #38, #43, #47, #48, #50, #55, #63, #67, #68 and #69 when they are picked up) merges before that route's slice starts, or begins after it has merged. The two are not open at the same time.

## Not settled

These are open in the issue and in the decisions. No option is chosen here.

1. In what language, at what paths and in which version of the standard does the database layer arrive? Can the server load it while it is JavaScript, or does #152's first slice (workspaces and tooling) have to come before slice 1? Does it bring anything for SQLite, or is the SQLite implementation this app's own?
2. Which PostgreSQL types do these columns take in entry 1: the dates kept as `YYYY-MM-DD` text, the times kept as text, the 0 or 1 columns, and the row ids (`integer` or `bigint`)? How does the two-schema test count a type that differs?
3. Step 3 of #152 builds a numbered migrations list for the SQLite schema. Is it still wanted, now that PostgreSQL gets its own list and SQLite is to be removed?
4. May a change to the schema merge between slice 2 and the switch? Rule 1 says the SQLite entries stay untouched. If one may, where does it go?
5. What is each of the two logins for, and which one runs the migrations? What is the setting called, how does the app prove who it is to the database server, and how does the owner put that on the host (`scripts/set-key.ps1` handles two providers' keys only)?
6. What does the app answer when typed text holds a NUL character, which PostgreSQL's `text` cannot store? What does the copy do with a stored one?
7. Does a route that only reads, with several statements, read them in one transaction? Every transaction takes the app's advisory lock.
8. What makes the nightly dump, where is it kept and for how long, and how does the app learn its age? Is "the health route" today's `/api/backup` or a new address?
9. Where does the copy run: on the host beside the live file, or elsewhere on a copy of it? How is the site kept from writing meanwhile, and how long may it be closed?
10. What does "held" mean, in days or in checks? If the site is pointed back at SQLite, what becomes of what people did on PostgreSQL? What becomes of the old file on the host, and of any copies of it in storage, once the switch has held?
11. What does `npm start` use on a developer's machine once SQLite is gone? The decision speaks of tests only.
12. An expired emailed link is deleted today and then refused. Slice 4 redeems a link inside a transaction, where a thrown refusal undoes the deletion. Does the slice refuse after the transaction has committed, so that the link is still deleted, or does an expired link stay stored?

Slice 1 waits for 1. Slice 2 waits for 1, 2 and 4. Slice 4 waits for 12. Slice 12 waits for 5, slice 13 for 8, slice 14 for 2, 6, 9 and 10, slice 15 for 5, 8, 9 and 10, and slice 16 for 10 and 11. Question 6 is also due by slice 11, and question 7 by slice 3. Question 3 is for #152 and holds up no slice here.

## Issues to file

In this order, one for each slice:

1. Add an async database interface over SQLite (slice 1)
2. Add the PostgreSQL schema as its own migrations list (slice 2)
3. Move sharing a household and deleting an account to the async database interface (slice 3)
4. Move sign-in and sessions to the async database interface (slice 4)
5. Move suggestions and the count of Claude calls to the async database interface (slice 5)
6. Move orders and prices to the async database interface (slice 6)
7. Move the grocery list to the async database interface (slice 7)
8. Move staples to the async database interface (slice 8)
9. Move the week's plan to the async database interface (slice 9)
10. Move recipes to the async database interface (slice 10)
11. Run the whole test suite on PostgreSQL (slice 11)
12. Choose the database by a setting, SQLite while it is absent (slice 12)
13. Report the age of the last nightly database dump (slice 13)
14. Add a script that copies a SQLite database to PostgreSQL and proves the copy (slice 14)
15. Switch the live site to PostgreSQL (slice 15)
16. Remove SQLite and the file backup (slice 16)
