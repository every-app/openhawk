# Self-hosting OpenHawk with PlanetScale

Above about 5 million events a month, use PlanetScale Postgres instead of D1. This guide replaces the install step of [Self-hosting OpenHawk](self-hosting.md).

## Install OpenHawk

You need Node 24.22 or newer, pnpm, [PlanetScale's CLI](https://planetscale.com/docs/cli) and an [EveryApp Gateway](https://everyapp.com/docs/gateway), which `everyapp setup` creates. Your Cloudflare token also needs Hyperdrive Write. [This link fills in all its permissions](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%225bc3f8b21c554832afc660159ab75fa4%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22c1fde68c7bcc44588cbb6ddbc16d6480%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%227cf72faf220841aabcfdfab81c43c4f6%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%2209b2857d1c31407795e75e3fed8617a1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22e34111af393449539859485aa5ddd5bd%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22f7f0eda5697f475c90846e879bab8666%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d229766a2f7f4d299f20eaa8c9b1fde9%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22f45430d92e2b4a6cb9f94f2594c141b8%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22bf7481a1826f439697cb59a20b22293e%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22e086da7e2179491d91ee5f35b3ca210a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%221e13c5124ca64b72b1969a67e8829049%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22bfe0d8686a584fa680f4c53b5eb0de6d%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22721b2f51fba74871bd361de65aeb7e03%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%224755a26eedb94da69e1066d98aa820be%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%2228f4b596e7d643029c524985477ae49a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22c8fed203ed3043cba015a93ad1616f1f%22%2C%22type%22%3A%22read%22%7D%5D&name=OpenHawk).

1. Clone OpenHawk:

   ```bash
   git clone https://github.com/every-app/openhawk
   cd openhawk
   pnpm install
   ```

2. Pick a plan. These are [PlanetScale's prices](https://planetscale.com/pricing) for 3 nodes. A single node costs about a third.

   | Events a month   | Plan  | PlanetScale a month |
   | ---------------- | ----- | ------------------- |
   | Up to 25 million | PS-20 | $50                 |
   | Up to 50 million | PS-40 | $83                 |

3. Create the database. Replace `PS-20` with your plan. For a single node, use `--replicas 0`:

   ```bash
   pscale auth login
   pscale database create openhawk --engine postgresql --region us-east --cluster-size PS-20-AWS-ARM --replicas 2 --wait
   pscale branch resize openhawk main --parameters pgconf.max_connections=100 --wait
   ```

   To pay through your Cloudflare bill, [create it in Cloudflare's dashboard](https://planetscale.com/docs/connect/cloudflare) instead of with the second command. Name it `openhawk`, and choose Postgres and your plan.

   For another region, change `--region`, for example to `eu-west`. In step 4, `POSTGRES_REGION=aws:eu-west-1` in `.everyapp/secrets.env` runs OpenHawk near that database. [PlanetScale lists both names](https://planetscale.com/docs/plans/regions), without the `aws:`. Neither setting moves an existing database, and events stay in Cloudflare R2.

4. Save the connection URL in `.everyapp/secrets.env`. Keep a copy of this file, because every update needs it:

   ```bash
   mkdir -p .everyapp
   pscale role create openhawk main openhawk --inherited-roles postgres --format json |
     node -p '`POSTGRES_DATABASE_URL=${JSON.parse(fs.readFileSync(0)).database_url}`' >> .everyapp/secrets.env
   chmod 600 .everyapp/secrets.env
   ```

5. Deploy OpenHawk. Say yes when it asks to trust the project and to allow a key:

   ```bash
   pnpm everyapp deploy
   ```

   If the deploy stops with an error, run it again, then run `pnpm everyapp access on` so that your events can get in.

Next, [send your first event](self-hosting.md#3-send-your-first-event).

## Update

In your clone, run:

```bash
git pull
pnpm install
pnpm everyapp deploy
```

[Backups, going back to an older version and deleting OpenHawk](maintenance.md)
