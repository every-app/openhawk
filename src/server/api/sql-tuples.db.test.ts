import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { EventQuery } from "../storage/event-query.ts";
import {
  adminLayer,
  KEYS,
  seedTwoProjects,
} from "../testing/admin-database.ts";
import { call, testApp } from "../testing/app.ts";
import { openInMemory } from "../testing/duckdb-memory.ts";
import { record } from "../testing/hogql-values.ts";
import { decodeResult } from "./sql-db-fixtures.ts";

const QUERY =
  "SELECT event, groupUniqArrayIf(tuple(event, toUnixTimestamp64Milli(timestamp)), event = 'step_viewed') AS interactions, tuple(event, NULL) FROM events GROUP BY event";

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "tuples in POST /api/projects/{id}/query",
  (it) => {
    it.effect("come back as JSON arrays", () =>
      Effect.gen(function* test() {
        yield* seedTwoProjects;
        const { query } = yield* openInMemory([
          record(1, {}, { event: "step_viewed" }),
          record(2, {}, { event: "step_viewed" }),
          record(
            3,
            {},
            {
              project_id: 2,
              event: "step_viewed",
              timestamp: "2026-12-15T12:00:00.000000Z",
            },
          ),
        ]);
        const { status, body } = yield* call(
          "/api/projects/1/query/",
          {
            method: "POST",
            headers: { authorization: `Bearer ${KEYS[1]}` },
            body: JSON.stringify({
              query: { kind: "HogQLQuery", query: QUERY },
            }),
          },
          { database: adminLayer },
        ).pipe(Effect.provideService(EventQuery, query));
        expect(status).toBe(200);
        const { types, results } = decodeResult(body);
        expect(types).toEqual([
          ["event", "String"],
          ["interactions", "Array(Tuple(String, Int64))"],
          ["tuple(event, NULL)", "Tuple(String, Nullable(Nothing))"],
        ]);
        expect(results).toEqual([
          [
            "step_viewed",
            [["step_viewed", 1_797_332_400_000]],
            ["step_viewed", null],
          ],
        ]);
      }).pipe(Effect.scoped),
    );
  },
);
