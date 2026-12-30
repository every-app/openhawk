import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { ArtifactStore, createArtifactStore } from "alchemy/Artifacts";
import { AuthProviders } from "alchemy/Auth";
import { evalStack } from "alchemy/EvalStack";
import { layerNonInteractive } from "alchemy/Interaction";
import { inMemoryState } from "alchemy/State";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { vi } from "vitest";

import stack from "./alchemy.run.ts";

vi.mock("@alchemy.run/cloudflare", async (original) => ({
  ...(await original<object>()),
  state: () => inMemoryState(),
}));

const INSTALL = {
  ALCHEMY_STAGE: "openhawk",
  STANDALONE_HOSTNAME: "hawk.example.com",
  ACCESS_ALLOWED_EMAILS: "owner@example.com",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_API_TOKEN: "token",
};

const deployment = Layer.mergeAll(
  Layer.sync(ArtifactStore, createArtifactStore),
  Layer.succeed(AuthProviders, {}),
  layerNonInteractive(),
  inMemoryState(),
);

const workerProps = Schema.decodeUnknownEffect(
  Schema.Struct({ env: Schema.Record(Schema.String, Schema.Unknown) }),
);

const compiled = (settings: Readonly<Record<string, string>>) =>
  evalStack(stack, Effect.succeed, { stage: "test" }).pipe(
    Effect.provide([
      deployment,
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ ...INSTALL, ...settings }),
      ),
    ]),
  );

const workerEnv = (settings: Readonly<Record<string, string>>) =>
  compiled(settings).pipe(
    Effect.flatMap(({ resources }) => workerProps(resources["Worker"]?.Props)),
    Effect.map(({ env }) => env),
  );

beforeEach(() => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json({
        success: true,
        errors: [],
        messages: [],
        result: { auth_domain: "owner.example.com", name: "owner" },
      }),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the Worker a deploy asks Cloudflare for", () => {
  it.live("has the optional settings of the install", () =>
    Effect.gen(function* () {
      expect(
        yield* workerEnv({
          FORWARD_TO: "https://us.i.example.com",
          PAUSE_ERASING: "true",
        }),
      ).toMatchObject({
        FORWARD_TO: "https://us.i.example.com",
        PAUSE_ERASING: "true",
        ACCESS_ALLOWED_EMAILS: "owner@example.com",
      });
    }),
  );

  it.live("loses a setting that the install no longer has", () =>
    Effect.gen(function* () {
      const env = yield* workerEnv({ FORWARD_TO: "", PAUSE_ERASING: "" });
      expect(env).toHaveProperty("DB");
      expect(env).not.toHaveProperty("FORWARD_TO");
      expect(env).not.toHaveProperty("PAUSE_ERASING");
    }),
  );
});

describe("the stack of a deploy", () => {
  it.live("protects everything that holds data or feeds it", () =>
    Effect.gen(function* () {
      const { resources } = yield* compiled({});
      expect(
        Object.keys(resources).filter(
          (id) => resources[id]?.RemovalPolicy === "protect",
        ),
      ).toEqual([
        "Lake",
        "Catalog",
        "Metadata",
        "QueryToken",
        "SinkToken",
        "Events",
        "Sink",
        "Pipeline",
        "Replays",
        "Symbols",
        "Database",
      ]);
    }),
  );

  it.live("signs people in for as long as the docs say", () =>
    Effect.gen(function* () {
      const { resources } = yield* compiled({});
      expect(resources["Members"]?.Props).toMatchObject({
        sessionDuration: "8h",
      });
    }),
  );

  it.live("checks the database every time", () =>
    Effect.gen(function* () {
      const { actions } = yield* compiled({});
      expect(actions["CheckDatabase"]?.Input).toHaveProperty(
        "checkedAt",
        expect.any(Number),
      );
    }),
  );

  it.live("places the database only when asked", () =>
    Effect.gen(function* () {
      const unset = yield* compiled({});
      expect(unset.resources["Database"]?.Props).not.toHaveProperty(
        "primaryLocationHint",
      );
      const placed = yield* compiled({ D1_LOCATION_HINT: "weur" });
      expect(placed.resources["Database"]?.Props).toMatchObject({
        primaryLocationHint: "weur",
      });
    }),
  );
});
