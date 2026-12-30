import { Effect } from "effect";
import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { ByteWriter } from "hyparquet-writer";
import { icebergManifests } from "icebird";
import { partitionMightMatch } from "icebird/src/prune.js";
import { applyUpdates, checkRequirements } from "icebird/src/write/commit.js";
import { icebergStageRewrite } from "icebird/src/write/rewrite.js";
import { icebergStageAppend } from "icebird/src/write/stage.js";

import sinkTable from "../../cloud/lake/fixtures/events-table.probed.json" with { type: "json" };
import type { Resolver, TableMetadata } from "../../cloud/lake/iceberg.ts";
import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import { CommitConflict } from "../storage/event-files.ts";
import type { EventLake, TableCommit } from "../storage/event-files.ts";
import { liveFiles } from "../storage/event-swap.ts";
import { writableResolver } from "../storage/identity-build.ts";
import type { WritableBucket } from "../storage/identity-build.ts";
import { withDateDays } from "./cloudflare-manifest.ts";

const BUCKET = "lake";
const DAY = Date.parse("2026-12-20T00:00:00.000Z");

export interface SentEvent {
  readonly projectId: number;
  readonly uuid: string;
  readonly distinctId: string;
  readonly receivedAt: string;
  readonly ingestedAt?: string;
  readonly properties?: string;
  readonly micros?: bigint;
}

export const microsOf = (date: Date) => BigInt(date.getTime()) * 1000n;

interface StoredBytes {
  readonly bytes: Uint8Array;
  uploaded: Date;
}

type Cut = "before" | "after";

const field = (
  id: number,
  name: string,
  type: "long" | "string" | "timestamp",
  required = true,
) => ({ id, name, type, required });

const EVENTS_SCHEMA: TableMetadata["schemas"][number] = {
  type: "struct",
  "schema-id": 0,
  fields: [
    field(1, "__ingest_ts", "timestamp"),
    field(2, "project_id", "long"),
    field(3, "uuid", "string"),
    field(4, "event", "string"),
    field(5, "distinct_id", "string"),
    field(6, "properties", "string"),
    field(7, "timestamp", "timestamp"),
    field(8, "received_at", "timestamp"),
    field(9, "session_id", "string", false),
    field(10, "kind", "string"),
    field(11, "request_index", "long"),
  ],
};

const emptyTable = (): TableMetadata => ({
  ...sinkTable.metadata,
  "format-version": 2,
  location: `s3://${BUCKET}/events`,
  schemas: [EVENTS_SCHEMA],
  "sort-orders": [{ "order-id": 0, fields: [] }],
  "last-sequence-number": 0,
  "last-updated-ms": 0,
  "last-column-id": 11,
  properties: {},
  "current-snapshot-id": -1,
  snapshots: [],
  "snapshot-log": [],
  "metadata-log": [],
  refs: {},
});

export const recordOf = (event: SentEvent, index: number) => ({
  __ingest_ts: new Date(event.ingestedAt ?? DAY + index),
  project_id: BigInt(event.projectId),
  uuid: event.uuid,
  event: "click",
  distinct_id: event.distinctId,
  properties: event.properties ?? JSON.stringify({ secret: event.distinctId }),
  timestamp: microsOf(new Date(event.receivedAt)) + (event.micros ?? 0n),
  received_at: new Date(event.receivedAt),
  kind: "event",
  request_index: BigInt(index),
});

export const filesEverListed = (metadata: TableMetadata, resolver: Resolver) =>
  Effect.map(
    Effect.forEach(metadata.snapshots ?? [], (snapshot) =>
      liveFiles(
        { ...metadata, "current-snapshot-id": snapshot["snapshot-id"] },
        resolver,
      ),
    ),
    (found) => new Set(found.flat().map((file) => file.file_path)),
  );

