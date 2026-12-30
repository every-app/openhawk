import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Effect } from "effect";

import {
  LAKE_NAMESPACE,
  LAKE_TABLE,
  STREAM_FIELDS,
} from "../../config-values.gen.ts";
import { LakeMetadata } from "./lake-metadata.ts";
import type { DataJurisdiction } from "./settings.ts";
import { waitForSinkToken } from "./sink-token.ts";

const WaitForSinkToken = Alchemy.Action("WaitForSinkToken", waitForSinkToken);

export const lake = Effect.fn("lake")(function* lake(
  name: string,
  jurisdiction?: DataJurisdiction,
) {
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
  const bucketJurisdiction =
    jurisdiction === undefined || jurisdiction === "default"
      ? undefined
      : jurisdiction;
  const bucket = yield* Cloudflare.R2.Bucket("Lake", {
    forceDestroy: true,
    ...(bucketJurisdiction === undefined
      ? {}
      : { jurisdiction: bucketJurisdiction }),
  });
  const catalog = yield* Cloudflare.Basin.Catalog("Catalog", { bucket });
  const { bucketName } = yield* LakeMetadata("Metadata", {
    accountId,
    bucketName: catalog.bucketName,
  });
  const scopeJurisdiction = bucketJurisdiction ?? "default";
  const lakeOnly = bucketName.pipe(
    Output.map((lakeName) => ({
      [`com.cloudflare.edge.r2.bucket.${accountId}_${scopeJurisdiction}_${lakeName}`]:
        "*",
    })),
  );
  const queryToken = yield* Cloudflare.ApiToken.AccountApiToken("QueryToken", {
    name: `${name}-lake query`,
    policies: [
      {
        effect: "allow",
        permissionGroups: [
          "Workers R2 SQL Read",
          "Workers R2 Data Catalog Write",
          "Workers R2 Storage Write",
        ],
        resources: lakeOnly,
      },
    ],
  });
  const sinkToken = yield* Cloudflare.ApiToken.AccountApiToken("SinkToken", {
    name: `${name}-lake sink`,
    policies: [
      {
        effect: "allow",
        permissionGroups: [
          "Workers R2 Data Catalog Write",
          "Workers R2 Storage Bucket Item Write",
        ],
        resources: lakeOnly,
      },
      {
        effect: "allow",
        permissionGroups: ["Workers R2 Data Catalog Read"],
        resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
      },
    ],
  });
  const stream = yield* Cloudflare.Basin.Stream("Events", {
    schema: { fields: [...STREAM_FIELDS] },
    workerBinding: { enabled: true },
  });
  const ready = yield* WaitForSinkToken({
    bucketName,
    catalogUri: catalog.catalogUri,
    warehouse: catalog.name,
    token: sinkToken.value,
  });
  const sink = yield* Cloudflare.Basin.Sink("Sink", {
    type: "basin_catalog",
    catalog: ready.bucketName,
    table: { namespace: LAKE_NAMESPACE, name: LAKE_TABLE },
    token: sinkToken.value,
    rollingPolicy: { intervalSeconds: 60 },
  });
  const pipeline = yield* Cloudflare.Basin.Pipeline("Pipeline", {
    sql: Output.interpolate`INSERT INTO ${sink.name} SELECT * FROM ${stream.name}`,
  });
  const warehouse = Output.all(catalog.name, pipeline.pipelineId).pipe(
    Output.map(([fedWarehouse]) => fedWarehouse),
  );
  return {
    accountId,
    bucket,
    catalog,
    queryToken,
    sinkToken,
    stream,
    warehouse,
  };
});
