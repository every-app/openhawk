import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { EventErasure, FileStates } from "../../event-erasure/event-erasure.ts";
import type { FoldStatus } from "../../fold/fold.ts";
import type { Purge } from "../../purge/purge.ts";
import type { TestDatabase } from "../testing/databases.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import {
  BEFORE,
  LIMITS,
  SECRET,
  deletePerson,
  event,
  mixedDay,
  progress,
  restore,
  slices,
  settled,
  statusOf,
  step,
  uuidsOf,
} from "../testing/erase-lake.ts";
import { eventLake } from "../testing/event-lake.ts";

onEachDatabase("erasing without losing an event", (it) => {
  it.effect.each(["fresh", "stale"] as const)(
    "keeps a swap that landed but was answered with a conflict and a %s reload",
    (reload) =>
      Effect.gen(function* () {
        const lake = eventLake();
        const { kept, rows } = mixedDay();
        yield* lake.append(rows);
        yield* deletePerson();
        lake.refuseNextCommitAfterLanding(reload);
        expect(yield* settled(lake)).toBe("waiting");
        expect(yield* lake.uuids).toEqual(uuidsOf(kept));
      }),
  );

  it.effect("ignores a slice that finishes after the database went back", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      const more = [event("another"), event("one"), event("more")];
      yield* lake.append(rows);
      yield* deletePerson();
      const context = yield* Effect.context<TestDatabase>();
      lake.beforeNextUploaded(
        Effect.gen(function* () {
          yield* portableSql("delete from event_erasure_run");
          yield* portableSql("delete from event_erasure_files");
          yield* lake.append([...more, event(SECRET)]);
        }).pipe(Effect.orDie, Effect.provideContext(context)),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...more]));
    }),
  );

  it.effect("keeps every event once when two steps overlap", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      const context = yield* Effect.context<
        TestDatabase | EventErasure | FoldStatus | Purge
      >();
      lake.beforeNextUploaded(
        step(lake).pipe(
          Effect.asVoid,
          Effect.orDie,
          Effect.provideContext(context),
        ),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("starts a file again when a slice has gone missing", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      for (let written = 0; written < rows.length / LIMITS.slice.rows;) {
        yield* step(lake);
        written = (yield* slices).length;
      }
      const [slice] = yield* slices;
      lake.remove(String(slice?.["path"]));
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("refuses slices that were made from another file", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      const more = rows.map((_row, index) => event(`other-${index}`));
      yield* lake.append(more);
      const [other] = yield* lake.live;
      yield* lake.append(rows);
      yield* deletePerson();
      for (let written = 0; written < rows.length / LIMITS.slice.rows;) {
        yield* step(lake);
        written = (yield* slices).length;
      }
      yield* portableSql(
        `update event_erasure_run set source_path = '${other?.file_path ?? ""}'`,
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...more]));
    }),
  );

  it.effect("refuses a slice whose properties were damaged", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      lake.damageNextUpload((bytes) => {
        const at = Buffer.from(bytes).indexOf('"secret"');
        expect(at).toBeGreaterThan(0);
        bytes[at + 1] = 83;
      });
      const refused = yield* settled(lake).pipe(
        Effect.as(false),
        Effect.catchTag("SliceMismatch", () => Effect.succeed(true)),
      );
      expect(refused).toBe(true);
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("loses nothing after an older database backup is restored", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson();
      for (let written = 0; written < 2;) {
        yield* step(lake);
        written = (yield* slices).length;
      }
      const backup = yield* progress;
      yield* settled(lake);
      yield* lake.expire;
      const later = [event("late")];
      yield* lake.append(later);
      yield* lake.expire;
      yield* restore(backup);
      yield* settled(lake);
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...later]));
    }),
  );

  it.effect("ignores a check that an older run finishes late", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      yield* lake.append(rows);
      yield* deletePerson(9);
      const context = yield* Effect.context<TestDatabase | EventErasure>();
      lake.beforeNextRead(
        Effect.gen(function* () {
          yield* portableSql("delete from event_erasure_run");
          yield* deletePerson();
          yield* (yield* EventErasure).run({ everyMs: 0, settleMs: 0 });
        }).pipe(Effect.orDie, Effect.provideContext(context)),
      );
      expect(yield* settled(lake)).toBe("waiting");
      expect(yield* lake.uuids).toEqual(uuidsOf(kept));
    }),
  );

  it.effect("lets only the current run and check record anything", () =>
    Effect.gen(function* () {
      const erasure = yield* EventErasure;
      yield* deletePerson();
      const terms = { everyMs: 0, settleMs: 0 };
      const old = yield* Effect.fromOption(yield* erasure.run(terms));
      yield* portableSql("delete from event_erasure_run");
      const run = yield* Effect.fromOption(yield* erasure.run(terms));
      const state = Effect.map(progress, ({ run: [row], files }) => [
        row?.["source_path"],
        row?.["clean_sequence"],
        row?.["finished_at"],
        files.length,
      ]);
      const untouched = [null, null, null, 0];
      const content = { size: 1, uploaded: 1 };
      yield* erasure.list(old, [
        { path: "a", state: FileStates.Unread(content) },
      ]);
      expect(yield* state).toEqual(untouched);
      yield* erasure.markRead(
        old,
        [
          {
            path: "a",
            state: FileStates.Read({
              ...content,
              projects: [1],
              rewritten: false,
            }),
          },
        ],
        [],
      );
      expect(yield* state).toEqual(untouched);
      yield* erasure.take(old, "a", "token");
      expect(yield* state).toEqual(untouched);
      yield* erasure.settle(old, 5);
      expect(yield* state).toEqual(untouched);
      yield* erasure.finish(old, []);
      expect(yield* state).toEqual(untouched);
      expect(yield* statusOf()).toEqual([false]);
      yield* erasure.finish({ ...run, cleanSequence: 4 }, []);
      expect(yield* state).toEqual(untouched);
      expect(yield* statusOf()).toEqual([false]);
      yield* erasure.finish(run, []);
      expect(yield* statusOf()).toEqual([true]);
      const found = { projectId: 1, distinctId: SECRET, receivedAt: BEFORE };
      yield* erasure.markRead(old, [], [found]);
      expect(yield* statusOf()).toEqual([true]);
      const next = yield* Effect.fromOption(yield* erasure.run(terms));
      yield* erasure.markRead(old, [], [found]);
      expect(yield* statusOf()).toEqual([true]);
      yield* erasure.markRead(next, [], [found]);
      expect(yield* statusOf()).toEqual([false]);
    }),
  );

  it.effect("never deletes a file, whoever wins the race", () =>
    Effect.gen(function* () {
      const lake = eventLake();
      const { kept, rows } = mixedDay();
      const more = [event("another")];
      yield* lake.append(rows);
      yield* lake.append(more);
      yield* deletePerson();
      const seen = new Set<string>();
      const look = Effect.sync(() => {
        for (const path of lake.paths()) {
          seen.add(path);
        }
      });
      lake.beforeNextCommit(Effect.andThen(look, lake.merge));
      yield* settled(lake);
      yield* look;
      expect([...seen].filter((path) => !lake.paths().includes(path))).toEqual(
        [],
      );
      expect(yield* lake.uuids).toEqual(uuidsOf([...kept, ...more]));
    }),
  );
});
