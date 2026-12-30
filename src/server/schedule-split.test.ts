import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Layer, Option, Result } from "effect";
import { vi } from "vitest";

import type * as Database from "../db/database.ts";
import { basinEventQuery } from "../stacks/cloudflare/event-query.ts";
import type * as EventTablesLayer from "../stacks/cloudflare/event-tables.ts";
import { housekeepLake } from "../stacks/cloudflare/housekeeping.ts";
import { cronTrigger } from "../stacks/cloudflare/jobs.ts";
import { cloudflareLake } from "../stacks/cloudflare/lake.ts";
import { EventQuery } from "./storage/event-query.ts";
import type * as FoldLag from "./storage/fold-lag.ts";
import { FoldResult } from "./storage/fold-runner.ts";
import type * as LakeMaintenance from "./storage/lake-maintenance.ts";
import { capturedLogs } from "./testing/logs.ts";

const calls = vi.hoisted((): string[] => []);
const writerTokens = vi.hoisted((): string[] => []);
const identityCheckedAt = vi.hoisted((): Date[] => []);
const publishedAt = vi.hoisted((): Date[] => []);
const fault = vi.hoisted(() => ({
  projection: false,
  purge: false,
  publish: false,
  database: false,
  maintenance: false,
  overlap: false,
}));
vi.mock("../db/database.ts", async (original) => {
  const database = await original<typeof Database>();
  return {
    ...database,
    databaseLayer: (env: Database.DatabaseEnv) =>
      Result.map(database.databaseLayer(env), () =>
        fault.database
          ? Layer.effectDiscard(Effect.die(new Error("database layer failed")))
          : Layer.empty,
      ),
  };
});
vi.mock("./storage/retention.ts", () => ({
  enforceRetention: () => Effect.sync(() => calls.push("retain")),
}));
vi.mock("./storage/project-purge.ts", () => ({
  purgeDeletedProjects: () =>
    Effect.sync(() => {
      calls.push("purge");
      if (fault.purge) {
        throw new Error("purge failed");
      }
    }),
}));
vi.mock("../stacks/cloudflare/event-tables.ts", async (original) => ({
  ...(await original<typeof EventTablesLayer>()),
  r2EventTables: (lake: { readonly token: string }) => ({
    events: Effect.die("the fold runs in its Durable Object"),
    identityBuilds: Effect.sync(() => {
      writerTokens.push(lake.token);
      return { append: () => Effect.void };
    }),
  }),
}));
vi.mock("./storage/fold-lag.ts", async (original) => ({
  ...(await original<typeof FoldLag>()),
  readFoldLag: () =>
    Effect.sync(() => {
      calls.push("read lag");
      return {
        kind: "read",
        oldestUnfolded: Duration.hours(2),
        oldestInLane: Duration.zero,
      };
    }),
}));
vi.mock("./storage/lake-maintenance.ts", async (original) => ({
  ...(await original<typeof LakeMaintenance>()),
  ensureLakeMaintenance: (
    upkeep: { readonly redact: (text: string) => string },
    lag: { readonly kind: string },
  ) =>
    Effect.sync(() => {
      calls.push(`maintain ${upkeep.redact("basin-token")} ${lag.kind}`);
      if (fault.maintenance) {
        throw new Error("maintenance failed");
      }
    }),
}));
vi.mock("./storage/identity-publisher.ts", () => ({
  runIdentityPublisher: (_writer: unknown, _lake: unknown, at: Date) =>
    Effect.sync(() => {
      calls.push("publish");
      publishedAt.push(at);
      if (fault.publish) {
        throw new Error("catalog unavailable");
      }
      return { published: [], compacted: [], collected: { builds: [] } };
    }),
}));
vi.mock("./storage/quiet-cleanup.ts", () => ({
  cleanQuietIdentity: (_table: unknown, at: Date) =>
    Effect.sync(() => identityCheckedAt.push(at)),
}));
const bucket = {
  get: () => Promise.resolve(null),
  head: () => Promise.resolve(null),
  put: () => Promise.resolve(null),
};
const foldTick = () => {
  calls.push("consume");
  return Promise.resolve(
    fault.projection
      ? FoldResult.Failed({ error: "blocked" })
      : FoldResult.Folded({}),
  );
};
const bindings = (settings: Record<string, unknown>): Env =>
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
  settings as unknown as Env;
