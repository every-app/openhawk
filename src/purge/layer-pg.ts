import { Effect, Layer, Option, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { Sql } from "../db/pg.ts";
import { LastDeletion, objectKeysOf, Purge, StoredKeys } from "./purge.ts";

const IdRow = Schema.Struct({ id: Schema.FiniteFromString });
const ExpiringSet = Schema.Struct({ id: Schema.String, ...StoredKeys.fields });
const CountRow = Schema.Struct({ count: Schema.Finite });

const idsOf = (rows: readonly (typeof IdRow.Type)[]) =>
  rows.map((row) => row.id);

export const PurgePg = Layer.effect(
  Purge,
  Effect.map(Sql, (sql) => {
    const newerVersion = sql`exists (
      select from pg_class where relname = 'openhawk_deletion_level'
        and relnamespace = (select relnamespace from pg_class
          where oid = 'projects'::regclass))`;
    const detachUnused = SqlSchema.findAll({
      Request: Schema.Struct({ before: Schema.String, limit: Schema.Finite }),
      Result: ExpiringSet,
      execute: ({ before, limit }) => sql`
        with doomed as (
          select id from error_tracking_symbol_sets
          where coalesce(last_used, created_at) < ${before}::timestamptz
          limit ${limit}
          for update skip locked
        )
        update error_tracking_symbol_sets s
        set id = gen_random_uuid(), ref = 'expired:' || gen_random_uuid()
        from doomed where s.id = doomed.id
        returning s.id::text as id, s.storage_key as "storageKey",
          s.pending_key as "pendingKey"
      `,
    });
    return Purge.of({
      outdated: Effect.map(
        sql<{ outdated: boolean }>`
          select ${newerVersion} as outdated
        `,
        (rows) => rows[0]?.outdated ?? true,
      ),
      lastDeletion: Effect.map(
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: LastDeletion,
          execute: () => sql`select max(deleted) as at from (
              select max(cutoff_received_at) as deleted from basin_erasure
              union all select max(profiles_through) from basin_erasure
              union all select max(deleted_at) from basin_retention) as deletions`,
        })(),
        ([row]) => Option.fromNullishOr(row?.at),
      ),
      projects: Effect.map(
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: IdRow,
          execute: () => sql`
            select id::text as id
            from projects order by id
          `,
        })(),
        idsOf,
      ),
      deleting: (landingMs) =>
        Effect.map(
          SqlSchema.findAll({
            Request: Schema.Void,
            Result: IdRow,
            execute: () => sql`
              select id::text as id from projects
              where deleting_at is not null
                and deleting_at <= now() - make_interval(secs => ${landingMs / 1000})
              order by deleting_at, id
            `,
          })(),
          idsOf,
        ),
      symbolSets: (projectId, limit) =>
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: StoredKeys,
          execute: () => sql`
            select storage_key as "storageKey", pending_key as "pendingKey"
            from error_tracking_symbol_sets
            where project_id = ${projectId} limit ${limit}
          `,
        })(),
      forgetSymbolSets: (projectId, storageKeys) =>
        Effect.asVoid(sql`
          delete from error_tracking_symbol_sets
          where project_id = ${projectId} and storage_key in ${sql.in(storageKeys)}
        `),
      deleteRows: (table, projectId, limit) =>
        Effect.map(
          sql<typeof CountRow.Type>`
            with doomed as (
              select tableoid, ctid from ${sql(table)}
              where project_id = ${projectId} limit ${limit}
            ),
            -- A ctid names a row only within one partition (basin_receipts).
            deleted as (
              delete from ${sql(table)} using doomed
              where ${sql(table)}.tableoid = doomed.tableoid
                and ${sql(table)}.ctid = doomed.ctid
              returning 1
            )
            select count(*)::int as count from deleted
          `,
          (rows) => rows[0]?.count ?? 0,
        ),
      retireIdentity: (projectId) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const dropped = yield* sql<typeof CountRow.Type>`
              with state as (
                delete from basin_identity_state where project_id = ${projectId} returning 1
              ), candidates as (
                delete from basin_identity_candidates where project_id = ${projectId} returning 1
              ), pins as (
                delete from basin_identity_pins where project_id = ${projectId} returning 1
              ), retired as (
                update basin_identity_builds set state = 'retired',
                  retired_at = now()
                where project_id = ${projectId} and state not in ('retired', 'collected')
                returning 1
              )
              select ((select count(*) from state) + (select count(*) from candidates)
                + (select count(*) from pins) + (select count(*) from retired))::int as count
            `;
            const pending = yield* sql<typeof CountRow.Type>`
              select count(*)::int as count from basin_identity_builds
              where project_id = ${projectId} and state <> 'collected'
            `;
            return {
              rows: dropped[0]?.count ?? 0,
              uncollected: pending[0]?.count ?? 0,
            };
          }),
        ),
      removeProject: (projectId) =>
        Effect.asVoid(sql`
          delete from projects where id = ${projectId} and deleting_at is not null
            and not ${newerVersion}
        `),
      expireSymbolSets: (before, limit, remove) =>
        Effect.gen(function* () {
          const sets = yield* detachUnused({ before, limit });
          if (sets.length === 0) {
            return 0;
          }
          yield* remove(objectKeysOf(sets));
          const deleted = yield* sql`
            delete from error_tracking_symbol_sets
            where id in ${sql.in(sets.map(({ id }) => id))}
            returning id
          `;
          return deleted.length;
        }),
    });
  }),
);
