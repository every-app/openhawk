import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const POSTGRES = "POSTGRES_DATABASE_URL=postgresql://user:hunter2@db/app\n";

interface Run {
  readonly secrets: string | undefined;
  readonly program: string;
  readonly command: string;
}

const run = Effect.fn("run")(function* ({ secrets, program, command }: Run) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = path.join(import.meta.dirname, "..");
  const checkout = yield* fs.makeTempDirectoryScoped();
  for (const file of ["everyapp.config.ts", "config-values.gen.ts"]) {
    yield* fs.copyFile(path.join(repo, file), path.join(checkout, file));
  }
  yield* fs.symlink(
    path.join(repo, "node_modules"),
    path.join(checkout, "node_modules"),
  );
  if (secrets !== undefined) {
    yield* fs.makeDirectory(path.join(checkout, ".everyapp"));
    yield* fs.writeFileString(
      path.join(checkout, ".everyapp/secrets.env"),
      secrets,
    );
  }
  yield* fs.writeFileString(
    path.join(checkout, program),
    `import("./everyapp.config.ts").then(({ default: { database } }) =>
      console.log(JSON.stringify({ database: database.provider, region: "region" in database ? database.region : undefined })));`,
  );
  const handle = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
    ChildProcess.make(process.execPath, [
      path.join(checkout, program),
      "--no-color",
      command,
    ]),
  );
  const output = yield* handle.all.pipe(Stream.decodeText(), Stream.mkString);
  return { code: Number(yield* handle.exitCode), output };
}, Effect.scoped);

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      database: Schema.String,
      region: Schema.optional(Schema.String),
    }),
  ),
);

const deploy = (secrets: string | undefined) =>
  run({ secrets, program: "everyapp.js", command: "deploy" });

const deployed = (secrets: string | undefined) =>
  Effect.flatMap(deploy(secrets), ({ output }) => decode(output));

describe("what .everyapp/secrets.env decides", () => {
  it.live.each([
    { secrets: undefined, expected: { database: "d1" } },
    { secrets: "OTHER=1\n", expected: { database: "d1" } },
    {
      secrets: "# POSTGRES_DATABASE_URL=postgresql://old\n",
      expected: { database: "d1" },
    },
    { secrets: "POSTGRES_DATABASE_URL=\n", expected: { database: "d1" } },
    {
      secrets: POSTGRES,
      expected: { database: "postgres", region: "aws:us-east-1" },
    },
    {
      secrets: `${POSTGRES}POSTGRES_REGION=aws:eu-west-1\n`,
      expected: { database: "postgres", region: "aws:eu-west-1" },
    },
    {
      secrets: "export HYPERDRIVE_ORIGIN_URL=postgresql://db/app\n",
      expected: { database: "postgres", region: "aws:us-east-1" },
    },
  ])("picks the database: $secrets", ({ secrets, expected }) =>
    Effect.gen(function* () {
      expect(yield* deployed(secrets)).toEqual(expected);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("allows two addresses of one database", () =>
    Effect.gen(function* () {
      const { database } = yield* deployed(
        `${POSTGRES}HYPERDRIVE_ORIGIN_URL=postgresql://app:hunter2@db:6432/app\n`,
      );
      expect(database).toBe("postgres");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    `${POSTGRES}HYPERDRIVE_ORIGIN_URL=postgresql://user:hunter2@db/other\n`,
    `${POSTGRES}HYPERDRIVE_ORIGIN_URL=postgresql://user:hunter2@old/app\n`,
    "POSTGRES_DATABASE_URL=hunter2\n",
  ])("refuses the addresses %j", (secrets) =>
    Effect.gen(function* () {
      const { code, output } = yield* deploy(secrets);
      expect(code).toBe(1);
      expect(output).toContain("POSTGRES_DATABASE_URL");
      expect(output).not.toContain("hunter2");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { program: "everyapp.js", command: "release", secrets: POSTGRES },
    { program: "release-pack.ts", command: "", secrets: POSTGRES },
  ])("packs no release for everyone from it: $program $command", (each) =>
    Effect.gen(function* () {
      const { code, output } = yield* run(each);
      expect(code).toBe(1);
      expect(output).toContain("Nothing was packed");
      expect(output).not.toContain("hunter2");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
