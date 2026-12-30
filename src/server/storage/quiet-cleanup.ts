import { Cause, Clock, Duration, Effect, Option } from "effect";
import {
  buildSnapshotUpdate,
  loadPriorManifests,
} from "icebird/src/write/snapshot.js";
import { newSnapshotId } from "icebird/src/write/stage.js";

import type { Resolver, TableMetadata } from "../../cloud/lake/iceberg.ts";
import { LakeTableError, tableError } from "../../cloud/lake/iceberg.ts";
import { EventErasure, FileStates } from "../../event-erasure/event-erasure.ts";
import { JOBS } from "../../jobs.ts";
import { Purge } from "../../purge/purge.ts";
import { erasingPaused } from "./erasing-pause.ts";
import type { EventLake, ExpiringTable, StagedUpdate } from "./event-files.ts";
import { readFoldLag } from "./fold-lag.ts";
import { EXPIRATION_GUARD, EXPIRING, transition } from "./lake-maintenance.ts";
import type { Expiration } from "./lake-upkeep.ts";

const CLEANUP_PROPERTY = "openhawk.cleanup";
const TRIES_AGAIN_AFTER = Duration.hours(6);
const IDENTITY_CHECKED_EVERY = Duration.hours(6);

const cleanupProperties = (now: number) => ({
  [CLEANUP_PROPERTY]: String(now),
});

type StageCleanup = (
  metadata: TableMetadata,
  resolver: Resolver,
  now: number,
) => Effect.Effect<Omit<StagedUpdate, "snapshot">, LakeTableError>;

const headOf = (metadata: TableMetadata) =>
  (metadata.snapshots ?? []).find(
    (snapshot) =>
      String(snapshot["snapshot-id"]) ===
      String(metadata["current-snapshot-id"]),
  );

const stageEmptyAppend: StageCleanup = (metadata, resolver, now) =>
  Effect.gen(function* () {
    const formatVersion = metadata["format-version"];
    if (formatVersion !== 2 && formatVersion !== 3) {
      return yield* new LakeTableError({
        message: `the table has format version ${formatVersion}`,
      });
    }
    const totals = Object.fromEntries(
      Object.entries(headOf(metadata)?.summary ?? {}).filter(([name]) =>
        name.startsWith("total-"),
      ),
    );
    const failed = tableError("couldn't stage the empty snapshot");
    const priorManifests = yield* Effect.tryPromise({
      try: () => loadPriorManifests(metadata, resolver),
      catch: failed,
    });
    return yield* Effect.tryPromise({
      try: () =>
        buildSnapshotUpdate({
          tableUrl: metadata.location,
          metadata,
          resolver,
          snapshotId: newSnapshotId(metadata),
          sequenceNumber: BigInt(metadata["last-sequence-number"]) + 1n,
          manifestUuid: crypto.randomUUID(),
          timestampMs: now,
          formatVersion,
          newManifests: [],
          summary: {
            ...totals,
            operation: "append",
            ...cleanupProperties(now),
            "added-data-files": "0",
            "added-records": "0",
          },
          writtenFiles: [],
          priorManifests,
          mergeManifests: false,
        }),
      catch: failed,
    });
  });

const stageCleanup = stageEmptyAppend;

const isDue = (
  metadata: TableMetadata,
  before: number,
  expiration: Expiration | undefined,
  now: number,
) => {
  const head = headOf(metadata);
  const waiting = (metadata.snapshots ?? []).filter(
    (snapshot) => snapshot["sequence-number"] < before,
  );
  if (
    expiration?.on !== true ||
    expiration.olderThan === undefined ||
    head === undefined ||
    waiting.length === 0
  ) {
    return false;
  }
  const expiredAt =
    Math.max(...waiting.map((snapshot) => snapshot["timestamp-ms"])) +
    Duration.toMillis(expiration.olderThan);
  const committedAt = head["timestamp-ms"];
  const cleanedAt = Number(metadata.properties?.[CLEANUP_PROPERTY] ?? 0);
  return (
    now >= expiredAt &&
    now - Math.max(committedAt, cleanedAt) >=
      Duration.toMillis(TRIES_AGAIN_AFTER)
  );
};

