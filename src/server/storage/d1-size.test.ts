import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  D1_MAX_BYTES,
  checkD1Size,
  classifyD1Size,
  readD1SizeBytes,
} from "./d1-size.ts";
import type { D1SizeReader } from "./d1-size.ts";

const fakeD1 = ({
  sizeAfter,
  pageCount,
  pageSize,
  fail,
}: {
  readonly sizeAfter?: number | undefined;
  readonly pageCount?: number | undefined;
  readonly pageSize?: number | undefined;
  readonly fail?: boolean | undefined;
}): D1SizeReader => ({
  prepare: (query: string) => ({
    run: () => {
      if (fail === true) {
        return Promise.reject(new Error("d1 unavailable"));
      }
      return Promise.resolve({
        meta: sizeAfter === undefined ? {} : { size_after: sizeAfter },
      });
    },
    first: () => {
      if (fail === true) {
        return Promise.reject(new Error("d1 unavailable"));
      }
      if (query.includes("page_count")) {
        return Promise.resolve(
          pageCount === undefined ? null : { page_count: pageCount },
        );
      }
      if (query.includes("page_size")) {
        return Promise.resolve(
          pageSize === undefined ? null : { page_size: pageSize },
        );
      }
      return Promise.resolve(null);
    },
  }),
});

describe("d1 size warning", () => {
  it("classifies healthy, warning (80%) and critical (95%) usage", () => {
    expect(classifyD1Size(2_000_000_000)).toMatchObject({
      level: "ok",
      usedPercent: 20,
      remainingBytes: 8_000_000_000,
    });
    expect(classifyD1Size(8_000_000_000)).toMatchObject({
      level: "warning",
      usedPercent: 80,
      remainingBytes: 2_000_000_000,
    });
    expect(classifyD1Size(9_500_000_000)).toMatchObject({
      level: "critical",
      usedPercent: 95,
      remainingBytes: 500_000_000,
    });
    expect(classifyD1Size(D1_MAX_BYTES + 123)).toMatchObject({
      level: "critical",
      remainingBytes: 0,
    });
  });

  it.effect("prefers D1 meta.size_after when present", () =>
    Effect.gen(function* () {
      const bytes = yield* readD1SizeBytes(
        fakeD1({ sizeAfter: 8_500_000_000, pageCount: 1, pageSize: 4096 }),
      );
      expect(bytes).toBe(8_500_000_000);
    }),
  );

  it.effect(
    "falls back to PRAGMA page_count * page_size when meta.size_after is absent",
    () =>
      Effect.gen(function* () {
        const bytes = yield* readD1SizeBytes(
          fakeD1({ sizeAfter: 0, pageCount: 2500, pageSize: 4096 }),
        );
        expect(bytes).toBe(10_240_000);
      }),
  );

  it.effect(
    "returns warning/critical reports without failing on D1 errors",
    () =>
      Effect.gen(function* () {
        const warning = yield* checkD1Size(
          fakeD1({ sizeAfter: 8_200_000_000 }),
        );
        expect(warning?.level).toBe("warning");

        const critical = yield* checkD1Size(
          fakeD1({ sizeAfter: 9_700_000_000 }),
        );
        expect(critical?.level).toBe("critical");

        const failed = yield* checkD1Size(fakeD1({ fail: true }));
        expect(failed).toBeNull();
      }),
  );
});
