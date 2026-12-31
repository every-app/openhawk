import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";

const replays = bucketReplayStore(memoryBucket());
const KEY = "phx_recording_order_key";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const send = (path: string) =>
  app.call(
    `/api/projects/1${path}`,
    { headers: { authorization: `Bearer ${KEY}` } },
    { database: adminLayer, replays },
  );

const Listing = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      activity_score: Schema.NullOr(Schema.Number),
      snapshot_source: Schema.NullOr(Schema.String),
      snapshot_library: Schema.NullOr(Schema.String),
      ongoing: Schema.Boolean,
    }),
  ),
  has_next: Schema.Boolean,
  next_cursor: Schema.optionalKey(Schema.String),
});
const decodeListing = Schema.decodeUnknownSync(Listing);

const list = (params: string) =>
  Effect.map(send(`/session_recordings/?${params}`), ({ status, body }) => {
    expect(status, params).toBe(200);
    return decodeListing(body);
  });

const idsOf = (params: string) =>
  Effect.map(list(params), (page) => page.results.map((each) => each.id));

const recording = (
  session: string,
  start: string,
  seconds: number,
  counts: {
    readonly activeMs?: number;
    readonly clicks?: number;
    readonly keypresses?: number;
    readonly mouse?: number;
  },
) =>
  Effect.gen(function* insert() {
    yield* query(
      `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, retention_period_days, first_received_at)
        values (1, '${session}', 'user', ${start}, ${start} + interval '${seconds} seconds', 36500, now())`,
    );
    yield* query(
      `insert into session_recording_blocks (project_id, session_id, uuid, object_key, start_time,
          first_url, click_count, keypress_count, mouse_activity_count, console_log_count,
          console_warn_count, console_error_count, active_milliseconds, event_count,
          size, snapshot_source, snapshot_library)
        values (1, '${session}', gen_random_uuid(), 'p/1/s/${session}/fixture', ${start},
          null, ${counts.clicks ?? 0}, ${counts.keypresses ?? 0}, ${counts.mouse ?? 0}, 0, 0, 0,
          ${counts.activeMs ?? 0}, 1, 10, 'web', 'posthog-js')`,
    );
  });

const START = "'2026-12-01T10:00:00.123456Z'::timestamptz";

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, replay_retention_days) values ('phc_order', 'one', 36500)",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

