import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { inTimezone } from "../hawkql/result-times.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record, values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const TIMEZONE = "America/New_York";

const EVENTS = [
  record(1, { size: 2, paid: true }, { event: "step_viewed" }),
  record(2, {}, { event: "step_viewed", timestamp: "2026-12-15T11:00:01.5Z" }),
  record(3, { size: 3 }, { event: "step_viewed" }),
  record(4, { size: 0.5 }, { event: "other" }),
];

const listed = (value: unknown): unknown =>
  typeof value === "string" && value.startsWith("[")
    ? JSON.parse(value)
    : value;

const sorted = (pairs: unknown): readonly string[] =>
  Array.isArray(pairs)
    ? pairs.map((pair) => JSON.stringify(pair)).toSorted()
    : [];

describe.each([
  ["R2 SQL's stand-in", runOnStandIn],
  ["DuckDB", runInMemory],
] as const)("tuple() on %s", (_name, run) => {
  const answer = (query: string, events: readonly StreamRecord[] = EVENTS) =>
    Effect.gen(function* () {
      const { compiled, rows } = yield* run(query, events, {
        env: { timezone: TIMEZONE },
      });
      return inTimezone(
        (compiled.pack ?? compiled).columns.map(({ ty }) => ty),
        rows.map((row) => row.map((value) => listed(value))),
        TIMEZONE,
      );
    });

  it.effect("answers the query of issue 9", () =>
    Effect.gen(function* test() {
      const rows = yield* answer(
        "SELECT event, groupUniqArrayIf(tuple(event, toUnixTimestamp64Milli(timestamp)), event = 'step_viewed') AS interactions FROM events GROUP BY event ORDER BY event",
      );
      expect(rows.map(([event, pairs]) => [event, sorted(pairs)])).toEqual([
        ["other", []],
        [
          "step_viewed",
          ['["step_viewed",1797332400000]', '["step_viewed",1797332401500]'],
        ],
      ]);
    }),
  );

  it.effect.each([
    ["tuple(event)", ["step_viewed"]],
    ["tuple('', NULL, '~', ':')", ["", null, "~", ":"]],
    [
      "tuple(toInt(properties.size), toFloat(properties.size), properties.none)",
      [2, 2, null],
    ],
    [
      "tuple(event = 'step_viewed', event = 'x', true, toBool(0))",
      [1, 0, 1, false],
    ],
    [
      "tuple(timestamp, toDate(timestamp), toTimeZone(timestamp, 'UTC'))",
      ["2026-12-15T06:00:00-05:00", "2026-12-15", "2026-12-15T11:00:00Z"],
    ],
    ["tuple(tuple(event, 1), tuple(NULL))", [["step_viewed", 1], [null]]],
    ["tuple([event, 'a,b:~'], -1.5)", [["step_viewed", "a,b:~"], -1.5]],
    ["tuple(1e300, toInt('9007199254740993'))", [1e300, "9007199254740993"]],
  ] as const)("selects %s", ([written, expected]) =>
    Effect.gen(function* test() {
      for (const query of [
        `SELECT ${written} FROM events ORDER BY uuid LIMIT 1`,
        `SELECT t FROM (SELECT ${written} AS t, uuid FROM events) ORDER BY uuid LIMIT 1`,
      ]) {
        expect(yield* answer(query)).toEqual([[expected]]);
      }
    }),
  );

  it.effect("collects tuples in order, keeping nulls inside them", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT groupArray(tuple(id, size)), groupArray(2)(tuple(id)), length(groupArray(tuple(id))), tuple(count(), groupArray(tuple(id))) FROM (SELECT distinct_id AS id, toFloat(properties.size) AS size FROM events ORDER BY uuid)",
        ),
      ).toEqual([
        [
          [
            ["d1", 2],
            ["d2", null],
            ["d3", 3],
            ["d4", 0.5],
          ],
          [["d1"], ["d2"]],
          4,
          [4, [["d1"], ["d2"], ["d3"], ["d4"]]],
        ],
      ]);
    }),
  );

  it.effect("keeps one of each tuple, whatever its text holds", () =>
    Effect.gen(function* test() {
      const texts = [
        "a:b",
        "a,b",
        `it's "quoted"`,
        "~",
        "",
        "7e",
        "Zo\u00EB \u{1F600}\n\\",
        "\u{E000}\u{E001}",
        null,
      ];
      const [row] = yield* answer(
        "SELECT groupUniqArray(tuple(nullIf(event, 'none'), 'b')), groupUniqArray(tuple('b', nullIf(event, 'none'))) FROM events",
        [...texts, ...texts].map((text, index) =>
          record(index + 1, {}, { event: text ?? "none" }),
        ),
      );
      expect(sorted(row?.[0])).toEqual(
        sorted(texts.map((text) => [text, "b"])),
      );
      expect(sorted(row?.[1])).toEqual(
        sorted(texts.map((text) => ["b", text])),
      );
    }),
  );

  it.effect("tells a null array from an empty one", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT tuple(if(false, ['x'], NULL)), tuple(groupArrayIf(event, false)) FROM events",
        ),
      ).toEqual([[[null], [[]]]]);
      const [row] = yield* answer(
        "SELECT groupUniqArray(tuple(list)) FROM (SELECT if(event = 'other', groupArrayIf(event, false), NULL) AS list FROM events GROUP BY event)",
      );
      expect(sorted(row?.[0])).toEqual(["[[]]", "[null]"]);
      expect(
        yield* answer(
          "SELECT tuple(b.list) FROM (SELECT 1 AS k) AS a LEFT JOIN (SELECT 2 AS k, groupArray(event) AS list FROM events) AS b ON a.k = b.k",
        ),
      ).toEqual([[[[]]]]);
    }),
  );

  it.effect("keeps the one row of an aggregate over NULL", () =>
    Effect.gen(function* test() {
      for (const query of [
        "SELECT (SELECT tuple(max(NULL), 1) FROM events WHERE false)",
        "SELECT tuple(max(NULL), 1) FROM events WHERE event = 'none'",
      ]) {
        expect(yield* answer(query)).toEqual([[[null, 1]]]);
      }
    }),
  );

  it.effect("counts each tuple of a property once, with nulls", () =>
    Effect.gen(function* test() {
      const texts = ["a:b", "a,b", `it's "quoted"`, "~", "", "Zo\u00EB", null];
      expect(
        yield* answer(
          "SELECT length(groupUniqArray(tuple(properties.x, 'b'))) FROM events",
          values("x", [...texts, ...texts]),
        ),
      ).toEqual([[texts.length]]);
    }),
  );

  it.effect("tells apart tuples whose texts would join to the same text", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT length(groupUniqArray(tuple(properties.one, properties.two))) FROM events",
          [
            record(1, { one: "x:y", two: "z" }),
            record(2, { one: "x", two: "y:z" }),
            record(3, { one: "x:y", two: "z" }),
            record(4, { one: "x" }),
            record(5, { two: "x" }),
          ],
        ),
      ).toEqual([[4]]);
    }),
  );

  it.effect("groups by a tuple and selects distinct tuples", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT tuple(event, 1) AS t, count() AS total FROM events GROUP BY t ORDER BY total",
        ),
      ).toEqual([
        [["other", 1], 1],
        [["step_viewed", 1], 3],
      ]);
      expect(
        yield* answer(
          "SELECT DISTINCT tuple(event) FROM events WHERE event = 'step_viewed'",
        ),
      ).toEqual([[["step_viewed"]]]);
    }),
  );

  it.effect("joins tuples of one shape with UNION ALL", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT tuple('a', NULL) AS t, 1 AS k FROM events WHERE event = 'other' UNION ALL SELECT tuple('b', 2) AS t, 2 AS k FROM events WHERE event = 'other' ORDER BY k",
        ),
      ).toEqual([
        [["a", null], 1],
        [["b", 2], 2],
      ]);
    }),
  );

  it.effect("keeps a missing list missing after UNION ALL", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT tuple(a) FROM (SELECT ['x'] AS a, 1 AS k UNION ALL SELECT if(false, ['x'], NULL) AS a, 2 AS k UNION ALL SELECT [] AS a, 3 AS k) ORDER BY k",
        ),
      ).toEqual([[[["x"]]], [[null]], [[[]]]]);
    }),
  );

  it.effect("counts the empty list of a row without a match", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT count(length(b.tags)) FROM (SELECT 1 AS k) AS a LEFT JOIN (SELECT 2 AS k, ['x'] AS tags UNION ALL SELECT 3 AS k, if(false, ['x'], NULL) AS tags) AS b ON a.k = b.k",
        ),
      ).toEqual([[1]]);
    }),
  );

  it.effect("gives a row without a match in a LEFT JOIN empty values", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT b.t, b.l FROM (SELECT 1 AS k) AS a LEFT JOIN (SELECT 2 AS k, tuple('a', 1, NULL, ['x'], true, tuple(1.5), if(false, ['x'], NULL)) AS t, groupArray(tuple(event)) AS l FROM events GROUP BY event) AS b ON a.k = b.k",
        ),
      ).toEqual([[["", 0, null, [], 0, [0], null], []]]);
    }),
  );

  it.effect("reads tuples from a result past 10,000 rows", () =>
    Effect.gen(function* test() {
      expect(
        yield* answer(
          "SELECT distinct_id, tuple(event, properties.none, 1), groupArray(tuple(event, 'a:b')) FROM events WHERE event = 'other' GROUP BY distinct_id, event, properties.none LIMIT 20000",
        ),
      ).toEqual([["d4", ["other", null, 1], [["other", "a:b"]]]]);
    }),
  );
});
