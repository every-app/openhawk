import { Effect, Option } from "effect";
import { restCatalogLoadTable } from "icebird";
import { restCatalogUpdateTable } from "icebird/src/catalog/rest.js";

import { LakeTableError, tableError } from "../../cloud/lake/iceberg.ts";
import type { LakeResources } from "../../cloud/lake/lake.ts";
import { LAKE_NAMESPACE, LAKE_TABLE } from "../../cloud/lake/lake.ts";
import { CommitConflict } from "../../server/storage/event-files.ts";
import type { ExpiringTable } from "../../server/storage/event-files.ts";
import { IDENTITY_TABLE } from "../../server/storage/identity-build-rows.ts";
import { writableResolver } from "../../server/storage/identity-build.ts";
import type { WritableBucket } from "../../server/storage/identity-build.ts";
import type { LakeUpkeep } from "../../server/storage/lake-upkeep.ts";
import { canPut, connect } from "./event-tables.ts";

const TABLES = {
  events: { namespace: LAKE_NAMESPACE, table: LAKE_TABLE },
  identity: IDENTITY_TABLE,
};

const isConflict = (cause: unknown) =>
  cause instanceof Error &&
  /\b409\b|CommitFailed|conflict/iu.test(cause.message);

export const settingsOf = (
  upkeep: LakeUpkeep["Service"],
  place: keyof typeof TABLES,
) =>
  upkeep.read(place).pipe(
    Effect.timeout("5 seconds"),
    Effect.option,
    Effect.map((config) => Option.getOrUndefined(Option.flatten(config))),
  );

export const r2ExpiringTable = (
  lake: LakeResources,
  bucket: WritableBucket,
  upkeep: LakeUpkeep["Service"],
  place: keyof typeof TABLES,
) =>
  Effect.gen(function* () {
    const catalog = yield* Effect.tryPromise({
      try: connect(lake),
      catch: tableError("couldn't reach the catalog"),
    });
    const table: ExpiringTable = {
      resolver: writableResolver(bucket, lake.catalog.bucket),
      load: Effect.map(
        Effect.tryPromise({
          try: () => restCatalogLoadTable(catalog, TABLES[place]),
          catch: tableError(`couldn't load the ${place} table`),
        }),
        ({ metadata }) => metadata,
      ),
      expiration: Effect.map(
        settingsOf(upkeep, place),
        (config) => config?.expiration,
      ),
      commit: ({ requirements, updates }) =>
        Effect.asVoid(
          Effect.tryPromise({
            try: () =>
              restCatalogUpdateTable(catalog, {
                ...TABLES[place],
                requirements,
                updates,
              }),
            catch: (cause) =>
              isConflict(cause)
                ? new CommitConflict({ cause })
                : tableError(`couldn't commit to the ${place} table`)(cause),
          }),
        ),
    };
    return table;
  });

export const r2IdentityTable = (
  lake: LakeResources,
  upkeep: LakeUpkeep["Service"],
) =>
  canPut(lake.bucket)
    ? r2ExpiringTable(lake, lake.bucket, upkeep, "identity")
    : Effect.fail(
        new LakeTableError({
          message: "the lake bucket binding can't write files",
        }),
      );
