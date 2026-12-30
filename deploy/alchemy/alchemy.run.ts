import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Clock, Effect, Layer, Record } from "effect";

import { HOUSEKEEPING_CRON, PROCESSING_CRON } from "../../config-values.gen.ts";
import { manifests } from "../../everyapp.config.ts";
import { accessGate, teamDomain } from "./access.ts";
import { checkDatabase } from "./database.ts";
import { lake } from "./lake.ts";
import { providers } from "./providers.ts";
import {
  installName,
  installSettings,
  residencySettings,
  workerSettings,
} from "./settings.ts";

const [{ className }] = manifests.d1.resources.durableObjects;

const OUTPUT = ".cloudflare/output/v1/workers/default";

const CheckDatabase = Alchemy.Action("CheckDatabase", checkDatabase);

const state = Layer.unwrap(
  Effect.map(installName, (name) =>
    Cloudflare.state({ workerName: `${name}-state` }),
  ),
).pipe(Layer.orDie);

export default Alchemy.Stack(
  "openhawk",
  { providers, state },
  Effect.gen(function* () {
    const settings = yield* installSettings;
    const { name, hostname, emails } = settings;
    const { jurisdiction, d1LocationHint } = yield* residencySettings;
    const guarded = Alchemy.RemovalPolicy.protect();
    const resourceJurisdiction =
      jurisdiction === undefined || jurisdiction === "default"
        ? undefined
        : jurisdiction;

    const {
      accountId,
      bucket,
      catalog,
      queryToken,
      sinkToken,
      stream,
      warehouse,
    } = yield* lake(name, jurisdiction).pipe(guarded);
    const replays = yield* Cloudflare.R2.Bucket("Replays", {
      forceDestroy: true,
      ...(resourceJurisdiction === undefined
        ? {}
        : { jurisdiction: resourceJurisdiction }),
    }).pipe(guarded);
    const symbols = yield* Cloudflare.R2.Bucket("Symbols", {
      forceDestroy: true,
      ...(resourceJurisdiction === undefined
        ? {}
        : { jurisdiction: resourceJurisdiction }),
    }).pipe(guarded);
    const database = yield* Cloudflare.D1.Database("Database", {
      migrations: manifests.d1.migrations.dir,
      ...(resourceJurisdiction === undefined
        ? {}
        : { jurisdiction: resourceJurisdiction }),
      ...(d1LocationHint === undefined
        ? {}
        : { primaryLocationHint: d1LocationHint }),
    }).pipe(guarded);
    const checkedAt = yield* Clock.currentTimeMillis;
    yield* CheckDatabase({
      accountId,
      databaseId: database.databaseId,
      catalogUri: catalog.catalogUri,
      warehouse,
      token: sinkToken.value,
      checkedAt,
    });
    const { audience, mcpAudience } = yield* accessGate(settings);

    const team = yield* teamDomain;
    yield* Cloudflare.Worker("Worker", {
      name,
      main: `${OUTPUT}/bundle/index.js`,
      bundle: false,
      assets: `${OUTPUT}/assets`,
      compatibility: {
        date: "2026-06-01",
        flags: ["nodejs_compat", "enable_request_signal"],
      },
      crons: [PROCESSING_CRON, HOUSEKEEPING_CRON],
      domain: hostname,
      workersDev: false,
      observability: {
        enabled: true,
        headSamplingRate: 1,
        redactQueryString: true,
        logs: {
          enabled: true,
          headSamplingRate: 1,
          invocationLogs: false,
          persist: true,
        },
        traces: { enabled: true, headSamplingRate: 0.01, persist: true },
        issues: { enabled: true },
      },
      env: {
        ...Record.filter(yield* workerSettings, (value) => value !== ""),
        ACCESS_TEAM_DOMAIN: team,
        ACCESS_AUD: audience,
        ACCESS_MCP_AUD: mcpAudience,
        ACCESS_ALLOWED_EMAILS: emails.join(","),
        DATABASE_PROVIDER: manifests.d1.database.provider,
        BASIN_FOLD: Cloudflare.DurableObject("BASIN_FOLD", { className }),
        DB: database,
        BASIN_TOKEN: queryToken.value,
        CF_VERSION_METADATA: Cloudflare.Workers.VersionMetadata(),
        EVENTS: stream,
        LAKE: bucket,
        LAKE_CATALOG: {
          accountId,
          bucket: bucket.bucketName,
          warehouse,
          catalogUri: catalog.catalogUri,
          sqlUrl: Output.interpolate`https://api.sql.cloudflarestorage.com/api/v1/accounts/${accountId}/basin-sql/query/${bucket.bucketName}`,
        },
        REPLAYS: replays,
        SYMBOLS: symbols,
      },
    });
    return { url: `https://${hostname}` };
  }),
);
