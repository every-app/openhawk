import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Effect, Layer, Option, Schema } from "effect";

import { D1, fromNow, readRows, valuesOf } from "../db/d1.ts";
import { now } from "../db/tables/sqlite/time.ts";
import { LastDeletion, objectKeysOf, Purge, StoredKeys } from "./purge.ts";

const Id = Schema.Struct({ id: Schema.Finite });
const ExpiringSet = Schema.Struct({ id: Schema.String, ...StoredKeys.fields });

const newerVersion = sql`select 1 from sqlite_master
  where type = 'table' and name = 'openhawk_deletion_level'`;

export const PurgeD1 = Layer.effect(
  Purge,
  Effect.map(D1, ({ batch }) => {
    const run = (statement: SQL) => Effect.asVoid(batch([statement]));
    const ids = (statement: SQL) =>
      Effect.map(readRows(batch, Id, statement), (rows) =>
        rows.map((row) => row.id),
      );
    const deleted = (statement: SQL) =>
      Effect.map(
        batch([sql`${statement} returning 1 as deleted`]),
        ([rows = []]) => rows.length,
      );
    return Purge.of({
      outdated: Effect.map(
        batch([newerVersion]),
        ([rows = []]) => rows.length > 0,
      ),
      lastDeletion: Effect.map(
        readRows(
          batch,
          LastDeletion,
          sql`select max(deleted) as at from (
              select max(cutoff_received_at) as deleted from basin_erasure
              union all select max(profiles_through) from basin_erasure
              union all select max(deleted_at) from basin_retention)`,
        ),
        ([row]) => Option.fromNullishOr(row?.at),
      ),
      projects: ids(sql`select id from projects order by id`),
      deleting: (landingMs) =>
        ids(sql`select id from projects
          where deleting_at <= ${fromNow(-landingMs)}
          order by deleting_at, id`),
      symbolSets: (projectId, limit) =>
        readRows(
          batch,
          StoredKeys,
          sql`select storage_key as "storageKey", pending_key as "pendingKey"
            from error_tracking_symbol_sets
            where project_id = ${projectId} limit ${limit}`,
        ),
      forgetSymbolSets: (projectId, storageKeys) =>
        run(sql`delete from error_tracking_symbol_sets
          where project_id = ${projectId}
            and storage_key in ${valuesOf(storageKeys)}`),
      deleteRows: (table, projectId, limit) =>
        deleted(sql`delete from ${sql.identifier(table)} where rowid in (
          select rowid from ${sql.identifier(table)}
          where project_id = ${projectId} limit ${limit})`),
      retireIdentity: (projectId) =>
        Effect.map(
          batch([
            sql`delete from basin_identity_state
              where project_id = ${projectId} returning 1 as changed`,
            sql`delete from basin_identity_candidates
              where project_id = ${projectId} returning 1 as changed`,
            sql`delete from basin_identity_pins
              where project_id = ${projectId} returning 1 as changed`,
            sql`update basin_identity_builds set state = 'retired',
                retired_at = ${now}
              where project_id = ${projectId} and state not in ('retired', 'collected')
              returning 1 as changed`,
            sql`select 1 as uncollected from basin_identity_builds
              where project_id = ${projectId} and state <> 'collected'`,
          ]),
          (answers) => ({
            rows: answers.slice(0, 4).flat().length,
            uncollected: answers[4]?.length ?? 0,
          }),
        ),
      removeProject: (projectId) =>
        Effect.asVoid(
          batch([
            sql`delete from projects
              where id = ${projectId} and deleting_at is not null
                and not exists (${newerVersion})`,
          ]),
        ),
      expireSymbolSets: (before, limit, remove) =>
        Effect.gen(function* () {
          const sets = yield* readRows(
            batch,
            ExpiringSet,
            sql`update error_tracking_symbol_sets set
                id = hex(randomblob(16)), ref = 'expired:' || hex(randomblob(16))
              where rowid in (select rowid from error_tracking_symbol_sets
                where coalesce(last_used, created_at) < ${before} limit ${limit})
              returning id, storage_key as "storageKey",
                pending_key as "pendingKey"`,
          );
          yield* remove(objectKeysOf(sets));
          return yield* deleted(sql`delete from error_tracking_symbol_sets
            where id in ${valuesOf(sets.map((set) => set.id))}`);
        }),
    });
  }),
);
