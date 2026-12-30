import { Clock, Duration, Effect, Option } from "effect";

import type { TableMetadata } from "../../cloud/lake/iceberg.ts";
import type { QueryFailure } from "../../db/failure.ts";
import { EventErasure, FileStates } from "../../event-erasure/event-erasure.ts";
import type {
  ErasureFile,
  ErasureRun,
  Slice,
  WrittenSlice,
} from "../../event-erasure/event-erasure.ts";
import { Purge, WAITS_FOR_UPDATE } from "../../purge/purge.ts";
import type { ErasedRows } from "./erased-rows.ts";
import { erasedRows } from "./erased-rows.ts";
import { erasingPaused } from "./erasing-pause.ts";
import { listedIn, removeLeftovers } from "./erasure-leftovers.ts";
import { hasErasure } from "./erasure-snapshot.ts";
import { openFile } from "./event-file-rows.ts";
import type { EventLake } from "./event-files.ts";
import { EventFiles } from "./event-files.ts";
import {
  blockedBy,
  isRewritten,
  leftBehind,
  listFiles,
  readFiles,
} from "./event-round.ts";
import type { SliceLimits } from "./event-slice.ts";
import { dataFileOf, SLICE_LIMITS, writeSlice } from "./event-slice.ts";
import { liveFiles, swapFile } from "./event-swap.ts";
import { cleanQuietEvents } from "./quiet-cleanup.ts";

export type EraseStep = "idle" | "waiting" | "more";

export interface EraseLimits {
  readonly every: Duration.Duration;
  readonly settle: Duration.Duration;
  readonly leftovers: Duration.Duration;
  readonly merge: {
    readonly soon: Duration.Duration;
    readonly checks: number;
    readonly every: Duration.Duration;
  };
  readonly scannedRows: number;
  readonly scannedFiles: number;
  readonly slice: SliceLimits;
}

export const ERASE_LIMITS: EraseLimits = {
  every: Duration.days(7),
  settle: Duration.hours(1),
  leftovers: Duration.days(3),
  merge: {
    soon: Duration.minutes(2),
    checks: 5,
    every: Duration.minutes(1),
  },
  scannedRows: 600_000,
  scannedFiles: 100,
  slice: SLICE_LIMITS,
};

const LOOKING = 0;

interface Work {
  readonly run: ErasureRun;
  readonly lake: EventLake;
  readonly files: readonly ErasureFile[];
  readonly erased: Effect.Effect<ErasedRows, QueryFailure>;
  readonly limits: EraseLimits;
}

interface SliceFile {
  readonly path: string;
  readonly state: Slice;
}

interface StagedSlice {
  readonly path: string;
  readonly from: number;
  readonly slice: WrittenSlice;
}

const isSlice = (file: ErasureFile): file is SliceFile =>
  FileStates.$is("Slice")(file.state);

const coversOnce = (staged: readonly StagedSlice[], rows: number) => {
  let next = 0;
  for (const { from, slice } of staged) {
    if (from !== next) {
      return false;
    }
    next = slice.to;
  }
  return next === rows;
};

const isStored = (lake: EventLake, { path, slice }: StagedSlice) =>
  slice.kept === 0
    ? Effect.succeed(true)
    : Effect.map(lake.fileAt(path), (found) => found?.size === slice.size);

const restart = (source: { readonly path: string; readonly token: string }) =>
  Effect.gen(function* () {
    yield* Effect.logWarning("event file starts again", { path: source.path });
    yield* (yield* EventErasure).release(source.token);
  });

const mergeState = (lake: EventLake, soon: Duration.Duration) =>
  Effect.gen(function* () {
    const merging = yield* lake.merging;
    if (merging === undefined) {
      return "unknown" as const;
    }
    const now = yield* Clock.currentTimeMillis;
    const away = Math.abs((merging.nextAt ?? Infinity) - now);
    return merging.running !== true && away > Duration.toMillis(soon)
      ? ("clear" as const)
      : ("busy" as const);
  });

