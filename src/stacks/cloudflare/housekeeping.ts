import { Context, Effect, Layer, Option } from "effect";

import { runHousekeeping } from "../../server/scheduled.ts";
import { EventTables } from "../../server/storage/event-tables.ts";
import {
  maintainLakeInHousekeeping,
  whileRunning,
} from "../../server/storage/lake-housekeeping.ts";
import { LakeUpkeep } from "../../server/storage/lake-upkeep.ts";
import type { RunEnded } from "../../server/storage/single-run.ts";
import { r2IdentityTable } from "./expiring-table.ts";
import { configuredLake } from "./lake.ts";
import { jobServices } from "./services.ts";

export const housekeepLake = (
  env: Env,
  at: Date,
  stillRunning: Effect.Effect<void, RunEnded>,
) =>
  Effect.gen(function* () {
    const lake = yield* configuredLake(env);
    if (Option.isNone(lake)) {
      return;
    }
    const services = yield* Layer.build(jobServices(env, lake.value));
    const upkeep = whileRunning(
      Context.get(services, LakeUpkeep),
      stillRunning,
    );
    yield* runHousekeeping(at, env, {
      identityBuilds: Context.get(services, EventTables).identityBuilds,
      identityTable: r2IdentityTable(lake.value, upkeep),
      maintainEvents: maintainLakeInHousekeeping,
    }).pipe(Effect.provideContext(Context.add(services, LakeUpkeep, upkeep)));
  }).pipe(Effect.scoped);
