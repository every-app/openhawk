# Maintaining OpenHawk

## Database size

A D1 database holds up to 10 GB, which lasts about 14 months at 5 million events a month. If you expect to need more, start with [PlanetScale](self-hosting-with-planetscale.md).

[Check the size in Cloudflare](https://dash.cloudflare.com/?to=/:account/workers/d1). OpenHawk also logs a warning at 80% and an error at 95%. To find them, search the Worker's logs for `D1 database`. If the database fills up, new events are still saved, but people, errors, replays and the default dashboard stop updating. To make room, delete a project you don't need.

## Recordings

OpenHawk deletes each recording after 30 days. To keep new ones longer, set `session_recording_retention_period` to `90d`, `6m`, `1y` or `5y` with `PATCH /api/projects/<your project ID>/`.

## If people and errors stop updating

Look for `Basin fold blocked` in the Worker's logs, or run this on the database:

```sql
select failures, blocked_since, updated_at, error
from basin_fold_status where id = 1;
```

`error` is the cause. Your events are safe, and OpenHawk catches up once you fix it.

If only one project stands still, it sends more events than OpenHawk can process in time. It catches up by itself. If it doesn't, look at its `error` in `basin_lanes`.

## What stays after you delete a person

- **Distinct IDs**, which can be email addresses. OpenHawk uses them to hide late copies of deleted events.
- **Events from just before a sign-in**, under the person's anonymous ID. To avoid this, wait a few minutes after their last activity before you delete them.
- **Error fingerprints** that your app sets with `$exception_fingerprint`. Don't put personal data in them.
- **A record of each recording**, with its first page address, if you delete only recordings.
- **Recording files from a failed upload**, in rare cases. `DELETE /api/projects/<your project ID>/session_recordings/<session ID>/` removes them.

New events still show. To remove them, delete the person again with the same `distinct_ids`.

## Backups

Cloudflare [backs up the D1 database](https://developers.cloudflare.com/d1/reference/time-travel/) for you, and you can go back up to 6 days. The backups don't include the events, recordings and source maps in R2.

Going back, on D1 or PlanetScale, undoes everything that changed in the database since then:

- If you deleted a person, project or API key in that time, or rolled a key, do it again.
- If you updated OpenHawk in that time, run the [install command](self-hosting.md#update) again. Without EveryApp, run `pnpm standalone deploy --force`.

Don't change files in OpenHawk's R2 buckets, and don't turn on Cloudflare's compaction for the `identity.identity_state` table. Either can stop deleted data from being erased.

### With PlanetScale

PlanetScale [backs up the database](https://planetscale.com/docs/postgres/backups) for you and keeps each backup for 2 days. To restore one:

1. Restore it to a new branch, with the plan and replicas from your install. `<branch>` is the branch you use now, which is `main` until your first restore. Run the last command when the new branch is ready:

   ```bash
   pscale backup list openhawk <branch>
   pscale backup restore openhawk <new branch> <backup id> --cluster-size PS_20_AWS_ARM --replicas 2
   pscale branch resize openhawk <new branch> --parameters pgconf.max_connections=100 --wait
   ```

2. Run this in `pscale shell openhawk <new branch>`, which needs `psql`, so that OpenHawk writes its list of people to R2 again:

   ```sql
   delete from basin_identity_candidates;
   update basin_identity_builds set state = 'retired', retired_at = now()
     where state <> 'collected';
   update basin_identity_state set build_id = null, published = 0,
     pending_id = null, pending_at = null, pending_files = 0, pending_bytes = 0;
   ```

3. Reset the password of the `openhawk` role. A new role can't change the restored tables:

   ```bash
   pscale role list openhawk <new branch>
   pscale role reset openhawk <new branch> <role id> --force --format json
   ```

4. Set `POSTGRES_DATABASE_URL` in `.everyapp/secrets.env` to the `database_url` from the output, then run `pnpm everyapp deploy`.

If your database password leaks, do steps 3 and 4 on the branch you use now.

## Go back to an older version

With PlanetScale, run this in your clone. `<version>` is the tag or commit you had before:

```bash
git checkout <version>
pnpm install
pnpm everyapp deploy
```

If the deploy stops because it would delete an object's data, read which one it names. If it names `BasinFold`, put your `.everyapp/secrets.env` back. Otherwise the object came with the update, so add `--allow-delete-durable-object-data`.

Before the next update, run `git checkout main`.

## Delete OpenHawk

To turn OpenHawk off and keep your data, run `everyapp delete openhawk`. Events that your apps send while it's off are lost, and recordings still expire. To bring it back, install it again with the same database, then run `everyapp access on`.

To delete your data too, which you can't undo:

1. Delete OpenHawk and its D1 database. This prints the names of the buckets that it keeps:

   ```bash
   everyapp delete openhawk --purge
   ```

2. Delete the data catalog of the `--lake` bucket:

   ```bash
   npx cf basin-catalog delete <the --lake bucket> --cascade
   ```

3. In Cloudflare, empty and delete each of those buckets.

With PlanetScale, use `pnpm everyapp` in your clone, then delete the database in PlanetScale too.