const objects = (settings: Record<string, unknown>) => ({
  idFromName: (name: string) => name,
  get: (name: string) =>
    name === "fold-v1"
      ? { tick: foldTick }
      : {
          housekeep: (at: Date) => {
            calls.push(name);
            return fault.overlap
              ? Promise.resolve({ overlap: true })
              : Effect.runPromise(
                  housekeepLake(bindings(settings), at, Effect.void).pipe(
                    Effect.provide(cloudflareLake),
                    Effect.as({ overlap: false }),
                  ),
                );
          },
        },
});
const configured: Record<string, unknown> = {
  DATABASE_PROVIDER: "postgres",
  HYPERDRIVE: { connectionString: "unused" },
  LAKE: bucket,
  LAKE_CATALOG: {
    accountId: "a",
    bucket: "lake",
    warehouse: "a_lake",
    catalogUri: "https://catalog.invalid",
    sqlUrl: "https://sql.invalid",
  },
  BASIN_TOKEN: "basin-token",
};
const logs: string[] = [];
const run = (
  cron: string,
  scheduledTime: number,
  settings: Record<string, unknown> = configured,
) => {
  const logged = capturedLogs();
  return Effect.runPromise(
    logged
      .capture(
        cronTrigger(
          { cron, scheduledTime },
          bindings({ ...settings, BASIN_FOLD: objects(settings) }),
        ),
      )
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            logs.push(...logged.lines);
          }),
        ),
        Effect.provide(cloudflareLake),
        Effect.provideService(EventQuery, basinEventQuery(Option.none())),
      ),
  );
};

