import { describe, expect, it } from "@effect/vitest";
import { Effect, Logger } from "effect";

import { warnWhenNearlyFull } from "./d1-size.ts";

const levelsLogged = (run: () => Promise<{ meta: { size_after: number } }>) =>
  Effect.gen(function* () {
    const levels: string[] = [];
    const logger = Logger.make(({ logLevel }) => {
      levels.push(logLevel);
    });
    yield* warnWhenNearlyFull({ prepare: () => ({ run }) }).pipe(
      Effect.provide(Logger.layer([logger])),
    );
    return levels;
  });

describe("a D1 database that fills up", () => {
  it.effect.each([
    [7_999_999_999, []],
    [8_000_000_000, ["Warn"]],
    [9_499_999_999, ["Warn"]],
    [9_500_000_000, ["Error"]],
  ] as const)("at %d bytes logs %j", ([bytes, levels]) =>
    Effect.gen(function* () {
      const logged = yield* levelsLogged(() =>
        Promise.resolve({ meta: { size_after: bytes } }),
      );
      expect(logged).toEqual(levels);
    }),
  );

  it.effect("doesn't stop housekeeping when its size can't be read", () =>
    Effect.gen(function* () {
      const logged = yield* levelsLogged(() =>
        Promise.reject(new Error("D1 DB is overloaded")),
      );
      expect(logged).toEqual(["Warn"]);
    }),
  );
});
