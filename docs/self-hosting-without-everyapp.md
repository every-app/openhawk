# Self-hosting OpenHawk without EveryApp

You can deploy OpenHawk straight to your Cloudflare account. [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) signs your team in.

We recommend [EveryApp](self-hosting.md), which adds member management. The rest of the app is the same.

## 1. Get what you need

- Node 24.22 or newer, and pnpm.
- A Cloudflare account on the Workers Paid plan, with a domain on Cloudflare DNS and R2 turned on.
- [Zero Trust](https://one.dash.cloudflare.com), opened once to pick a team name. The free plan is enough.
- A Cloudflare API token. [This link fills in its permissions](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%225bc3f8b21c554832afc660159ab75fa4%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22c1fde68c7bcc44588cbb6ddbc16d6480%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%221e13c5124ca64b72b1969a67e8829049%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%2226bc23f853634eb4bff59983b9064fde%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%2209b2857d1c31407795e75e3fed8617a1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22e34111af393449539859485aa5ddd5bd%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22adc8fa2bc6124928a8b3314dc63a1235%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d229766a2f7f4d299f20eaa8c9b1fde9%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22f45430d92e2b4a6cb9f94f2594c141b8%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22bf7481a1826f439697cb59a20b22293e%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22e086da7e2179491d91ee5f35b3ca210a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%224755a26eedb94da69e1066d98aa820be%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%2228f4b596e7d643029c524985477ae49a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22c8fed203ed3043cba015a93ad1616f1f%22%2C%22type%22%3A%22read%22%7D%5D&name=OpenHawk). Choose your domain, then create it.

This setup uses Cloudflare D1, which suits up to about 5 million events a month.

Clone OpenHawk:

```bash
git clone https://github.com/every-app/openhawk
cd openhawk
pnpm install
```

## 2. Add your settings

Save these in `.env.standalone`, in the clone:

```bash
ALCHEMY_STAGE=openhawk
STANDALONE_HOSTNAME=openhawk.example.com
ACCESS_ALLOWED_EMAILS=you@example.com,teammate@example.com
CLOUDFLARE_ACCOUNT_ID=<account id>
CLOUDFLARE_API_TOKEN=<token>
```

- `ALCHEMY_STAGE` is the name of the install. Don't change it later.
- `STANDALONE_HOSTNAME` is an address that nothing else uses.
- `ACCESS_ALLOWED_EMAILS` is who can sign in. The first email is the owner, and the others are admins.
- Optional data residency settings (set before the first deploy; changing them later replaces buckets and the database):
  - `DATA_JURISDICTION`: `default` (unset), `eu`, or `fedramp`. Applies to the R2 buckets (`Lake`, `Replays`, `Symbols`), the lake API token scopes, and the D1 database.
  - `D1_LOCATION_HINT`: `wnam`, `enam`, `weur`, `eeur`, `apac`, or `oc`. Sets D1's `primaryLocationHint`.

## 3. Deploy

1. Let people sign in with a code sent to their email. In [Cloudflare](https://dash.cloudflare.com), open **Zero Trust → Integrations → Identity providers**. If **One-time PIN** isn't listed, select **Add new identity provider**, then **One-time PIN**.
2. Run this in the clone. In CI or a coding agent, add `--yes`:

   ```bash
   pnpm standalone deploy
   ```

   If the first deploy stops with a `State store` error, run it again.

## 4. Send your first event

Open `https://<STANDALONE_HOSTNAME>` and sign in. OpenHawk then makes your first project, and the **Dashboard** shows the code to add to your app.

Events take about 2 minutes to show. Right after an install, allow up to 20 minutes. Once your first event shows, add OpenHawk to your servers too.

To let Claude, Codex or Cursor use your data, [connect an AI client](ai-clients.md).

## Change a setting

Change `.env.standalone`, then run `pnpm standalone deploy`.

- **People:** change `ACCESS_ALLOWED_EMAILS`. People you remove lose access as soon as the deploy finishes, and so do their AI clients.
- **PostHog:** to [migrate incrementally](how-to-incrementally-migrate.md), add `FORWARD_TO=https://us.i.posthog.com`. Remove it to stop forwarding.

## Update

In your clone, run:

```bash
git pull
pnpm install
pnpm standalone deploy
```

## Delete OpenHawk

This deletes the D1 database and all events, recordings and source maps. You can't undo it.

1. Remove the protection on your data, then delete everything:

   ```bash
   pnpm standalone unlock
   pnpm standalone destroy
   ```

   If it stops partway, run only `pnpm standalone destroy` again.

2. Delete the Cloudflare API token and your clone, which has the token in `.env.standalone`.

## Things to know

- **Keep the API token `<ALCHEMY_STAGE>-lake sink`** in your Cloudflare account. Without it, new events stop arriving, and only a new install fixes that.
- **Keep the Worker `<ALCHEMY_STAGE>-state`.** It holds the record of what was created.
- **To undo changes made in the Cloudflare dashboard,** run `pnpm standalone deploy --force`.
- **To go back to an older version,** keep the folders in `drizzle/sqlite` that the newer version added.

[Database size and backups](maintenance.md)
