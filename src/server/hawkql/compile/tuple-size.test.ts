import { describe, expect, it } from "@effect/vitest";

import { resultType } from "../result-types.ts";
import { compiled, rejection } from "./testing.ts";

const LEVELS = Array.from({ length: 30 }, (_unused, index) => index);

const ALIASES = `SELECT tuple(1) AS t0, ${LEVELS.map(
  (level) => `tuple(t${level}, t${level}) AS t${level + 1}`,
).join(", ")} FROM events`;

const ctes = (next: (from: string) => string) =>
  `WITH q0 AS (SELECT tuple(event) AS t FROM events), ${LEVELS.map(
    (level) => `q${level + 1} AS (${next(`q${level}`)})`,
  ).join(", ")} SELECT t FROM q30`;

const tuple = (count: number) =>
  `tuple(${Array.from({ length: count }, () => "event").join(", ")})`;

const threeTuples = (last: number) =>
  `SELECT tuple(${tuple(99)}, ${tuple(99)}, ${tuple(last)}) FROM events`;

const MILLISECONDS = 2000;

describe("tuples that grow with every level", () => {
  it.each([
    ["aliases", ALIASES],
    ["CTEs", ctes((from) => `SELECT tuple(t, t) AS t FROM ${from}`)],
    [
      "collected tuples",
      ctes((from) => `SELECT tuple(groupArray(t)) AS t FROM ${from}`),
    ],
    ["one value", ctes((from) => `SELECT tuple(t) AS t FROM ${from}`)],
  ])(
    "are refused when made from %s",
    (_name, query) => {
      expect(rejection(query)).toBe("too_complex");
    },
    MILLISECONDS,
  );

  it("can hold five levels", () => {
    const [column] = compiled(
      "SELECT tuple(tuple(tuple(tuple(tuple(event))))) FROM events",
    ).columns;
    expect(column && resultType(column.ty, "UTC")).toBe(
      "Tuple(Tuple(Tuple(Tuple(Tuple(String)))))",
    );
  });

  it("can't hold a sixth level, however it is made", () => {
    const five = "tuple(tuple(tuple(tuple(tuple(event)))))";
    const collected = `SELECT groupArray(${five}) FROM events`;
    expect(rejection(`SELECT tuple(${five}) FROM events`)).toBe("too_complex");
    expect(rejection(collected)).toBe("too_complex");
    expect(rejection(`${collected} UNION ALL ${collected}`)).toBe(
      "too_complex",
    );
  });

  it("can hold 200 values", () => {
    expect(compiled(threeTuples(2)).columns).toHaveLength(1);
    expect(rejection(threeTuples(3))).toBe("too_complex");
  });

  it("are refused when UNION ALL joins two into a wide one", () => {
    const wide = tuple(99);
    const half = `tuple(${wide}, ${wide})`;
    expect(
      rejection(
        `SELECT tuple(${half}, NULL) FROM events UNION ALL SELECT tuple(NULL, ${half}) FROM events`,
      ),
    ).toBe("too_complex");
  });

  it.each([
    ["SELECT", "SELECT ", " FROM q"],
    [
      "GROUP BY after a LEFT JOIN",
      "SELECT 1 FROM (SELECT 1 AS k) AS a LEFT JOIN (SELECT 2 AS k, t FROM q) AS b ON a.k = b.k GROUP BY ",
      "",
    ],
  ])(
    "are refused when %s repeats a wide one",
    (_name, before, after) => {
      const repeated = Array.from({ length: 9000 }, () => "t").join(",");
      expect(
        rejection(
          `WITH q AS (SELECT ${tuple(99)} AS t FROM events) ${before}${repeated}${after}`,
        ),
      ).toBe("too_complex");
    },
    MILLISECONDS,
  );
});
