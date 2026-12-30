import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { at, record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

describe("arrayJoin over array expressions gives ClickHouse answers in both engines", () => {
  it.effect("unnests a literal array to compute daily and total rollups", () =>
    Effect.gen(function* test() {
      const events = [
        at(1, "2026-12-28T10:00:00.000000Z"),
        at(2, "2026-12-28T12:00:00.000000Z"),
        at(3, "2026-12-29T09:00:00.000000Z"),
      ];
      const query = `
        SELECT arrayJoin([toString(toDate(timestamp)), '__total__']) AS period, count() AS total
        FROM events
        GROUP BY period
        ORDER BY period ASC`;
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(query, events);
        expect(rows).toEqual([
          ["2026-12-28", 2],
          ["2026-12-29", 1],
          ["__total__", 3],
        ]);
      }
    }),
  );

  it.effect("unnests constant literal arrays without a FROM clause", () =>
    Effect.gen(function* test() {
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          "SELECT arrayJoin(['a', 'b', 'c']) AS item ORDER BY item ASC",
          [],
        );
        expect(rows).toEqual([["a"], ["b"], ["c"]]);

        const nums = yield* run(
          "SELECT arrayJoin([10, 20]) AS n ORDER BY n ASC",
          [],
        );
        expect(nums.rows).toEqual([[10], [20]]);

        const split = yield* run(
          "SELECT arrayJoin(splitByChar(',', 'red,,blue')) AS tag ORDER BY tag ASC",
          [],
        );
        expect(split.rows).toEqual([[""], ["blue"], ["red"]]);

        const empty = yield* run("SELECT arrayJoin(splitByChar(',', ''))", []);
        expect(empty.rows).toEqual([[""]]);
      }
    }),
  );

  it.effect("unnests splitByChar() and subquery arrays", () =>
    Effect.gen(function* test() {
      const events = [
        record(1, { tags: "red,blue" }, { event: "e" }),
        record(2, { tags: "blue" }, { event: "e" }),
      ];
      for (const run of [runOnStandIn, runInMemory]) {
        const splitResult = yield* run(
          "SELECT arrayJoin(splitByChar(',', toString(properties.tags))) AS tag, count() AS n FROM events GROUP BY tag ORDER BY tag ASC",
          events,
        );
        expect(splitResult.rows).toEqual([
          ["blue", 2],
          ["red", 1],
        ]);

        const subResult = yield* run(
          "SELECT arrayJoin(tags) AS tag, count() AS n FROM (SELECT distinct_id, groupUniqArray(event) AS tags FROM events GROUP BY distinct_id) GROUP BY tag ORDER BY tag ASC",
          events,
        );
        expect(subResult.rows).toEqual([["e", 2]]);
      }
    }),
  );

  it.effect("filters by the element with IN", () =>
    Effect.gen(function* test() {
      const events = [record(1, {}, { event: "e" })];
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          "SELECT count() FROM events WHERE arrayJoin(['a', 'b']) IN ('a', 'c')",
          events,
        );
        expect(rows).toEqual([[1]]);
      }
    }),
  );

  it.effect("never counts a number that isn't one", () =>
    Effect.gen(function* test() {
      const events = [
        record(1, {}, { event: "ok" }),
        record(2, {}, { event: "other" }),
      ];
      for (const run of [runOnStandIn, runInMemory]) {
        const { rows } = yield* run(
          "SELECT count() FROM events WHERE arrayJoin(if(event = 'ok', [1/1], [0/0])) > 0",
          events,
        );
        expect(rows).toEqual([[1]]);
      }
    }),
  );
});