const clearOfMerge = (
  lake: EventLake,
  { soon, checks, every }: EraseLimits["merge"],
) =>
  Effect.gen(function* () {
    let answered = false;
    for (let check = 0; check <= checks; check += 1) {
      if (check > 0) {
        yield* Effect.sleep(every);
      }
      const state = yield* mergeState(lake, soon);
      if (state === "clear") {
        return true;
      }
      answered ||= state === "busy";
    }
    return !answered;
  });

const rewrite = (
  { lake, files, erased, limits }: Work,
  source: { readonly path: string; readonly token: string },
) =>
  Effect.gen(function* () {
    const erasure = yield* EventErasure;
    const metadata = yield* lake.load;
    const slices = files
      .filter((file) => isSlice(file))
      .filter(({ state }) => state.token === source.token);
    const table = new Map(
      (yield* liveFiles(metadata, lake.resolver)).map((file) => [
        file.file_path,
        file,
      ]),
    );
    if (
      hasErasure(metadata, source.token) ||
      slices.some(({ path }) => table.has(path))
    ) {
      yield* Effect.logInfo("event file rewritten", { path: source.path });
      yield* erasure.swapped(source.token);
      return "more" as const;
    }
    const live = table.get(source.path);
    if (live === undefined) {
      yield* erasure.release(source.token);
      return "more" as const;
    }
    const taken = {
      token: source.token,
      source: live.file_path,
      sourceSize: Number(live.file_size_in_bytes),
    };
    if (
      slices.some(
        ({ state }) =>
          state.source !== taken.source ||
          state.sourceSize !== taken.sourceSize,
      )
    ) {
      yield* restart(source);
      return "more" as const;
    }
    const unfinished = slices.filter(({ state }) => state.written === null);
    yield* erasure.abandon(unfinished.map(({ path }) => path));
    const written = slices
      .flatMap(({ path, state }): StagedSlice[] =>
        state.written === null
          ? []
          : [{ path, from: state.from, slice: state.written }],
      )
      .toSorted((left, right) => left.slice.to - right.slice.to);
    const from = written.at(-1)?.slice.to ?? 0;
    const rows = Number(live.record_count);
    if (from < rows) {
      const path = `${metadata.location}/data/erasure-${crypto.randomUUID()}.parquet`;
      const file = yield* openFile(lake, live.file_path, taken.sourceSize);
      const slice = { ...taken, from };
      yield* erasure.begin(path, FileStates.Slice({ ...slice, written: null }));
      const done = yield* writeSlice(lake, metadata, file, {
        from,
        path,
        rows,
        erased: yield* erased,
        limits: limits.slice,
      });
      yield* erasure.complete(
        path,
        FileStates.Slice({ ...slice, written: done }),
      );
      return "more" as const;
    }
    if (!(yield* clearOfMerge(lake, limits.merge))) {
      yield* Effect.logInfo("event file waits for a merge", {
        path: source.path,
      });
      return "waiting" as const;
    }
    const stored = yield* Effect.forEach(written, (slice) =>
      isStored(lake, slice),
    );
    if (!coversOnce(written, rows) || stored.includes(false)) {
      yield* restart(source);
      return "more" as const;
    }
    yield* swapFile(lake, yield* lake.load, {
      source: source.path,
      token: source.token,
      clear: Effect.map(
        mergeState(lake, limits.merge.soon),
        (state) => state === "clear",
      ),
      track: erasure.abandon,
      added: written.flatMap(({ path, slice }) =>
        slice.kept === 0 ? [] : [dataFileOf(live, path, slice)],
      ),
    }).pipe(Effect.catchTag("SourceGone", () => Effect.void));
    return "more" as const;
  });

const oldestSequence = (metadata: TableMetadata) =>
  Math.min(
    ...(metadata.snapshots ?? []).map(
      (snapshot) => snapshot["sequence-number"],
    ),
  );

const readNext = (work: Work) =>
  Effect.gen(function* () {
    const erasure = yield* EventErasure;
    const unread = yield* erasure.unread(work.limits.scannedFiles);
    if (unread.length === 0) {
      return { hasRead: false, isAnyGone: false };
    }
    const { isAnyGone } = yield* readFiles(
      { ...work, erased: yield* work.erased },
      unread,
    );
    return { hasRead: true, isAnyGone };
  });