describe("independent trigger delivery", () => {
  it("distinguishes schedules even with identical times and shifted retries", async () => {
    calls.length = 0;
    await run("* * * * *", 0);
    await run("*/15 * * * *", 0);
    await run("*/15 * * * *", 61_000);
    await run("* * * * *", 900_000);
    expect(calls).toEqual([
      "consume",
      "publish",
      "housekeeping-v1",
      "read lag",
      "maintain <BASIN_TOKEN> read",
      "retain",
      "purge",
      "housekeeping-v1",
      "read lag",
      "maintain <BASIN_TOKEN> read",
      "retain",
      "purge",
      "consume",
      "publish",
    ]);
  });
  it("publishes the identity build with the deploy's BASIN_TOKEN", async () => {
    writerTokens.length = 0;
    await run("* * * * *", 0);
    expect(writerTokens).toEqual(["basin-token"]);
  });
  it("tells the publisher the scheduled time, however late it starts", async () => {
    publishedAt.length = 0;
    await run("* * * * *", 61_000);
    expect(publishedAt).toEqual([new Date(61_000)]);
  });
  it("checks the identity table for old files in housekeeping only", async () => {
    identityCheckedAt.length = 0;
    await run("* * * * *", 0);
    await run("*/15 * * * *", 900_000);
    expect(identityCheckedAt).toEqual([new Date(900_000)]);
  });
  it("propagates a failed projection without running cleanup and permits a later retry", async () => {
    calls.length = 0;
    fault.projection = true;
    try {
      await expect(run("* * * * *", 0)).rejects.toThrow();
    } finally {
      fault.projection = false;
    }
    await run("* * * * *", 60_000);
    expect(calls).toEqual(["consume", "publish", "consume", "publish"]);
  });
  it("fails a processing tick loudly, after the fold, without HYPERDRIVE", async () => {
    calls.length = 0;
    const { HYPERDRIVE: _gone, ...rest } = configured;
    await expect(run("* * * * *", 0, rest)).rejects.toThrow(
      'The identity publisher (namespace identity) is not configured: DATABASE_PROVIDER is "postgres", but the Worker has no HYPERDRIVE binding.',
    );
    expect(calls).toEqual(["consume"]);
  });
  it("runs no job until the lake is configured", async () => {
    calls.length = 0;
    const { BASIN_TOKEN: _token, ...untokened } = configured;
    const { LAKE_CATALOG: _catalog, ...uncataloged } = configured;
    const { LAKE: _lake, ...unbound } = configured;
    await Promise.all(
      [untokened, uncataloged, unbound].flatMap((settings) => [
        run("* * * * *", 0, settings),
        run("*/15 * * * *", 0, settings),
      ]),
    );
    expect(calls).toEqual([]);
  });
  it.each([
    [{ BASIN_TOKEN: " " }, ["BASIN_TOKEN"]],
    [{ LAKE: undefined }, ["LAKE"]],
    [{ LAKE_CATALOG: undefined }, ["LAKE_CATALOG"]],
    [
      { LAKE_CATALOG: { accountId: "a", bucket: "lake", sqlUrl: "" } },
      [
        "LAKE_CATALOG.warehouse",
        "LAKE_CATALOG.catalogUri",
        "LAKE_CATALOG.sqlUrl",
      ],
    ],
  ])("logs which lake setting is missing: %j", async (change, missing) => {
    logs.length = 0;
    await run("* * * * *", 0, { ...configured, ...change });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(JSON.stringify({ missing }));
    expect(logs[0]).not.toContain("basin-token");
  });
  it("logs nothing before the lake is set up", async () => {
    logs.length = 0;
    const {
      BASIN_TOKEN: _token,
      LAKE_CATALOG: _catalog,
      ...fresh
    } = configured;
    await run("* * * * *", 0, fresh);
    const { LAKE: _lake, ...unbound } = fresh;
    await run("* * * * *", 0, unbound);
    expect(logs).toEqual([]);
  });
  it("fails the tick when the publisher fails, and a fold failure wins over it", async () => {
    calls.length = 0;
    fault.publish = true;
    try {
      await expect(run("* * * * *", 0)).rejects.toThrow("catalog unavailable");
      fault.projection = true;
      await expect(run("* * * * *", 0)).rejects.toThrow("blocked");
    } finally {
      fault.publish = false;
      fault.projection = false;
    }
    expect(calls).toEqual(["consume", "publish", "consume", "publish"]);
  });
  it("fails housekeeping after a failed purge, without consuming another page", async () => {
    calls.length = 0;
    fault.purge = true;
    try {
      await expect(run("*/15 * * * *", 0)).rejects.toThrow();
    } finally {
      fault.purge = false;
    }
    expect(calls).toEqual([
      "housekeeping-v1",
      "read lag",
      "maintain <BASIN_TOKEN> read",
      "retain",
      "purge",
    ]);
  });
  it("enforces retention and purges after lake maintenance fails", async () => {
    calls.length = 0;
    fault.maintenance = true;
    try {
      await run("*/15 * * * *", 0);
    } finally {
      fault.maintenance = false;
    }
    expect(calls).toEqual([
      "housekeeping-v1",
      "read lag",
      "maintain <BASIN_TOKEN> read",
      "retain",
      "purge",
    ]);
  });
  it("maintains the lake with an unread lag and fails housekeeping when the database can't be reached", async () => {
    calls.length = 0;
    fault.database = true;
    try {
      await expect(run("*/15 * * * *", 0)).rejects.toThrow(
        "database layer failed",
      );
    } finally {
      fault.database = false;
    }
    expect(calls).toEqual(["housekeeping-v1", "maintain <BASIN_TOKEN> unread"]);
  });
  it("maintains the lake with an unread lag and fails housekeeping without HYPERDRIVE", async () => {
    calls.length = 0;
    const { HYPERDRIVE: _gone, ...rest } = configured;
    await expect(run("*/15 * * * *", 0, rest)).rejects.toThrow(
      "the Worker has no HYPERDRIVE binding",
    );
    expect(calls).toEqual(["housekeeping-v1", "maintain <BASIN_TOKEN> unread"]);
  });
  it("does nothing itself when the object is still running the last one", async () => {
    const skipped = "housekeeping skipped: another run is still going";
    calls.length = 0;
    logs.length = 0;
    await run("*/15 * * * *", 0);
    expect(logs.join("\n")).not.toContain(skipped);
    calls.length = 0;
    fault.overlap = true;
    try {
      await run("*/15 * * * *", 0);
    } finally {
      fault.overlap = false;
    }
    expect(calls).toEqual(["housekeeping-v1"]);
    expect(logs.join("\n")).toContain(skipped);
  });
  it("refuses unknown or missing manual schedules", async () => {
    calls.length = 0;
    await Promise.all(
      ["*/5 * * * *", "", " * * * * *"].map((cron) =>
        expect(run(cron, 0)).rejects.toThrow("Unknown scheduled trigger"),
      ),
    );
    expect(calls).toEqual([]);
  });
});
