import { Effect } from "effect";

const MAX_BYTES = 10_000_000_000;

interface SizedDatabase {
  readonly prepare: (query: string) => {
    readonly run: () => Promise<{
      readonly meta: { readonly size_after?: unknown };
    }>;
  };
}

export const warnWhenNearlyFull = (database: SizedDatabase) =>
  Effect.gen(function* () {
    const { meta } = yield* Effect.tryPromise(() =>
      database.prepare("select 1").run(),
    );
    const used = Math.floor((Number(meta.size_after) / MAX_BYTES) * 100);
    if (used >= 95) {
      yield* Effect.logError(
        `the D1 database is ${used}% full: at 10 GB, people, errors, replays and the default dashboard stop updating`,
      );
    } else if (used >= 80) {
      yield* Effect.logWarning(`the D1 database is ${used}% full`);
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("couldn't read the D1 database's size", error),
    ),
  );
