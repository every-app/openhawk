# Developing OpenHawk

You need Node 24 and pnpm 10.34.5. `pnpm dev` makes a local D1 database, so there is no database to set up. Raw events stay in memory until you stop it.

The tests also need a local Postgres 18 database, because OpenHawk runs on both. Put its URL in `.env.local`. The database's name must contain `test` as a separate word, and its user must be allowed to create databases.

```bash
TEST_DATABASE_URL=postgresql://localhost/openhawk_test
```

```bash
pnpm install
pnpm dev
```

Open [OpenHawk](http://openhawk.localhost:8787).

Run `pnpm db:migrate` before the first tests, and again when a migration is added. Before the first browser tests, run `pnpm exec playwright install chromium`.

To develop on Postgres instead, make a second database, add its URL to `.env.local` and run `pnpm db:migrate`. That command also needs `TEST_DATABASE_URL`:

```bash
DEV_DATABASE=postgres
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgresql://localhost/openhawk
```

| Command         | Purpose                                       |
| --------------- | --------------------------------------------- |
| `pnpm dev`      | Local gateway and app                         |
| `pnpm check`    | Format, type, lint, knip and unit test checks |
| `pnpm test:db`  | Database tests, on Postgres and D1            |
| `pnpm test:e2e` | Browser tests, on Postgres and then on D1     |

## Changing the database

Change the tables, then run `pnpm db:generate`. Never edit a released migration, because installs have already run it.

Only add things, so the previous version keeps working during an update. A new required column needs a default. To remove or rename something, first release a version that doesn't use it. In a later release, add `-- everyapp:contract <that version>` to the migration, and list that version in `drizzle/releases/migrations.json`.

`pnpm check` fails if a migration breaks these rules.
