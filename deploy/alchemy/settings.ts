import { Config, Schema } from "effect";

import { manifests } from "../../everyapp.config.ts";
import { allowedEmails } from "../../src/server/standalone/settings.ts";

const Name = Schema.String.check(
  Schema.isPattern(/^[a-z](?:-?[a-z0-9])*$/u),
  Schema.isMaxLength(40),
);

const Hostname = Schema.String.check(
  Schema.isPattern(/^(?:[a-z0-9](?:-*[a-z0-9])*\.)+[a-z]{2,}$/u),
);

const D1LocationHint = Schema.Literals([
  "",
  "wnam",
  "enam",
  "weur",
  "eeur",
  "apac",
  "oc",
]);

export const installName = Config.schema(Name, "ALCHEMY_STAGE");

export const installSettings = Config.all({
  name: installName,
  hostname: Config.schema(Hostname, "STANDALONE_HOSTNAME"),
  emails: allowedEmails,
});

export const locationSettings = Config.all({
  d1LocationHint: Config.withDefault(
    Config.schema(D1LocationHint, "D1_LOCATION_HINT"),
    "",
  ).pipe(Config.map((hint) => (hint === "" ? undefined : hint))),
});

export type InstallSettings = Config.Success<typeof installSettings>;

const optionalNames = Object.values(manifests.d1.features).flatMap(
  ({ settings }) => settings.map(({ name }) => name),
);

export const workerSettings = Config.all(
  Object.fromEntries(
    optionalNames.map((name) => [
      name,
      Config.withDefault(Config.String(name), ""),
    ]),
  ),
);
