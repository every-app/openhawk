import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Duration, Effect, Layer } from "effect";

import sinkTable from "../../cloud/lake/fixtures/events-table.probed.json" with { type: "json" };
import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { event, pages, position, resetFold } from "../testing/fold-pages.ts";
import type { FoldLag } from "./fold-lag.ts";
import { readFoldLag } from "./fold-lag.ts";
import { EXPIRATION_GUARD, transition } from "./lake-maintenance.ts";

const HOUR = 3_600_000;

const lakeWith = (
  snapshots: readonly {
    readonly id: number;
    readonly hoursAgo: number;
    readonly isEmpty?: true;
  }[],
): TableMetadata => {
  const now = Date.now();
  return {
    "format-version": 2,
    location: "s3://fold-page",
    "last-sequence-number": snapshots.length,
    "last-updated-ms": now,
    "last-column-id": 1,
    "current-schema-id": 1,
    schemas: [],
    "default-spec-id": 0,
    "partition-specs": sinkTable.metadata["partition-specs"],
    "last-partition-id": 1000,
    "sort-orders": [{ "order-id": 0, fields: [] }],
    "default-sort-order-id": 0,
    "table-uuid": "fold-page",
    "current-snapshot-id": snapshots.at(-1)?.id ?? -1,
    snapshots: snapshots.map(({ id, hoursAgo, isEmpty }) => ({
      "snapshot-id": id,
      ...(id === 1 ? {} : { "parent-snapshot-id": id - 1 }),
      "sequence-number": id,
      "timestamp-ms": now - hoursAgo * HOUR,
      "manifest-list": `manifest-${id}`,
      summary: {
        operation: "append",
        "added-records": isEmpty ? "0" : "1",
        "added-data-files": isEmpty ? "0" : "1",
      },
    })),
  };
};

const hoursOf = (lag: FoldLag) => {
  expect(lag.kind).toBe("read");
  return lag.kind === "read" ? Duration.toHours(lag.oldestUnfolded) : -1;
};

const fourSnapshots = () =>
  lakeWith([
    { id: 1, hoursAgo: 40 },
    { id: 2, hoursAgo: 35 },
    { id: 3, hoursAgo: 30 },
    { id: 4, hoursAgo: 1 },
  ]);

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "fold lag",
  (it) => {
    it.effect(
      "is the age of the oldest snapshot the fold has not committed",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const lake = fourSnapshots();
          const lag = () => readFoldLag(Effect.succeed(lake));
          expect(hoursOf(yield* lag())).toBeCloseTo(40, 2);
          const page = pages(sql);
          expect(yield* page([event(1, "click", "alice")])).toBe(true);
          expect(yield* page([event(2, "click", "alice")])).toBe(true);
          expect(hoursOf(yield* lag())).toBeCloseTo(30, 2);
          expect(yield* page([event(3, "click", "alice")])).toBe(true);
          expect(hoursOf(yield* lag())).toBeCloseTo(1, 2);
          expect(yield* page([event(4, "click", "alice")])).toBe(true);
          expect(yield* lag()).toEqual({
            kind: "read",
            oldestUnfolded: Duration.zero,
            oldestInLane: Duration.zero,
          });
        }),
    );

    it.effect("counts snapshots without events, so that none expires", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        yield* resetFold(sql);
        yield* pages(sql)([event(1, "click", "alice")]);
        const stopped = lakeWith([
          { id: 1, hoursAgo: 340 },
          { id: 2, hoursAgo: 170, isEmpty: true },
          { id: 3, hoursAgo: 160, isEmpty: true },
        ]);
        const lag = yield* readFoldLag(Effect.succeed(stopped));
        expect(hoursOf(lag)).toBeCloseTo(170, 2);
        expect(transition(lag, EXPIRATION_GUARD)).toBe("held");
      }),
    );

    it.effect("is read for the slowest lane too", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        yield* resetFold(sql);
        const page = pages(sql);
        for (const index of [1, 2, 3, 4]) {
          yield* page([event(index, "click", "alice")]);
        }
        const behindAt = (project: number, index: number) =>
          sql`insert into basin_lanes (project_id, state)
            values (${project}, ${JSON.stringify(position(index))}::jsonb)`;
        yield* behindAt(1, 3);
        yield* behindAt(2, 1);
        const lag = yield* readFoldLag(Effect.succeed(fourSnapshots()));
        expect(hoursOf(lag)).toBe(0);
        expect(
          lag.kind === "read" ? Duration.toHours(lag.oldestInLane) : -1,
        ).toBeCloseTo(35, 2);
        yield* behindAt(3, 9);
        expect(
          yield* readFoldLag(Effect.succeed(fourSnapshots())),
        ).toMatchObject({ kind: "unread" });
      }),
    );

    it.effect(
      "is the age of the new snapshot when the saved one has expired",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const page = pages(sql);
          yield* page([event(1, "click", "alice")]);
          const lake = lakeWith([
            { id: 1, hoursAgo: 200 },
            { id: 2, hoursAgo: 3 },
          ]);
          const left = { ...lake, snapshots: (lake.snapshots ?? []).slice(1) };
          expect(hoursOf(yield* readFoldLag(Effect.succeed(left)))).toBeCloseTo(
            3,
            2,
          );
        }),
    );

    it.effect(
      "is unread when a snapshot the fold still needs has expired",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const page = pages(sql);
          yield* page([event(1, "click", "alice")]);
          yield* page([event(2, "click", "alice")]);
          const lake = fourSnapshots();
          const expired: TableMetadata = {
            ...lake,
            snapshots: (lake.snapshots ?? []).filter(
              (snapshot) => snapshot["snapshot-id"] !== 3,
            ),
          };
          const lag = yield* readFoldLag(Effect.succeed(expired));
          expect(lag).toMatchObject({ kind: "unread" });
          expect(lag.kind === "unread" ? lag.reason : "").toContain(
            "Incomplete Basin ancestry",
          );
        }),
    );

    it.effect(
      "is unread when the oldest unfolded snapshot has no commit time",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const page = pages(sql);
          yield* page([event(1, "click", "alice")]);
          yield* page([event(2, "click", "alice")]);
          const untimed = lakeWith([
            { id: 1, hoursAgo: 40 },
            { id: 2, hoursAgo: 35 },
            { id: 3, hoursAgo: Number.NaN },
            { id: 4, hoursAgo: 1 },
          ]);
          expect(yield* readFoldLag(Effect.succeed(untimed))).toMatchObject({
            kind: "unread",
          });
        }),
    );

    it.effect(
      "is the age of the oldest unfolded commit time, even out of order",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const page = pages(sql);
          yield* page([event(1, "click", "alice")]);
          yield* page([event(2, "click", "alice")]);
          const skewed = lakeWith([
            { id: 1, hoursAgo: 40 },
            { id: 2, hoursAgo: 35 },
            { id: 3, hoursAgo: -2 },
            { id: 4, hoursAgo: 30 },
          ]);
          expect(
            hoursOf(yield* readFoldLag(Effect.succeed(skewed))),
          ).toBeCloseTo(30, 2);
        }),
    );

    it.effect("is unread when the events table can't be loaded", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        yield* resetFold(sql);
        const lag = yield* readFoldLag(
          Effect.fail(new LakeTableError({ message: "catalog unavailable" })),
        );
        expect(lag).toMatchObject({ kind: "unread" });
        expect(lag.kind === "unread" ? lag.reason : "").toContain(
          "catalog unavailable",
        );
      }),
    );
  },
);
