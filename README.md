# PlannedPlates

Plan a week of meals on your phone, keep your recipes, and shop from one grocery list.

- **Plan**: a week of breakfasts, lunches, dinners and snacks. Copy last week with one tap. The week starts on the day you choose.
- **Recipes**: type ingredients one per line (`1 1/2 cups flour`) and they are read into amounts.
- **Groceries**: the week's recipes added up into one tick-off list, grouped by store section.
- **Suggestions**: Claude suggests meals from the food you have, typed or read from photos you check first, kept simple or not as you choose; or dinners for the nights not yet planned from a line of what you like and avoid. You choose which to keep and the day for each.

One codebase serves the website and builds the iPhone app.

## Layout

| Folder | What it is |
| --- | --- |
| `server/` | The API: Node, Express and Node's built-in SQLite. It also serves the built website. |
| `client/` | The app: Expo (React Native) with Expo Router. Exports to the website and builds for iOS. |
| `test/` | Tests that drive the real HTTP API against an in-memory database. |

## Run it locally

Needs Node 22.13 or later.

```bash
npm install
cd client && npm install && cd ..
cp .env.example .env        # fake email and fake suggestions, no keys needed
npm run build:web           # exports the app to client/dist
npm start                   # http://localhost:3000
```

With `FAKE_MAIL=1`, the confirmation and password-reset emails are written to `data/fake-mail/`.

To work on the app with live reload, run the server (`npm run dev`) with `CORS_ORIGIN=http://localhost:8081` in `.env`, then in `client/`:

```bash
EXPO_PUBLIC_API_URL=http://localhost:3000 npx expo start --web
```

## Checks

```bash
npm test                              # API tests
cd client && npx tsc --noEmit && npx expo lint
```

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a changed version as a service, you must make your changes available to its users.
