import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { tableReferences } from "../../testing/table-references.ts";
import { compiled, rejection, sqlOf, withScope } from "./testing.ts";

beforeAll(() => loadParser());

const TAGS = `
  SELECT replaceAll(arrayJoin(JSONExtractArrayRaw(tags)), '"', '') AS tag, count() AS wishlists
  FROM (SELECT distinct_id, ifNull(argMax(toString(properties.tags), timestamp), '[]') AS tags
        FROM events WHERE event = 'wishlist saved' GROUP BY distinct_id) AS s
  GROUP BY tag ORDER BY wishlists DESC LIMIT 15`;

describe("arrayJoin", () => {
  it("cross joins a 1..100 series, tens x units, and keeps k up to the array's length", () => {
    const result = compiled(TAGS);
    expect(result.sql).toContain(
      `CROSS JOIN (SELECT ((("tens"."d" * 10) + "units"."d") + 1) AS "k" FROM ((SELECT 0 AS "d") UNION ALL (SELECT 1 AS "d") UNION ALL`,
    );
    expect(result.sql).toContain(
      `UNION ALL (SELECT 9 AS "d")) AS "units") AS "t3"`,
    );
    expect(result.sql.match(/UNION ALL/gu)).toHaveLength(18);
    expect(result.sql).toContain(
      `("t3"."k" <= (CASE WHEN (cardinality(json_get_array("t2"."c1")) > 100) THEN CAST(concat('HawkQL arrayJoin() takes arrays of at most 100 elements; this query reads a longer one', substr(concat('.', CAST(cardinality(json_get_array("t2"."c1")) AS VARCHAR)), 1, 1)) AS BIGINT) ELSE cardinality(json_get_array("t2"."c1")) END))`,
    );
    expect(result.sql).toContain(
      `replace(((CASE WHEN ("t2"."c1" IS NOT NULL) THEN json_get_array("t2"."c1") END)["t3"."k"]), '"', '') AS "oc0"`,
    );
    expect(tableReferences(result.sql, "openhawk_scoped_events")).toBe(1);
    expect(checkLakeQuery(withScope(result.sql))).toBeUndefined();
  });

  it("groups and filters by the element, before aggregation, as ClickHouse does", () => {
    const sql = sqlOf(
      "select arrayJoin(JSONExtractArrayRaw(properties, 'tags')) as tag, count() from events where tag != '\"x\"' group by tag",
    );
    expect(sql).toContain(
      `GROUP BY ((CASE WHEN ("t1"."properties" IS NOT NULL) THEN json_get_array("t1"."properties", 'tags') END)["t2"."k"])`,
    );
    expect(sql).toMatch(/WHERE \(\(.*'"x"'\) AND \("t2"\."k" <= /u);
  });

  it("keeps the hidden project columns of the events side only", () => {
    const sql = sqlOf(
      "select arrayJoin(JSONExtractArrayRaw(toString(properties.a))) from events",
    );
    expect(sql).toContain(`"t1"."project_id" AS "_p0"`);
    expect(sql).not.toContain(`"t2"."_p0"`);
  });

  it("refuses a constant array: its overflow guard would fail at plan time", () => {
    expect(
      rejection(`select arrayJoin(JSONExtractArrayRaw('["a","b"]'))`),
    ).toBe("constant_guard");
  });

  it.each([
    ["select arrayJoin(properties) from events", "unsupported_syntax"],
    [
      "select arrayJoin(JSONExtractArrayRaw(argMax(toString(properties.a), timestamp))) from events",
      "unsupported_syntax",
    ],
    [
      "select arrayJoin(JSONExtractArrayRaw(properties, 'a')), arrayJoin(JSONExtractArrayRaw(properties, 'b')) from events",
      "unsupported_syntax",
    ],
    [
      "select arrayJoin(JSONExtractArrayRaw(properties, event)) from events",
      "unsupported_syntax",
    ],
    ["select JSONExtractArrayRaw(properties) from events", "unknown_function"],
    [
      "select arrayJoin(JSONExtractArrayRaw(count())) from events",
      "type_mismatch",
    ],
  ])("%s → %s", (query, code) => {
    expect(rejection(query)).toBe(code);
  });

  it("shares one series between repeats of the same arrayJoin", () => {
    const sql = sqlOf(
      "select arrayJoin(JSONExtractArrayRaw(properties, 'a')) as x, upper(arrayJoin(JSONExtractArrayRaw(properties, 'a'))) from events",
    );
    expect(sql.match(/UNION ALL/gu)).toHaveLength(18);
  });

  it("treats arrays written two ways that print the same as one arrayJoin", () => {
    const sql = sqlOf(
      "select arrayJoin(JSONExtractArrayRaw(if(timestamp > now() - interval 1 week, properties.a, properties.b))) as x, arrayJoin(JSONExtractArrayRaw(if(timestamp > now() - interval 7 day, properties.a, properties.b))) as y from events",
    );
    expect(sql.match(/UNION ALL/gu)).toHaveLength(18);
  });

  it("unnests array literals using their compile-time length without an overflow guard", () => {
    const result = compiled(
      "select arrayJoin([toString(toDate(timestamp)), '__total__']) as period, count() from events group by period",
    );
    expect(result.sql).toContain(`("t2"."k" <= 2)`);
    expect(result.sql).not.toContain("takes arrays of at most");
    expect(checkLakeQuery(withScope(result.sql))).toBeUndefined();
  });

  it("unnests dynamic array expressions with the length guard", () => {
    const result = compiled(
      "select arrayJoin(splitByChar(',', toString(properties.tags))) as tag, count() from events group by tag",
    );
    expect(result.sql).toContain("takes arrays of at most 100 elements");
    expect(checkLakeQuery(withScope(result.sql))).toBeUndefined();
  });

  it("refuses empty array literals, aggregates, and overly long literals", () => {
    expect(rejection("select arrayJoin([]) from events")).toBe("type_mismatch");
    expect(rejection("select arrayJoin(groupArray(event)) from events")).toBe(
      "unsupported_syntax",
    );
    const tooLong = Array.from({ length: 101 }, (_unused, index) =>
      String(index),
    ).join(",");
    expect(rejection(`select arrayJoin([${tooLong}]) from events`)).toBe(
      "unsupported_syntax",
    );
    expect(rejection(`select arrayJoin(splitByChar(',', '${tooLong}'))`)).toBe(
      "unsupported_syntax",
    );
  });
});