const cursorJson = (cursor: string | undefined) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(cursor ?? ""), (char) => char.codePointAt(0) ?? 0),
  );

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "recording order",
  (it) => {
    describe("activity score", () => {
      it.effect(
        "scores listed recordings as PostHog does, and leaves a single recording's null",
        () =>
          Effect.gen(function* test() {
            yield* recording("busy", START, 30, {
              activeMs: 2,
              clicks: 2,
              mouse: 4,
            });
            yield* recording("still", START, 0, {});
            yield* recording("typed", START, 0, { keypresses: 2 });
            const page = yield* list("date_from=2026-11-01");
            const scores = Object.fromEntries(
              page.results.map((each) => [each.id, each.activity_score]),
            );
            expect(scores).toEqual({ busy: 5.89, still: 0, typed: 100 });
            const single = yield* send("/session_recordings/busy/");
            expect(single.body).toMatchObject({
              activity_score: null,
              snapshot_source: "web",
              snapshot_library: "posthog-js",
            });
          }),
      );

      it.effect(
        "lists every recording's snapshot source as web, with no library",
        () =>
          Effect.gen(function* test() {
            yield* recording("busy", START, 30, { clicks: 1 });
            const page = yield* list("date_from=2026-11-01");
            expect(page.results).toMatchObject([
              { id: "busy", snapshot_source: "web", snapshot_library: null },
            ]);
          }),
      );
    });

    describe("order and cursor", () => {
      it.effect("orders by a metric in either direction", () =>
        Effect.gen(function* test() {
          yield* recording("short", START, 10, {});
          yield* recording("long", START, 60, {});
          yield* recording("mid", START, 30, {});
          expect(yield* idsOf("date_from=2026-11-01&order=duration")).toEqual([
            "long",
            "mid",
            "short",
          ]);
          expect(
            yield* idsOf(
              "date_from=2026-11-01&order=duration&order_direction=ASC",
            ),
          ).toEqual(["short", "mid", "long"]);
          expect(
            yield* idsOf("date_from=2026-11-01&order_direction=ASC"),
          ).toEqual(["long", "mid", "short"]);
        }),
      );

      it.effect("pages by PostHog's cursor unless an offset is given", () =>
        Effect.gen(function* test() {
          yield* recording("a", START, 10, {});
          yield* recording("b", START, 20, {});
          yield* recording("c", `${START} - interval '1 hour'`, 30, {});
          const first = yield* list("date_from=2026-11-01&limit=2");
          expect(first.results.map((each) => each.id)).toEqual(["b", "a"]);
          expect(first.has_next).toBe(true);
          expect(cursorJson(first.next_cursor)).toBe(
            '{"order_value": "2026-12-01T10:00:00.123456+00:00", "secondary_value": "a"}',
          );
          const second = yield* list(
            `date_from=2026-11-01&limit=2&after=${encodeURIComponent(first.next_cursor ?? "")}`,
          );
          expect(second.results.map((each) => each.id)).toEqual(["c"]);
          expect(second).not.toHaveProperty("next_cursor");
          const byOffset = yield* list(
            `date_from=2026-11-01&limit=2&offset=0&after=${encodeURIComponent(first.next_cursor ?? "")}`,
          );
          expect(byOffset.results.map((each) => each.id)).toEqual(["b", "a"]);
          expect(byOffset).not.toHaveProperty("next_cursor");
          const byDuration = yield* list(
            "date_from=2026-11-01&limit=1&order=active_seconds&order_direction=ASC",
          );
          expect(cursorJson(byDuration.next_cursor)).toBe(
            '{"order_value": 0.0, "secondary_value": "a"}',
          );
          const incomplete = btoa('{"x": 1}');
          expect(
            yield* idsOf(`date_from=2026-11-01&after=${incomplete}`),
          ).toEqual(["b", "a", "c"]);
        }),
      );
    });

    it.effect(
      "reads a date it can't parse as now, as PostHog does, so yesterday starts today",
      () =>
        Effect.gen(function* test() {
          const today =
            "(date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')";
          yield* recording("today", `${today} + interval '1 second'`, 1, {});
          yield* recording("before", `${today} - interval '1 second'`, 1, {});
          expect(yield* idsOf("date_from=yesterday")).toEqual(["today"]);
          expect(yield* idsOf("date_from=-2d&date_to=bananas")).toEqual([
            "today",
            "before",
          ]);
        }),
    );

    it.effect("lists pinned recordings in the order they were asked for", () =>
      Effect.gen(function* test() {
        yield* recording("a", START, 10, {});
        yield* recording("b", `${START} - interval '1 hour'`, 10, {});
        yield* recording("c", `${START} - interval '2 hours'`, 10, {});
        const pinned = encodeURIComponent('["c","a","b"]');
        expect(yield* idsOf(`session_ids=${pinned}`)).toEqual(["c", "a", "b"]);
        const page = yield* list(`session_ids=${pinned}&limit=2`);
        expect(page.results.map((each) => each.id)).toEqual(["a", "b"]);
        expect(cursorJson(page.next_cursor)).toContain(
          '"secondary_value": "b"',
        );
      }),
    );

    it.effect(
      "calls a recording ongoing while it was stored or last active in the past five minutes",
      () =>
        Effect.gen(function* test() {
          yield* recording("fresh", START, 30, {});
          yield* recording("stale", START, 30, {});
          yield* query(
            "update session_recordings set created_at = now() - interval '6 minutes' where session_id = 'stale'",
          );
          const page = yield* list("date_from=2026-11-01");
          expect(
            Object.fromEntries(
              page.results.map((each) => [each.id, each.ongoing]),
            ),
          ).toEqual({ fresh: true, stale: false });
        }),
    );
  },
);
