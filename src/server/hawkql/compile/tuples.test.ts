import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { resultType } from "../result-types.ts";
import { compiled, rejection, sqlOf } from "./testing.ts";

beforeAll(() => loadParser());

const ISSUE_QUERY = `SELECT
  event,
  groupUniqArrayIf(tuple(event, toUnixTimestamp64Milli(timestamp)), event = 'step_viewed') AS interactions
FROM events
GROUP BY event`;

describe("tuple()", () => {
  it("compiles the query of issue 9 to SQL that the lake check accepts", () => {
    const { sql } = compiled(ISSUE_QUERY);
    expect(sql).toMatchInlineSnapshot(
      `"SELECT "t1"."event" AS "c0", coalesce(array_agg(DISTINCT (CASE WHEN ("t1"."event" = 'step_viewed') THEN concat(coalesce(encode("t1"."event", 'hex'), '~'), ':', coalesce(CAST((CAST(round((date_part('epoch', "t1"."timestamp") * 1000000.0)) AS BIGINT) / 1000) AS VARCHAR), '~')) END)) FILTER (WHERE ((CASE WHEN ("t1"."event" = 'step_viewed') THEN concat(coalesce(encode("t1"."event", 'hex'), '~'), ':', coalesce(CAST((CAST(round((date_part('epoch', "t1"."timestamp") * 1000000.0)) AS BIGINT) / 1000) AS VARCHAR), '~')) END) IS NOT NULL)), make_array()) AS "c1", min("t1"."project_id") AS "_p0", max("t1"."project_id") AS "_p1", coalesce(sum(1), 0) AS "_n" FROM "openhawk_scoped_events" AS "t1" GROUP BY "t1"."event" LIMIT 101"`,
    );
    expect(checkLakeQuery(sql, "compiled")).toBeUndefined();
  });

  it.each([
    "SELECT tuple(if(event = 'a', ['x'], NULL)) FROM events",
    "SELECT tuple(groupArray(event)) FROM events",
    "SELECT tuple(max(NULL), 1) FROM events",
    "SELECT (SELECT tuple(max(NULL), 1) FROM events WHERE false)",
  ])("compiles %s to SQL that the lake check accepts", (query) => {
    expect(checkLakeQuery(sqlOf(query), "compiled")).toBeUndefined();
  });

  it.each([
    ["tuple(event, 1)", "Tuple(String, Int64)"],
    [
      "tuple(properties.a, toFloat(properties.n), event = 'x', NULL)",
      "Tuple(Nullable(String), Nullable(Float64), UInt8, Nullable(Nothing))",
    ],
    ["tuple(tuple(event), 'a')", "Tuple(Tuple(String), String)"],
    [
      "groupArray(tuple(timestamp, uuid))",
      "Array(Tuple(DateTime64(6, 'Asia/Kolkata'), UUID))",
    ],
  ])("the type of %s is %s", (written, name) => {
    const timezone = "Asia/Kolkata";
    const [column] = compiled(`SELECT ${written} FROM events`, {
      timezone,
    }).columns;
    expect(column && resultType(column.ty, timezone)).toBe(name);
  });

  it.each([
    [
      "SELECT tuple('a') FROM events UNION ALL SELECT NULL FROM events",
      "Nullable(Tuple(String))",
    ],
    [
      "SELECT NULL FROM events UNION ALL SELECT tuple('a') FROM events",
      "Nullable(Tuple(String))",
    ],
    ["SELECT (SELECT tuple('a'))", "Nullable(Tuple(String))"],
    [
      "SELECT groupArray(t) FROM (SELECT tuple('a') AS t FROM events UNION ALL SELECT NULL AS t FROM events)",
      "Array(Tuple(String))",
    ],
    [
      "SELECT t FROM (SELECT tuple(event) AS t FROM events) GROUP BY t",
      "Tuple(String)",
    ],
    [
      "WITH q AS (SELECT tuple(event) AS t FROM events) SELECT t FROM q",
      "Tuple(String)",
    ],
    [
      "SELECT b.t FROM (SELECT 1 AS k) AS a LEFT JOIN (SELECT 2 AS k, tuple(event) AS t FROM events) AS b ON a.k = b.k",
      "Tuple(String)",
    ],
  ])("the type of %s says if the tuple can be NULL", (query, name) => {
    const [column] = compiled(query).columns;
    expect(column && resultType(column.ty, "UTC")).toBe(name);
  });

  it("names its column as PostHog does", () => {
    const [column] = compiled("SELECT tuple(event, 1) FROM events").columns;
    expect(column?.printed).toBe("tuple(event, 1)");
  });

  it("packs a result past 10,000 rows", () => {
    expect(
      compiled(
        "SELECT tuple(event, 1), [event] FROM events LIMIT 20000",
      ).pack?.columns.map(({ base }) => base),
    ).toEqual(["string", "array"]);
  });
});