export const eventLake = () => {
  const files = new Map<string, StoredBytes>();
  let metadata = emptyTable();
  let calls = 0;
  let cut: { readonly at: number; readonly when: Cut } | undefined;
  let beforeCommit: Effect.Effect<void> = Effect.void;
  let falseConflict: "fresh" | "stale" | undefined;
  let staleLoad: TableMetadata | undefined;
  let beforeRead: Effect.Effect<void> = Effect.void;
  let beforeUploaded: Effect.Effect<void> = Effect.void;
  let beforeList: Effect.Effect<void> = Effect.void;
  let merging: EventLake["merging"] = Effect.undefined;
  let damage: ((bytes: Uint8Array) => void) | undefined;
  const store = (key: string, value: Uint8Array, uploaded = new Date()) => {
    files.set(key, { bytes: new Uint8Array(value), uploaded });
  };
  const bucket: WritableBucket = {
    head: (key) => {
      const file = files.get(key);
      return Promise.resolve(
        file === undefined ? null : { size: file.bytes.byteLength },
      );
    },
    get: (key, { range }) => {
      const bytes = files
        .get(key)
        ?.bytes.slice(range.offset, range.offset + range.length);
      return Promise.resolve(
        bytes === undefined
          ? null
          : { arrayBuffer: () => Promise.resolve(bytes.buffer) },
      );
    },
    put: (key, value) => {
      store(key, value);
      return Promise.resolve();
    },
  };
  const resolver = writableResolver(bucket, BUCKET);
  const keyIn = (path: string) => path.replace(`s3://${BUCKET}/`, "");
  const cloudflare: Resolver = {
    ...resolver,
    writer: (path) => {
      const writer = new ByteWriter();
      return Object.assign(writer, {
        finish: () => {
          const bytes = withDateDays(writer.getBytes());
          store(keyIn(path), bytes);
          writer.offset = bytes.length;
        },
      });
    },
  };
  const land = ({ requirements, updates }: TableCommit) =>
    Effect.try({
      try: () => {
        checkRequirements(metadata, requirements);
        metadata = applyUpdates(metadata, updates);
      },
      catch: (cause) => new CommitConflict({ cause }),
    });
  const counted = <Value, Failure>(work: Effect.Effect<Value, Failure>) =>
    Effect.suspend(() => {
      calls += 1;
      const now = cut?.at === calls ? cut.when : undefined;
      const stopped = Effect.fail(new LakeTableError({ message: "cut" }));
      if (now === "before") {
        return stopped;
      }
      return now === "after" ? Effect.andThen(work, stopped) : work;
    });
  const lake: EventLake = {
    resolver,
    load: counted(
      Effect.sync(() => {
        const answer = staleLoad ?? metadata;
        staleLoad = undefined;
        return answer;
      }),
    ),
    expiration: Effect.undefined,
    merging: Effect.suspend(() => merging),
    commit: (staged) =>
      counted(
        Effect.suspend(() => {
          const first = beforeCommit;
          beforeCommit = Effect.void;
          const landed = Effect.andThen(first, land(staged));
          const refused = falseConflict;
          falseConflict = undefined;
          staleLoad = refused === "stale" ? metadata : undefined;
          return refused === undefined
            ? landed
            : Effect.andThen(
                landed,
                Effect.fail(new CommitConflict({ cause: "409" })),
              );
        }),
      ),
    read: (path, offset, length) =>
      Effect.gen(function* () {
        const first = beforeRead;
        beforeRead = Effect.void;
        yield* first;
        const bytes = files
          .get(keyIn(path))
          ?.bytes.slice(offset, offset + length);
        return yield* bytes === undefined
          ? Effect.fail(new LakeTableError({ message: `${path} is gone` }))
          : Effect.succeed(bytes.buffer);
      }),
    upload: (path) =>
      counted(
        Effect.sync(() => {
          const parts: Uint8Array[] = [];
          return {
            part: (bytes: Uint8Array) =>
              counted(
                Effect.sync(() => {
                  parts.push(bytes);
                }),
              ),
            complete: counted(
              Effect.gen(function* () {
                const first = beforeUploaded;
                beforeUploaded = Effect.void;
                yield* first;
                const bytes = new Uint8Array(Buffer.concat(parts));
                damage?.(bytes);
                damage = undefined;
                store(keyIn(path), bytes);
              }),
            ),
            abort: Effect.void,
          };
        }),
      ),
    fileAt: (path) =>
      counted(
        Effect.sync(() => {
          const file = files.get(keyIn(path));
          return file === undefined
            ? undefined
            : { path, size: file.bytes.byteLength, uploaded: file.uploaded };
        }),
      ),
    remove: (path) =>
      counted(
        Effect.sync(() => {
          files.delete(keyIn(path));
        }),
      ),
    list: (folder) =>
      counted(
        Effect.gen(function* () {
          const first = beforeList;
          beforeList = Effect.void;
          yield* first;
          return [...files]
            .filter(([key]) => key.startsWith(keyIn(folder)))
            .map(([key, { bytes, uploaded }]) => ({
              path: `s3://${BUCKET}/${key}`,
              size: bytes.byteLength,
              uploaded,
            }));
        }),
      ),
  };
  const rowsAt = (paths: readonly string[], since = new Date(0)) =>
    Effect.promise(async () => {
      const rows = await Promise.all(
        paths.map(async (path) =>
          parquetReadObjects({
            file: new Uint8Array(files.get(keyIn(path))?.bytes ?? []).buffer,
            compressors,
          }),
        ),
      );
      return rows
        .flat()
        .filter((row) => row["__ingest_ts"] >= since)
        .map((row) => String(row["uuid"]));
    });
  const live = Effect.map(
    Effect.orDie(Effect.suspend(() => liveFiles(metadata, resolver))),
    (found) => found.filter((file) => file.content === 0),
  );
  const startMerge = Effect.suspend(() =>
    Effect.promise(() =>
      icebergStageRewrite({
        tableUrl: metadata.location,
        metadata,
        resolver: cloudflare,
      }),
    ),
  ).pipe(Effect.map(land));
  return {
    lake,
    cloudflare,
    live,
    metadata: () => metadata,
    append: (events: readonly SentEvent[]) =>
      Effect.promise(() =>
        icebergStageAppend({
          tableUrl: metadata.location,
          metadata,
          records: events.map((event, index) => recordOf(event, index)),
          resolver: cloudflare,
        }),
      ).pipe(Effect.flatMap(land), Effect.orDie),
    startMerge,
    merge: Effect.flatten(startMerge).pipe(Effect.orDie),
    uuids: Effect.flatMap(live, (found) =>
      rowsAt(found.map((file) => file.file_path)),
    ).pipe(Effect.map((found) => found.toSorted())),
    uuidsSince: (ingested: string) =>
      Effect.gen(function* () {
        const since = new Date(ingested);
        const filter = { __ingest_ts: { $gte: since } };
        const manifests = yield* Effect.promise(() =>
          icebergManifests({ metadata, resolver, filter }),
        );
        const paths = manifests
          .flatMap(({ entries }) => entries)
          .filter(
            (entry) =>
              entry.status !== 2 &&
              partitionMightMatch(filter, entry, EVENTS_SCHEMA, metadata),
          )
          .map((entry) => entry.data_file.file_path);
        return (yield* rowsAt(paths, since)).toSorted();
      }),
    expire: Effect.gen(function* () {
      const current = metadata["current-snapshot-id"];
      const listed = yield* Effect.orDie(filesEverListed(metadata, resolver));
      metadata = {
        ...metadata,
        snapshots: (metadata.snapshots ?? []).filter(
          (snapshot) => String(snapshot["snapshot-id"]) === String(current),
        ),
        "snapshot-log": (metadata["snapshot-log"] ?? []).filter(
          (entry) => String(entry["snapshot-id"]) === String(current),
        ),
      };
      const kept = new Set((yield* live).map((file) => keyIn(file.file_path)));
      for (const key of files.keys()) {
        if (listed.has(`s3://${BUCKET}/${key}`) && !kept.has(key)) {
          files.delete(key);
        }
      }
    }),
    holding: (text: string) =>
      [...files]
        .filter(([, { bytes }]) =>
          Buffer.from(bytes).includes(Buffer.from(text)),
        )
        .map(([key]) => key),
    beforeNextCommit: (work: Effect.Effect<void>) => {
      beforeCommit = work;
    },
    refuseNextCommitAfterLanding: (reload: "fresh" | "stale") => {
      falseConflict = reload;
    },
    answerMerging: (answer: EventLake["merging"]) => {
      merging = answer;
    },
    beforeNextRead: (work: Effect.Effect<void>) => {
      beforeRead = work;
    },
    beforeNextUploaded: (work: Effect.Effect<void>) => {
      beforeUploaded = work;
    },
    beforeNextList: (work: Effect.Effect<void>) => {
      beforeList = work;
    },
    remove: (path: string) => files.delete(keyIn(path)),
    store,
    answerNextLoadWith: (answer: TableMetadata) => {
      staleLoad = answer;
    },
    change: (update: (metadata: TableMetadata) => TableMetadata) => {
      metadata = update(metadata);
    },
    uploadedAt: (path: string, uploaded: Date) => {
      const file = files.get(keyIn(path));
      if (file !== undefined) {
        file.uploaded = uploaded;
      }
    },
    paths: () => [...files.keys()],
    files,
    damageNextUpload: (change: (bytes: Uint8Array) => void) => {
      damage = change;
    },
    cutAt: (at: number, when: Cut) => {
      calls = 0;
      cut = { at, when };
    },
    calls: () => calls,
  };
};