// Cloudflare expires snapshots only in a table that changed since its last run.
const clean = <Failure, Requirements>(
  table: ExpiringTable,
  metadata: TableMetadata,
  now: number,
  track: (
    paths: readonly string[],
  ) => Effect.Effect<void, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    const staged = yield* stageCleanup(metadata, table.resolver, now);
    yield* track(staged.writtenFiles);
    yield* table.commit(staged);
    yield* Effect.logInfo("made a commit without events to expire snapshots", {
      table: metadata.location,
    });
  }).pipe(Effect.catchTag("CommitConflict", () => Effect.void));

const quietly = <Failure, Requirements>(
  work: Effect.Effect<void, Failure, Requirements>,
) =>
  Effect.catchCause(work, (cause) =>
    Effect.logWarning(
      "old snapshots of a quiet table not cleaned up, a later run tries again",
      Cause.pretty(cause),
    ),
  );

const wasRefusedLately = (metadata: TableMetadata, now: number) =>
  Effect.gen(function* () {
    const committed = new Set(
      (metadata.snapshots ?? []).map((snapshot) => snapshot["manifest-list"]),
    );
    return (yield* (yield* EventErasure).files).some(
      ({ path, state }) =>
        FileStates.$is("Abandoned")(state) &&
        now - state.since < Duration.toMillis(TRIES_AGAIN_AFTER) &&
        path.startsWith(`${metadata.location}/metadata/snap-`) &&
        !committed.has(path),
    );
  });

export const cleanQuietEvents = (
  lake: EventLake,
  metadata: TableMetadata,
  before: number,
) =>
  Effect.gen(function* () {
    const expiration = yield* lake.expiration;
    const now = yield* Clock.currentTimeMillis;
    if (
      expiration?.olderThan === undefined ||
      Duration.isLessThan(expiration.olderThan, EXPIRING.olderThan) ||
      !isDue(metadata, before, expiration, now) ||
      (yield* wasRefusedLately(metadata, now))
    ) {
      return;
    }
    const lag = yield* readFoldLag(Effect.succeed(metadata));
    if (transition(lag, EXPIRATION_GUARD) !== "held") {
      yield* clean(lake, metadata, now, (yield* EventErasure).abandon);
    }
  }).pipe(quietly);

const isCheckTime = (at: Date) =>
  at.getTime() % Duration.toMillis(IDENTITY_CHECKED_EVERY) <
  Duration.toMillis(Duration.minutes(JOBS.housekeeping.everyMinutes));

export const cleanQuietIdentity = <Failure, Requirements>(
  open: Effect.Effect<ExpiringTable, Failure, Requirements>,
  at: Date,
) =>
  Effect.gen(function* () {
    if (!isCheckTime(at) || (yield* erasingPaused)) {
      return;
    }
    const purge = yield* Purge;
    if (Option.isNone(yield* purge.lastDeletion) || (yield* purge.outdated)) {
      return;
    }
    const table = yield* open;
    const expiration = yield* table.expiration;
    if (expiration?.on !== true) {
      return;
    }
    const metadata = yield* table.load;
    const lastDrop = Math.max(
      0,
      ...(metadata.snapshots ?? [])
        .filter(({ summary }) => summary.operation === "delete")
        .map((snapshot) => snapshot["sequence-number"]),
    );
    const now = yield* Clock.currentTimeMillis;
    if (isDue(metadata, lastDrop, expiration, now)) {
      // The sweep of abandoned files checks only the events table's snapshots.
      yield* clean(table, metadata, now, () => Effect.void);
    }
  }).pipe(Effect.timeout("30 seconds"), quietly);
