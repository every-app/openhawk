import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit } from "effect";

import { forwarding } from "../../src/server/forward/settings.ts";
import { erasingPaused } from "../../src/server/storage/erasing-pause.ts";
import {
  installSettings,
  residencySettings,
  workerSettings,
} from "./settings.ts";

const VALID = {
  ALCHEMY_STAGE: "openhawk",
  STANDALONE_HOSTNAME: "hawk.example.com",
  ACCESS_ALLOWED_EMAILS: "owner@example.com",
};

const parse = (settings: Record<string, string | undefined>) =>
  installSettings.parse(ConfigProvider.fromUnknown(settings));

const parseResidency = (settings: Record<string, string | undefined>) =>
  residencySettings.parse(ConfigProvider.fromUnknown(settings));

describe("install settings", () => {
  it.effect("refuses an install it could not finish", () =>
    Effect.gen(function* () {
      const broken: readonly Record<string, string | undefined>[] = [
        { ALCHEMY_STAGE: undefined },
        { ALCHEMY_STAGE: "Open_Hawk" },
        { STANDALONE_HOSTNAME: undefined },
        { STANDALONE_HOSTNAME: "https://hawk.example.com" },
        { ACCESS_ALLOWED_EMAILS: "" },
      ];
      for (const change of broken) {
        const result = yield* Effect.exit(parse({ ...VALID, ...change }));
        expect(Exit.isFailure(result), JSON.stringify(change)).toBe(true);
      }
    }),
  );

  it.effect("validates optional data residency settings", () =>
    Effect.gen(function* () {
      expect(yield* parseResidency({})).toEqual({
        jurisdiction: undefined,
        d1LocationHint: undefined,
      });
      expect(
        yield* parseResidency({
          DATA_JURISDICTION: "eu",
          D1_LOCATION_HINT: "weur",
        }),
      ).toEqual({
        jurisdiction: "eu",
        d1LocationHint: "weur",
      });
      for (const bad of [
        { DATA_JURISDICTION: "mars" },
        { D1_LOCATION_HINT: "eu" },
      ]) {
        const result = yield* Effect.exit(parseResidency(bad));
        expect(Exit.isFailure(result), JSON.stringify(bad)).toBe(true);
      }
    }),
  );
});

const readByWorker = (settings: Record<string, string>) =>
  Effect.gen(function* () {
    const env = yield* workerSettings.parse(
      ConfigProvider.fromUnknown({ ...VALID, ...settings }),
    );
    return yield* Effect.all([forwarding, erasingPaused]).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
    );
  });

describe("the Worker's optional settings", () => {
  it.effect("reach it from the install's settings", () =>
    Effect.gen(function* () {
      expect(
        yield* readByWorker({
          FORWARD_TO: "https://us.i.example.com",
          PAUSE_ERASING: "true",
        }),
      ).toEqual([{ state: "On", origin: "https://us.i.example.com" }, true]);
      expect(yield* readByWorker({})).toEqual([{ state: "Off" }, false]);
    }),
  );
});