const check = (work: Work) =>
  Effect.gen(function* () {
    const { run: started, lake, files } = work;
    const erasure = yield* EventErasure;
    if (started.cleanSequence === null) {
      yield* erasure.settle(started, LOOKING);
    }
    const run = { ...started, cleanSequence: started.cleanSequence ?? LOOKING };
    const metadata = yield* lake.load;
    if (
      oldestSequence(metadata) < run.cleanSequence &&
      run.cleanSequence <= metadata["last-sequence-number"]
    ) {
      yield* cleanQuietEvents(lake, metadata, run.cleanSequence);
      return "waiting" as const;
    }
    const live = new Set(
      (yield* liveFiles(metadata, lake.resolver)).map((file) => file.file_path),
    );
    const source = (yield* erasure.found).find(({ path }) => live.has(path));
    if (source !== undefined) {
      yield* erasure.take(run, source.path, crypto.randomUUID());
      return "more" as const;
    }
    const stored = (yield* lake.list(`${metadata.location}/data/`)).filter(
      ({ path }) => path.endsWith(".parquet"),
    );
    const present = new Set(stored.map(({ path }) => path));
    if ([...live].some((path) => !present.has(path))) {
      yield* Effect.logWarning(
        "a file of the events table isn't in the bucket",
      );
      return "waiting" as const;
    }
    const own = new Set(files.map(({ path }) => path));
    const others = stored.filter(
      ({ path }) => live.has(path) || !own.has(path),
    );
    yield* listFiles(run, others);
    const { isAnyGone } = yield* readNext(work);
    const holding = (yield* erasure.found).filter(({ path }) =>
      present.has(path),
    );
    if (
      isAnyGone ||
      (yield* erasure.unread(1)).length > 0 ||
      holding.some(({ path }) => live.has(path))
    ) {
      return "more" as const;
    }
    if (
      run.cleanSequence === LOOKING &&
      holding.some((file) => isRewritten(file))
    ) {
      yield* erasure.settle(run, metadata["last-sequence-number"]);
      return "more" as const;
    }
    const left = yield* leftBehind(lake, files);
    const listed =
      left.length === 0 ? new Set<string>() : yield* listedIn(metadata, lake);
    const used = (path: string) =>
      path.endsWith(".parquet") ? live.has(path) : listed.has(path);
    if (left.some(({ path }) => !used(path))) {
      return "waiting" as const;
    }
    const blocked = yield* blockedBy(holding);
    yield* erasure.finish(run, blocked);
    yield* Effect.logInfo("deleted events erased", {
      blockedProjects: blocked,
    });
    return "idle" as const;
  });

const nextStep = (limits: EraseLimits, files: readonly ErasureFile[]) =>
  Effect.gen(function* () {
    const erasure = yield* EventErasure;
    const started = yield* erasure.run({
      everyMs: Duration.toMillis(limits.every),
      settleMs: Duration.toMillis(limits.settle),
    });
    if (Option.isNone(started)) {
      return "idle" as const;
    }
    const run = started.value;
    const lake = yield* (yield* EventFiles).open;
    const erased = Effect.map(erasure.erased, ({ people, projects }) =>
      erasedRows(people, projects),
    );
    const work = { run, lake, files, erased, limits };
    if (run.sourcePath !== null && run.sourceToken !== null) {
      return yield* rewrite(work, {
        path: run.sourcePath,
        token: run.sourceToken,
      });
    }
    const { hasRead } = yield* readNext(work);
    return hasRead ? ("more" as const) : yield* check(work);
  });

export const eraseEvents = (limits: EraseLimits = ERASE_LIMITS) =>
  Effect.gen(function* () {
    if (yield* erasingPaused) {
      yield* Effect.logWarning("PAUSE_ERASING is true: no events are erased");
      return "idle" as const;
    }
    if (yield* (yield* Purge).outdated) {
      yield* Effect.logWarning(WAITS_FOR_UPDATE);
      return "idle" as const;
    }
    const { files } = yield* EventErasure;
    const step = yield* nextStep(limits, yield* files);
    if (step !== "more") {
      yield* removeLeftovers(yield* files, limits.leftovers);
    }
    return step;
  });
