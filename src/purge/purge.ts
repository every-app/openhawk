import { Context, Schema } from "effect";
import type { DateTime, Effect, Option } from "effect";

import type { QueryFailure } from "../db/failure.ts";
import { Timestamp } from "../server/api/row-schemas.ts";

export const PROJECT_TABLES = [
  "dashboard_tiles",
  "dashboards",
  "insights",
  "error_issues",
  "error_tracking_symbol_sets",
  "error_tracking_releases",
  "basin_receipts",
  "basin_hidden_receipts",
  "basin_erasure",
  "event_deletions",
  "basin_fold_quarantine",
  "basin_lanes",
  "event_counts",
  "group_type_mappings",
  "group_type_reassignments",
  "groups",
  "person_distinct_ids",
  "persons",
  "basin_identity_outbox",
  "basin_identity_state",
  "basin_identity_pins",
  "basin_identity_candidates",
  "basin_identity_builds",
  "query_slots",
  "replay_erasures",
  "session_recording_blocks",
  "session_recordings",
  "project_arrivals",
  "property_types",
] as const;

export const LastDeletion = Schema.Struct({ at: Schema.NullOr(Timestamp) });

export const StoredKeys = Schema.Struct({
  storageKey: Schema.String,
  pendingKey: Schema.NullOr(Schema.String),
});

export const objectKeysOf = (sets: readonly (typeof StoredKeys.Type)[]) =>
  sets.flatMap(({ storageKey, pendingKey }) =>
    pendingKey === null ? [storageKey] : [storageKey, pendingKey],
  );

export const WAITS_FOR_UPDATE =
  "A newer version of OpenHawk updated this database, so deletions wait for the next update";

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class Purge extends Context.Service<
  Purge,
  {
    readonly outdated: Answer<boolean>;
    readonly lastDeletion: Answer<Option.Option<DateTime.Utc>>;
    readonly projects: Answer<readonly number[]>;
    readonly deleting: (landingMs: number) => Answer<readonly number[]>;
    readonly symbolSets: (
      projectId: number,
      limit: number,
    ) => Answer<readonly (typeof StoredKeys.Type)[]>;
    readonly forgetSymbolSets: (
      projectId: number,
      storageKeys: readonly string[],
    ) => Answer<void>;
    readonly deleteRows: (
      table: (typeof PROJECT_TABLES)[number],
      projectId: number,
      limit: number,
    ) => Answer<number>;
    readonly retireIdentity: (projectId: number) => Answer<{
      readonly rows: number;
      readonly uncollected: number;
    }>;
    readonly removeProject: (projectId: number) => Answer<void>;
    readonly expireSymbolSets: <Failure, Requires>(
      unusedSince: string,
      limit: number,
      remove: (
        keys: readonly string[],
      ) => Effect.Effect<void, Failure, Requires>,
    ) => Effect.Effect<number, Failure | QueryFailure, Requires>;
  }
>()("openhawk/Purge") {}
