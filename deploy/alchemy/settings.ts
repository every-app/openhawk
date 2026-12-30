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

const Jurisdiction = Schema.Literals(["default", "eu", "fedramp"]);
export type DataJurisdiction = typeof Jurisdiction.Type;

const D1LocationHint = Schema.Literals([
  "wnam",
  "enam",
  "weur",
  "eeur",
  "apac",
  "oc",
]);

const optionalLiteral = <const Values extends readonly [string, ...string[]]>(
  values: Values,
  name: string,
) =>
  Config.withDefault(
    Config.schema(Schema.Literals(["", ...values] as const), name),
    "",
  ).pipe(
    Config.map((value): Values[number] | undefined =>
      value === "" ? undefined : value,
    ),
  );

export const installName = Config.schema(Name, "ALCHEMY_STAGE");

export const installSettings = Config.all({
  name: installName,
  hostname: Config.schema(Hostname, "STANDALONE_HOSTNAME"),
  emails: allowedEmails,
});

export const residencySettings = Config.all({
  jurisdiction: optionalLiteral(Jurisdiction.literals, "DATA_JURISDICTION"),
  d1LocationHint: optionalLiteral(D1LocationHint.literals, "D1_LOCATION_HINT"),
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
