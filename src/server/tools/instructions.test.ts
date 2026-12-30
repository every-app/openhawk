import { beforeAll, it, describe, expect } from "@effect/vitest";
import { listTools } from "@every-app/sdk/testing";
import { Effect } from "effect";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import { WRITE_CHECKS } from "../api/project-table.ts";
import { compiled } from "../hawkql/compile/testing.ts";
import { worker } from "../testing/tools.ts";
import { TOOL_INSTRUCTIONS } from "./index.ts";

beforeAll(() => loadParser());

const GATEWAY_SCHEMA_BYTES = 20 * 1024;
const GATEWAY_DESCRIPTION_LENGTH = 2048;
const GATEWAY_INSTRUCTIONS_LENGTH = 1024;

const describedAs = async (name: string) => {
  const catalog = await listTools(worker);
  return catalog.tools.find((tool) => tool.name === name)?.description ?? "";
};

describe("the catalog", () => {
  it.effect("keeps every input schema within the Gateway's 20 KB", () =>
    Effect.gen(function* test() {
      const catalog = yield* Effect.promise(() => listTools(worker));
      const oversized = catalog.tools
        .map((tool) => ({
          name: tool.name,
          bytes: new TextEncoder().encode(JSON.stringify(tool.inputSchema))
            .byteLength,
        }))
        .filter(({ bytes }) => bytes > GATEWAY_SCHEMA_BYTES);
      expect(oversized).toEqual([]);
    }),
  );

  it.effect(
    "still checks the fields project_settings_update describes loosely",
    () =>
      Effect.gen(function* test() {
        const timezone = WRITE_CHECKS["timezone"];
        const marketing = WRITE_CHECKS["marketing_analytics_config"];
        expect(timezone).toBeDefined();
        expect(marketing).toBeDefined();
        if (timezone === undefined || marketing === undefined) {
          return;
        }
        expect(yield* timezone("timezone", "Europe/London")).toBe(
          "Europe/London",
        );
        const refusals = [
          yield* Effect.flip(timezone("timezone", "Mars")),
          yield* Effect.flip(
            marketing("marketing_analytics_config", {
              conversion_goals: [{ kind: "EventsNode" }],
            }),
          ),
        ];
        expect(refusals.map((error) => error.status)).toEqual([400, 400]);
      }),
  );
});

it("fits what the Gateway passes on to clients", async () => {
  const catalog = await listTools(worker);
  expect(catalog.instructions).toBe(TOOL_INSTRUCTIONS);
  expect(TOOL_INSTRUCTIONS.length).toBeLessThanOrEqual(
    GATEWAY_INSTRUCTIONS_LENGTH,
  );
  expect(
    catalog.tools
      .filter((tool) => tool.description.length > GATEWAY_DESCRIPTION_LENGTH)
      .map((tool) => tool.name),
  ).toEqual([]);
});

it("describes the HawkQL events schema with examples it compiles", async () => {
  expect(await describedAs("execute_sql")).toContain(
    "uuid, event, distinct_id, properties, timestamp (event time), created_at (receipt time), $session_id, $window_id, elements_chain, elements_chain_href, person_id and $group_0 to $group_4",
  );
  for (const query of [
    "SELECT event, count() AS total FROM events WHERE timestamp > now() - INTERVAL 7 DAY GROUP BY event ORDER BY total DESC LIMIT 10",
    "SELECT properties.$current_url, properties.$set.email, properties['my-key'] FROM events WHERE timestamp > now() - INTERVAL 7 DAY",
    "SELECT count(DISTINCT person_id), uniq(distinct_id) FROM events WHERE timestamp > now() - INTERVAL 7 DAY",
    "SELECT toDate(timestamp) AS day, toStartOfHour(timestamp) AS hour, toStartOfWeek(timestamp), toStartOfMonth(timestamp), countIf(event = 'x'), sum(1), avg(1), min(timestamp), max(timestamp), argMax(event, timestamp), groupArray(tuple(event, timestamp)) FROM events WHERE timestamp > now() - INTERVAL 7 DAY GROUP BY day, hour, toStartOfDay(timestamp)",
    "SELECT if(event = 'a', 1, 0), multiIf(event = 'a', 1, 2), coalesce(event, ''), lower(event), concat(event, '!') FROM events WHERE timestamp > now() - INTERVAL 7 DAY",
    "SELECT created_at, $session_id, $window_id, $group_0 FROM events WHERE timestamp > now() - INTERVAL 7 DAY",
  ]) {
    expect(
      checkLakeQuery(compiled(query, { tier: "model" }).sql, "compiled"),
    ).toBeUndefined();
  }
});

describe("the tool text", () => {
  it.effect("states the rules the reader and the compiler keep", () =>
    Effect.gen(function* test() {
      const sql = yield* Effect.promise(() => describedAs("execute_sql"));
      expect(sql).toContain(
        "Copies with the same uuid and event count once per UTC day of timestamp, so a retry whose timestamp falls on another day counts twice",
      );
      expect(() =>
        compiled("SELECT count() FROM persons", { tier: "model" }),
      ).toThrow();
      expect(
        checkLakeQuery(
          compiled("SELECT now(), lower('A')", { tier: "model" }).sql,
          "compiled",
        ),
      ).toBeUndefined();
      const bulkDelete = yield* Effect.promise(() =>
        describedAs("persons_bulk_delete"),
      );
      for (const sentence of [
        "Persons and recordings are deleted at once, and recording files that can't be removed at once are removed later.",
        "Deleted events are hidden at once and erased from storage, usually within 16 days.",
      ]) {
        expect(bulkDelete).toContain(sentence);
      }
    }),
  );
});
