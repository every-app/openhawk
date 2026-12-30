import { expect } from "@effect/vitest";
import { Duration, Effect } from "effect";

import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import {
  deletePerson,
  event,
  foldAll,
  mixedDay,
  settled,
  statusOf,
  sweep,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { addProject } from "../testing/projects.ts";
import { quietTable } from "../testing/quiet-lake.ts";
import { readFoldLag } from "./fold-lag.ts";
import { EXPIRATION_GUARD, transition } from "./lake-maintenance.ts";

const EXPIRING = { on: true, olderThan: Duration.days(7), keepLast: 1 };

const started = Effect.gen(function* () {
  yield* addProject("phc_one");
  yield* addProject("phc_two");
  return quietTable(EXPIRING.olderThan);
});

const deleted = Effect.gen(function* () {
  const lake = yield* started;
  const { kept, rows } = mixedDay();
  yield* lake.append(rows);
  yield* foldAll(lake);
  yield* deletePerson();
  expect(yield* settled(lake)).toBe("waiting");
  yield* foldAll(lake);
  yield* lake.maintain;
  return { lake, kept };
});

const waitedTooLong = Effect.tap(deleted, ({ lake }) =>
  Effect.gen(function* () {
    lake.pass(Duration.days(8));
    yield* lake.maintain;
  }),
);

onEachDatabase("cleaning up a table that gets no new events", (it) => {
  it.effect("finishes a deletion with one commit that adds no events", () =>
    Effect.gen(function* () {
      const { lake, kept } = yield* waitedTooLong;
      expect(yield* settled(lake)).toBe("waiting");
      yield* lake.maintain;
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
      expect(lake.cleanups().length).toBe(1);
      expect(lake.snapshots().length).toBe(1);
      yield* settled(lake);
      expect(lake.cleanups().length).toBe(1);
    }),
  );

  it.effect("tries again only after Cloudflare had hours to run", () =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      const counts: number[] = [];
      for (const hours of [0, 0, 5, 2, 5]) {
        lake.pass(Duration.hours(hours));
        yield* settled(lake);
        counts.push(lake.cleanups().length);
      }
      expect(counts).toEqual([1, 1, 1, 2, 2]);
    }),
  );

  it.effect("waits for hours after a commit that the catalog refused", () =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      const refusing = {
        lake: {
          ...lake.lake,
          commit: () => Effect.fail(new LakeTableError({ message: "refused" })),
        },
      };
      const files = lake.paths().length;
      for (let run = 0; run < 4; run += 1) {
        yield* settled(refusing);
      }
      expect(lake.paths().length).toBe(files + 1);
      yield* settled(lake);
      expect(lake.cleanups()).toEqual([]);
      const since = Date.now() - Duration.toMillis(Duration.hours(7));
      yield* portableSql(`update event_erasure_files
        set state = '{"_tag":"Abandoned","since":${since}}'
        where path like '%/snap-%'`);
      yield* settled(lake);
      expect(lake.cleanups().length).toBe(1);
    }),
  );

  it.effect("lets the fold read past the snapshot without events", () =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      yield* settled(lake);
      expect(lake.cleanups().length).toBe(1);
      const lag = readFoldLag(Effect.sync(lake.metadata));
      const none = {
        kind: "read",
        oldestUnfolded: Duration.zero,
        oldestInLane: Duration.zero,
      };
      lake.pass(Duration.minutes(5));
      expect(transition(yield* lag, EXPIRATION_GUARD)).toBe("expiring");
      expect(yield* foldAll(lake)).toMatchObject({ consumed: 0, rejected: 0 });
      lake.pass(Duration.days(2));
      expect(yield* lag).toEqual(none);
      yield* lake.maintain;
      yield* lake.append([event("later")]);
      expect(yield* foldAll(lake)).toMatchObject({ consumed: 1, rejected: 0 });
      expect(yield* lag).toEqual(none);
    }),
  );

  it.effect("folds a snapshot without events and a later one together", () =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      yield* settled(lake);
      yield* lake.append([event("later")]);
      yield* lake.maintain;
      expect(yield* foldAll(lake)).toMatchObject({ consumed: 1, rejected: 0 });
    }),
  );

  it.effect("makes no commit when nothing is deleted", () =>
    Effect.gen(function* () {
      const lake = yield* started;
      yield* lake.append(mixedDay().rows);
      yield* lake.append([event("another")]);
      yield* foldAll(lake);
      lake.pass(Duration.days(30));
      expect(yield* settled(lake)).toBe("idle");
      expect(lake.snapshots().length).toBe(2);
    }),
  );

  it.effect("makes no commit while the old snapshots are too young", () =>
    Effect.gen(function* () {
      const { lake } = yield* deleted;
      lake.pass(Duration.hours(167));
      yield* settled(lake);
      expect(lake.cleanups()).toEqual([]);
    }),
  );

  it.effect("waits for hours after events that came past the limit", () =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      yield* lake.append([event("later")]);
      yield* foldAll(lake);
      const counts: number[] = [];
      for (const hours of [0, 5, 2, 1]) {
        lake.pass(Duration.hours(hours));
        yield* settled(lake);
        counts.push(lake.cleanups().length);
      }
      expect(counts).toEqual([0, 0, 1, 1]);
    }),
  );

  it.effect("makes no commit in a table with steady traffic", () =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      for (let count = 0; count < 12; count += 1) {
        yield* lake.append([event("steady")]);
        yield* foldAll(lake);
        lake.pass(Duration.hours(5));
        yield* settled(lake);
      }
      expect(lake.cleanups()).toEqual([]);
    }),
  );

  it.effect("makes at most one commit between events 7 hours apart", () =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      const hour = Effect.gen(function* () {
        lake.pass(Duration.hours(1));
        yield* foldAll(lake);
        yield* settled(lake);
      });
      for (let count = 0; count < 4; count += 1) {
        yield* lake.append([event("rare")]);
        yield* Effect.repeat(hour, { times: 6 });
      }
      expect(lake.cleanups().length).toBe(4);
      yield* lake.maintain;
      yield* settled(lake);
      expect(yield* statusOf()).toEqual([true]);
      for (let count = 0; count < 4; count += 1) {
        yield* lake.append([event("rare")]);
        yield* Effect.repeat(hour, { times: 6 });
      }
      expect(lake.cleanups().length).toBe(4);
    }),
  );

  it.effect("needs one commit when Cloudflare runs between rare events", () =>
    Effect.gen(function* () {
      const { lake } = yield* deleted;
      lake.pass(Duration.hours(164));
      const hour = Effect.gen(function* () {
        lake.pass(Duration.hours(1));
        yield* foldAll(lake);
        yield* settled(lake);
        yield* lake.maintain;
      });
      for (let count = 0; count < 6; count += 1) {
        yield* lake.append([event("rare")]);
        yield* Effect.repeat(hour, { times: 6 });
      }
      expect(lake.cleanups().length).toBe(1);
      expect(yield* statusOf()).toEqual([true]);
    }),
  );

  it.effect("stops when the fold doesn't read what it commits", () =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      const counts: number[] = [];
      for (let count = 0; count < 8; count += 1) {
        yield* settled(lake);
        counts.push(lake.cleanups().length);
        lake.pass(Duration.hours(7));
      }
      expect(counts).toEqual([1, 2, 3, 4, 4, 4, 4, 4]);
      const lag = yield* readFoldLag(Effect.sync(lake.metadata));
      expect(transition(lag, EXPIRATION_GUARD)).toBe("held");
      expect(yield* foldAll(lake)).toMatchObject({ consumed: 0, rejected: 0 });
    }),
  );

  it.effect.each([
    ["is held", { ...EXPIRING, on: false }],
    ["has no age limit", { on: true }],
    ["is shorter than 7 days", { ...EXPIRING, olderThan: Duration.hours(1) }],
    ["can't be read", undefined],
  ] as const)("makes no commit while expiration %s", ([, answer]) =>
    Effect.gen(function* () {
      const { lake } = yield* waitedTooLong;
      lake.expireWith(answer);
      yield* settled(lake);
      expect(lake.cleanups()).toEqual([]);
      lake.expireWith(EXPIRING);
      yield* settled(lake);
      expect(lake.cleanups().length).toBe(1);
    }),
  );

  it.effect("makes no commit while the fold is behind", () =>
    Effect.gen(function* () {
      const lake = yield* started;
      yield* lake.append(mixedDay().rows);
      yield* deletePerson();
      yield* settled(lake);
      lake.pass(Duration.days(8));
      yield* settled(lake);
      expect(lake.cleanups()).toEqual([]);
      yield* foldAll(lake);
      yield* settled(lake);
      expect(lake.cleanups().length).toBe(1);
    }),
  );

  it.effect("gives way to events that arrive at the same time", () =>
    Effect.gen(function* () {
      const { lake, kept } = yield* waitedTooLong;
      const later = event("later");
      const files = lake.paths().length;
      lake.beforeNextCommit(lake.append([later]));
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* settled(lake)).toBe("waiting");
      expect(lake.cleanups()).toEqual([]);
      const left = lake.paths().length;
      yield* sweep(lake);
      expect(lake.paths().length).toBe(left - 1);
      expect(left).toBeGreaterThan(files);
      yield* lake.maintain;
      expect(yield* settled(lake)).toBe("idle");
      expect(yield* statusOf()).toEqual([true]);
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, later]));
    }),
  );
});
