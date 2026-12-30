import { Duration, Effect } from "effect";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import type { Expiration } from "../storage/lake-upkeep.ts";
import { eventLake, filesEverListed } from "./event-lake.ts";

type Snapshot = NonNullable<TableMetadata["snapshots"]>[number];

const stateOf = ({
  "last-sequence-number": sequence,
  properties,
}: TableMetadata) => JSON.stringify([sequence, properties]);

const agedBy =
  (time: Duration.Duration) =>
  (snapshot: Snapshot): Snapshot => ({
    ...snapshot,
    "timestamp-ms": snapshot["timestamp-ms"] - Duration.toMillis(time),
  });

const dropped = (snapshot: Snapshot): Snapshot => ({
  ...snapshot,
  summary: { operation: "delete" },
});

export const quietTable = (olderThan: Duration.Duration) => {
  const table = eventLake();
  let expiration: Expiration | undefined = { on: true, olderThan, keepLast: 1 };
  let maintained: string | undefined;
  const snapshots = () => table.metadata().snapshots ?? [];
  return {
    ...table,
    lake: { ...table.lake, expiration: Effect.sync(() => expiration) },
    snapshots,
    cleanups: () =>
      snapshots().filter(({ summary }) =>
        Reflect.has(summary, "openhawk.cleanup"),
      ),
    expireWith: (answer: Expiration | undefined) => {
      expiration = answer;
    },
    markDropped: () => {
      table.change((metadata) => ({
        ...metadata,
        snapshots: [
          ...(metadata.snapshots ?? []).slice(0, -1),
          ...(metadata.snapshots ?? [])
            .slice(-1)
            .map((snapshot) => dropped(snapshot)),
        ],
      }));
    },
    pass: (time: Duration.Duration) => {
      table.change((metadata) => ({
        ...metadata,
        snapshots: (metadata.snapshots ?? []).map((snapshot) =>
          agedBy(time)(snapshot),
        ),
      }));
    },
    maintain: Effect.gen(function* () {
      if (stateOf(table.metadata()) === maintained) {
        return;
      }
      const { resolver } = table.lake;
      const listed = yield* filesEverListed(table.metadata(), resolver);
      const before = Date.now() - Duration.toMillis(olderThan);
      table.change((metadata) => {
        const kept = (metadata.snapshots ?? []).filter(
          (snapshot) =>
            snapshot["timestamp-ms"] > before ||
            snapshot["snapshot-id"] === metadata["current-snapshot-id"],
        );
        const ids = new Set(kept.map((snapshot) => snapshot["snapshot-id"]));
        return {
          ...metadata,
          snapshots: kept,
          "snapshot-log": (metadata["snapshot-log"] ?? []).filter((entry) =>
            ids.has(entry["snapshot-id"]),
          ),
        };
      });
      const used = yield* filesEverListed(table.metadata(), resolver);
      for (const path of listed) {
        if (!used.has(path)) {
          table.remove(path);
        }
      }
      maintained = stateOf(table.metadata());
    }),
  };
};
