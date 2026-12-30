import { expect } from "@effect/vitest";
import { ConfigProvider, Duration, Effect } from "effect";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import { Fold } from "../../fold/fold.ts";
import { r2IdentityTable } from "../../stacks/cloudflare/expiring-table.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { event } from "../testing/erase-lake.ts";
import {
  localIdentityCatalog,
  resetIdentityBuilds,
} from "../testing/identity-build.ts";
import { seedPerson } from "../testing/persons.ts";
import { addProject } from "../testing/projects.ts";
import { quietTable } from "../testing/quiet-lake.ts";
import { liveFiles } from "./event-swap.ts";
import { buildKey, sentinelRow } from "./identity-build.ts";
import type { LakeUpkeep } from "./lake-upkeep.ts";
import { cleanQuietIdentity } from "./quiet-cleanup.ts";

const OLD_BUILD = "0193f6d2-7c1e-7000-8000-0000000000b1";
const NEW_BUILD = "0193f6d2-7c1e-7000-8000-0000000000b2";
const CHECKED_AT = new Date("2026-12-20T06:00:00.000Z");
const HOUR_MS = 3_600_000;

const expiringUpkeep: LakeUpkeep["Service"] = {
  read: () =>
    Effect.succeedSome({
      expiration: { on: true, olderThan: Duration.hours(6), keepLast: 1 },
    }),
  write: () => Effect.die("the cleanup changes no settings"),
  storeCredential: Effect.die("the cleanup stores no credential"),
  redact: (text) => text,
};

const dayOlder = (
  snapshot: NonNullable<TableMetadata["snapshots"]>[number],
) => ({
  ...snapshot,
  "timestamp-ms": snapshot["timestamp-ms"] - 24 * HOUR_MS,
});

const removed = (deleteEvents: boolean, keepPerson = false) =>
  Effect.gen(function* () {
    const { id } = yield* addProject("phc_quiet");
    yield* seedPerson(1, { project: id, ids: ["gone"] });
    yield* (yield* Fold).apply({
      _tag: "DeletePersons",
      projectId: id,
      target: { distinctIds: ["gone"] },
      flags: { deleteEvents, deleteRecordings: true, keepPerson },
    });
  });

const dropped = Effect.gen(function* () {
  const table = quietTable(Duration.hours(6));
  yield* table.append([event("dropped")]);
  yield* table.append([event("kept")]);
  table.markDropped();
  yield* table.maintain;
  let loads = 0;
  const load = Effect.suspend(() => {
    loads += 1;
    return table.lake.load;
  });
  return {
    ...table,
    loads: () => loads,
    check: (at = CHECKED_AT) =>
      cleanQuietIdentity(Effect.succeed({ ...table.lake, load }), at),
  };
});

onEachDatabase("cleaning up a quiet identity table", (it) => {
  it.effect("drops the files of somebody whose events are kept", () =>
    Effect.gen(function* () {
      yield* removed(false);
      const table = yield* dropped;
      const rows = yield* table.uuids;
      const counts: number[] = [];
      for (const hours of [0, 5, 2, 0]) {
        table.pass(Duration.hours(hours));
        yield* table.maintain;
        yield* table.check();
        counts.push(table.cleanups().length);
      }
      expect(counts).toEqual([0, 0, 1, 1]);
      yield* table.maintain;
      expect(table.snapshots().length).toBe(1);
      expect(yield* table.uuids).toEqual(rows);
      table.pass(Duration.days(1));
      yield* table.check();
      expect(table.cleanups().length).toBe(1);
    }),
  );

  it.effect("cleans up after a deleted project", () =>
    Effect.gen(function* () {
      yield* portableSql(`insert into basin_retention (project_id, deleted_at)
        values (7, '${new Date().toISOString()}')`);
      const table = yield* dropped;
      table.pass(Duration.hours(7));
      yield* table.check();
      expect(table.cleanups().length).toBe(1);
    }),
  );

  it.effect("loads no table when no person or project was deleted", () =>
    Effect.gen(function* () {
      const table = yield* dropped;
      table.pass(Duration.hours(7));
      yield* table.check();
      yield* removed(false, true);
      yield* table.check();
      expect(table.loads()).toBe(0);
      expect(table.cleanups()).toEqual([]);
    }),
  );

  it.effect("drops the files of a deletion that took more than a week", () =>
    Effect.gen(function* () {
      yield* removed(false);
      yield* portableSql(`update basin_erasure
        set profiles_through = '${new Date(Date.now() - 200 * HOUR_MS).toISOString()}'`);
      const table = yield* dropped;
      table.pass(Duration.hours(7));
      yield* table.check();
      expect(table.cleanups().length).toBe(1);
      yield* table.maintain;
      expect(table.snapshots().length).toBe(1);
      table.pass(Duration.days(1));
      yield* table.check();
      expect(table.cleanups().length).toBe(1);
    }),
  );

  it.effect("loads the table four times a day", () =>
    Effect.gen(function* () {
      yield* removed(false);
      const table = yield* dropped;
      for (let run = 0; run < 96; run += 1) {
        yield* table.check(new Date(CHECKED_AT.getTime() + run * 900_000));
      }
      expect(table.loads()).toBe(4);
    }),
  );

  it.effect("makes no commit while erasing is paused", () =>
    Effect.gen(function* () {
      yield* removed(true);
      const table = yield* dropped;
      table.pass(Duration.hours(7));
      yield* table
        .check()
        .pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ PAUSE_ERASING: "true" }),
          ),
        );
      expect(table.loads()).toBe(0);
    }),
  );

  it.effect("commits through the catalog and gives way to a conflict", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const catalog = localIdentityCatalog();
        catalog.install();
        return catalog;
      }),
      (catalog) =>
        Effect.gen(function* () {
          yield* removed(false);
          const writer = yield* catalog.writer();
          yield* writer.append([sentinelRow(1, OLD_BUILD, 0)]);
          yield* writer.append([sentinelRow(1, NEW_BUILD, 0)]);
          yield* writer.collect(new Set([buildKey(1, OLD_BUILD)]));
          const opened = r2IdentityTable(catalog.lake, expiringUpkeep);
          const check = cleanQuietIdentity(opened, CHECKED_AT);
          yield* check;
          expect(catalog.snapshots()).toBe(3);
          const snapshots = catalog.metadata()?.snapshots ?? [];
          catalog.amend({
            snapshots: snapshots.map((snapshot) => dayOlder(snapshot)),
          });
          catalog.state.conflictNext = 1;
          yield* check;
          expect(catalog.state.conflicts).toBe(1);
          expect(catalog.snapshots()).toBe(3);
          yield* check;
          yield* check;
          expect(catalog.snapshots()).toBe(4);
          const table = yield* opened;
          const metadata = yield* table.load;
          expect(metadata.snapshots?.at(-1)?.summary).toMatchObject({
            operation: "append",
            "added-records": "0",
          });
          const files = yield* liveFiles(metadata, table.resolver);
          expect(files.length).toBe(1);
          yield* writer.append([sentinelRow(1, OLD_BUILD, 1)]);
          expect(catalog.snapshots()).toBe(5);
        }),
      (catalog) =>
        Effect.sync(() => {
          catalog.uninstall();
          resetIdentityBuilds();
        }),
    ),
  );
});