describe("tuples are refused where HawkQL can't match ClickHouse", () => {
  it.each([
    "tuple(event, 1) = tuple(event, 1)",
    "tuple(event, 1) != tuple(event, 1)",
    "tuple(event, 1) < tuple(event, 2)",
    "tuple(event, 1) BETWEEN tuple('a', 1) AND tuple('b', 1)",
    "tuple(event, 1) IN (('a', 1))",
    "event IN (tuple('a', 1), 'b')",
    "tuple(event, 1) IS NULL",
    "isNull(tuple(event, 1))",
    "tuple(event, 1) + 1",
    "tuple(event, 1) || 'a'",
    "NOT tuple(event, 1)",
    "tuple(event, 1) AND true",
    "tuple(event, 1)[1]",
    "groupArray(tuple(event, 1))[1]",
    "[tuple(event, 1)]",
    "min(tuple(event, 1))",
    "max(tuple(event, 1))",
    "any(tuple(event, 1))",
    "argMax(tuple(event, 1), timestamp)",
    "argMax(event, tuple(timestamp, 1))",
    "uniq(tuple(event, 1))",
    "count(DISTINCT tuple(event, 1))",
    "arraySort(groupArray(tuple(event, 1)))",
    "arrayReverseSort(groupArray(tuple(event, 1)))",
    "arrayStringConcat(groupArray(tuple(event, 1)))",
    "has(groupArray(tuple(event, 1)), tuple('a', 1))",
    "indexOf(groupArray(tuple(event, 1)), tuple('a', 1))",
    "groupArrayIf(event, tuple(event, 1))",
    "toString(tuple(event, 1))",
    "CAST(tuple(event, 1) AS String)",
    "length(tuple(event, 1))",
    "if(event = 'a', tuple(event, 1), tuple(event, 2))",
    "CASE tuple(event, 1) WHEN tuple('a', 1) THEN 1 END",
    "row_number() OVER (ORDER BY tuple(event, 1))",
    "arrayJoin(groupArray(tuple(event, 1)))",
    "(event, 1)",
  ])("%s", (written) => {
    const query = `SELECT ${written} FROM events`;
    expect(() => compiled(query)).toThrow(/tuple|arrayJoin/iu);
    expect(rejection(query)).toMatch(/^(?:unsupported_syntax|type_mismatch)$/u);
  });

  it.each([
    "SELECT event FROM events ORDER BY tuple(event, 1)",
    "SELECT tuple(event, 1) AS pair FROM events ORDER BY pair",
    "SELECT tuple(event, 1) FROM events ORDER BY 1",
    "SELECT groupArray(tuple(event, 1)) AS pairs FROM events ORDER BY pairs",
    "SELECT tuple(1) AS a FROM events UNION ALL SELECT tuple(2) AS a FROM events ORDER BY a",
    "SELECT event FROM events WHERE tuple(event, 1)",
    "SELECT event FROM events GROUP BY event HAVING tuple(event, 1)",
    "SELECT event FROM events WHERE event IN (SELECT tuple(event) FROM events)",
    "SELECT arrayJoin(pairs) FROM (SELECT groupArray(tuple(event, 1)) AS pairs FROM events)",
    "SELECT tuple(event, 1) FROM events UNION ALL SELECT tuple(1, event) FROM events",
    "SELECT tuple(event, 1) FROM events UNION ALL SELECT tuple(event, 1.5) FROM events",
    "SELECT tuple(event, 1) FROM events UNION ALL SELECT tuple(event) FROM events",
    "SELECT tuple(event) FROM events UNION ALL SELECT event FROM events",
    "SELECT groupArray(tuple(1)) FROM events UNION ALL SELECT groupArray(tuple('a')) FROM events",
    "SELECT tuple(event, 1).1 FROM events",
    "SELECT pair.1 FROM (SELECT tuple(event, 1) AS pair FROM events)",
    "SELECT tupleElement(tuple(event, 1), 1) FROM events",
    "SELECT tuple() FROM events",
    "SELECT tuple(person_id) FROM events",
    "SELECT tuple(groupArray(1)) FROM events",
    "SELECT tuple(INTERVAL 1 DAY) FROM events",
  ])("%s", (query) => {
    expect(() => sqlOf(query)).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });
});
