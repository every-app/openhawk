import { Effect } from "effect";

import type { D1Binding } from "../../db/d1.ts";

// Conservative 10 GB decimal limit so warnings fire before Cloudflare's ceiling.
export const D1_MAX_BYTES = 10_000_000_000;
const D1_WARN_RATIO = 0.8;
const D1_CRITICAL_RATIO = 0.95;

type D1SizeLevel = "ok" | "warning" | "critical";

export interface D1SizeReport {
  readonly level: D1SizeLevel;
  readonly bytes: number;
  readonly limitBytes: number;
  readonly usedPercent: number;
  readonly remainingBytes: number;
}

export interface D1SizeReader {
  readonly prepare: (query: string) => {
    readonly run: () => Promise<{ readonly meta: Record<string, unknown> }>;
    readonly first: () => Promise<Record<string, unknown> | null>;
  };
}

const levelOf = (ratio: number): D1SizeLevel => {
  if (ratio >= D1_CRITICAL_RATIO) {
    return "critical";
  }
  if (ratio >= D1_WARN_RATIO) {
    return "warning";
  }
  return "ok";
};

export const classifyD1Size = (
  bytes: number,
  limitBytes: number = D1_MAX_BYTES,
): D1SizeReport => {
  const ratio = limitBytes > 0 ? bytes / limitBytes : 0;
  return {
    level: levelOf(ratio),
    bytes,
    limitBytes,
    usedPercent: Math.round(ratio * 1000) / 10,
    remainingBytes: Math.max(0, limitBytes - bytes),
  };
};

const readNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;

const readPragma = (db: D1SizeReader, name: "page_count" | "page_size") =>
  Effect.tryPromise(() => db.prepare(`PRAGMA ${name}`).first()).pipe(
    Effect.map((row) => (row === null ? null : readNumber(row[name]))),
  );

export const readD1SizeBytes = (db: D1SizeReader) =>
  Effect.gen(function* () {
    const ping = yield* Effect.tryPromise(() => db.prepare("select 1").run());
    const metaSize = readNumber(ping.meta["size_after"]);
    if (metaSize !== null && metaSize > 0) {
      return metaSize;
    }
    const [pageCount, pageSize] = yield* Effect.all([
      readPragma(db, "page_count"),
      readPragma(db, "page_size"),
    ]);
    return pageCount !== null && pageSize !== null
      ? pageCount * pageSize
      : null;
  });

export const checkD1Size = (
  db: D1Binding | D1SizeReader,
  limitBytes: number = D1_MAX_BYTES,
) =>
  readD1SizeBytes(db).pipe(
    Effect.flatMap((bytes) => {
      if (bytes === null) {
        return Effect.succeed(null);
      }
      const report = classifyD1Size(bytes, limitBytes);
      if (report.level === "critical") {
        return Effect.logError(
          "D1 database almost full; people, errors, replays and the default dashboard stop updating at 10 GB. Delete a project you don't need.",
          report,
        ).pipe(Effect.as(report));
      }
      if (report.level === "warning") {
        return Effect.logWarning(
          "D1 database nearing 10 GB limit; consider deleting unused projects or moving to PlanetScale.",
          report,
        ).pipe(Effect.as(report));
      }
      return Effect.succeed(report);
    }),
    Effect.catch((error) =>
      Effect.logWarning("D1 database size check failed", { error }).pipe(
        Effect.as(null),
      ),
    ),
  );
