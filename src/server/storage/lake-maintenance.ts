import { Data, Duration, Effect, Option, Schema } from "effect";

import type { FoldLag } from "./fold-lag.ts";
import type {
  Compaction,
  Expiration,
  LakeUpkeep,
  UpkeepConfig,
  UpkeepFailed,
  UpkeepPlace,
} from "./lake-upkeep.ts";
import { PLACE_NAMES } from "./lake-upkeep.ts";

const COMPACTED: Compaction = { on: true, targetMb: 128 };
export const EXPIRING = {
  on: true,
  olderThan: Duration.days(7),
  keepLast: 1,
} satisfies Expiration;
const HELD: Expiration = { ...EXPIRING, on: false };
const IDENTITY_COMPACTION: Compaction = { on: false };
const IDENTITY_EXPIRATION: Expiration = {
  on: true,
  olderThan: Duration.hours(6),
  keepLast: 1,
};

export interface ExpirationGuard {
  readonly holdOver: Duration.Duration;
  readonly resumeUnder: Duration.Duration;
  readonly holdOverInLane: Duration.Duration;
  readonly resumeUnderInLane: Duration.Duration;
}

export const EXPIRATION_GUARD: ExpirationGuard = {
  holdOver: Duration.hours(24),
  resumeUnder: Duration.hours(12),
  holdOverInLane: Duration.days(5),
  resumeUnderInLane: Duration.days(4),
};

export type Decision = "expiring" | "held";

export type Upkeep = Data.TaggedEnum<{
  Start: { readonly lag: FoldLag };
  EventsUnguarded: { readonly expiration: Decision };
  EventsGuarded: { readonly expiration: Decision };
  GuardFailed: { readonly expiration: Decision };
  CredentialSent: {
    readonly expiration: Decision;
    readonly catalog: UpkeepConfig | undefined;
  };
  CredentialWithheld: {
    readonly expiration: Decision;
    readonly catalog: UpkeepConfig | undefined;
  };
  CatalogSet: { readonly expiration: Decision };
  IdentityUncompacted: { readonly expiration: Decision };
  Done: { readonly expiration: Decision };
}>;

export const Upkeep = Data.taggedEnum<Upkeep>();

type Step = Upkeep["_tag"];

export const UPKEEP_STEPS = {
  Start: ["EventsUnguarded", "EventsGuarded"],
  EventsUnguarded: ["EventsGuarded", "GuardFailed"],
  EventsGuarded: ["CredentialSent", "Done"],
  GuardFailed: ["CredentialWithheld"],
  CredentialSent: ["CatalogSet"],
  CredentialWithheld: ["CatalogSet"],
  CatalogSet: ["IdentityUncompacted"],
  IdentityUncompacted: ["Done"],
  Done: [],
} as const satisfies Readonly<Record<Step, readonly Step[]>>;

type Next<From extends Step> = Extract<
  Upkeep,
  { readonly _tag: (typeof UPKEEP_STEPS)[From][number] }
>;

type Steps = {
  readonly [From in Step]: (
    state: Extract<Upkeep, { readonly _tag: From }>,
  ) => Effect.Effect<Next<From>, UpkeepStepRefused>;
};

export class UpkeepStepRefused extends Schema.TaggedError<UpkeepStepRefused>()(
  "UpkeepStepRefused",
  { from: Schema.String, to: Schema.String },
) {}

const stepOf = ({ _tag }: Upkeep): Step => _tag;

export const advance = (from: Upkeep, to: Upkeep) => {
  const allowed: readonly Step[] = UPKEEP_STEPS[stepOf(from)];
  return allowed.includes(stepOf(to))
    ? Effect.succeed(to)
    : Effect.fail(
        new UpkeepStepRefused({ from: stepOf(from), to: stepOf(to) }),
      );
};

const compacted = (config: UpkeepConfig | undefined) =>
  config?.compaction?.on === COMPACTED.on &&
  config.compaction.targetMb === COMPACTED.targetMb;

const expiresAs = (config: UpkeepConfig | undefined, wanted: Expiration) =>
  config?.expiration?.on === wanted.on &&
  config.expiration.keepLast === wanted.keepLast &&
  config.expiration.olderThan !== undefined &&
  wanted.olderThan !== undefined &&
  Duration.equals(config.expiration.olderThan, wanted.olderThan);

const decisionIn = (config: UpkeepConfig | undefined): Decision =>
  expiresAs(config, EXPIRING) ? "expiring" : "held";

export const transition = (
  lag: FoldLag,
  guard: ExpirationGuard,
): Decision | "unchanged" => {
  if (
    lag.kind !== "read" ||
    Duration.isGreaterThan(lag.oldestUnfolded, guard.holdOver) ||
    Duration.isGreaterThan(lag.oldestInLane, guard.holdOverInLane)
  ) {
    return "held";
  }
  if (
    Duration.isLessThan(lag.oldestUnfolded, guard.resumeUnder) &&
    Duration.isLessThan(lag.oldestInLane, guard.resumeUnderInLane)
  ) {
    return "expiring";
  }
  return "unchanged";
};

const configFor = (expiration: Decision): UpkeepConfig => ({
  compaction: COMPACTED,
  expiration: expiration === "expiring" ? EXPIRING : HELD,
});

const settled = (expiration: Decision) => (config?: UpkeepConfig) =>
  compacted(config) &&
  expiresAs(config, expiration === "expiring" ? EXPIRING : HELD);

const catalogSafe = (expiration: Decision, config: UpkeepConfig | undefined) =>
  config?.expiration?.on === false ||
  (expiration === "expiring" && expiresAs(config, EXPIRING));

const identityUncompacted = (config?: UpkeepConfig) =>
  config?.compaction?.on === IDENTITY_COMPACTION.on;

const identityExpiring = (config?: UpkeepConfig) =>
  expiresAs(config, IDENTITY_EXPIRATION);

const identitySafe = (config?: UpkeepConfig) =>
  identityUncompacted(config) &&
  (config?.expiration?.on !== true || identityExpiring(config));

const lagText = (lag: FoldLag) => {
  if (lag.kind === "read") {
    return `the oldest unfolded snapshot is ${Duration.format(Duration.max(lag.oldestUnfolded, lag.oldestInLane))} old`;
  }
  return lag.kind === "paused"
    ? lag.reason
    : `the fold lag could not be read: ${lag.reason}`;
};

const warn = (error: UpkeepFailed) =>
  Effect.logWarning(`lake maintenance not applied: ${error.message}`);

const attempt = <Value>(effect: Effect.Effect<Value, UpkeepFailed>) =>
  Effect.catchTag(Effect.asVoid(effect), "UpkeepFailed", warn);

type EventsTable =
  | { readonly kind: "found"; readonly config: UpkeepConfig }
  | { readonly kind: "missing" }
  | { readonly kind: "unread" };

const UNREAD: EventsTable = { kind: "unread" };

const readEvents = (upkeep: LakeUpkeep["Service"]) =>
  upkeep.read("events").pipe(
    Effect.map(
      Option.match({
        onNone: (): EventsTable => ({ kind: "missing" }),
        onSome: (config): EventsTable => ({ kind: "found", config }),
      }),
    ),
    Effect.catchTag("UpkeepFailed", (error) => Effect.as(warn(error), UNREAD)),
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () =>
        Effect.as(
          Effect.logWarning(
            `lake maintenance: ${PLACE_NAMES.events} did not answer within 5 seconds`,
          ),
          UNREAD,
        ),
    }),
  );

const readCatalog = (upkeep: LakeUpkeep["Service"]) =>
  Effect.map(
    Effect.catchTag(upkeep.read("catalog"), "UpkeepFailed", (error) =>
      Effect.as(warn(error), Option.none()),
    ),
    Option.getOrUndefined,
  );

const settle = (
  upkeep: LakeUpkeep["Service"],
  place: UpkeepPlace,
  wanted: UpkeepConfig,
  isSettled: (config?: UpkeepConfig) => boolean,
) =>
  Effect.gen(function* () {
    const current = yield* upkeep.read(place);
    if (Option.isNone(current)) {
      return false;
    }
    if (!isSettled(current.value)) {
      yield* upkeep.write(place, wanted);
    }
    return true;
  });

const readyForCredential = (
  upkeep: LakeUpkeep["Service"],
  catalog: UpkeepConfig | undefined,
  expiration: Decision,
) =>
  Effect.gen(function* () {
    if (!catalogSafe(expiration, catalog)) {
      yield* upkeep.write("catalog", { expiration: HELD });
    }
    return yield* settle(
      upkeep,
      "identity",
      {
        compaction: IDENTITY_COMPACTION,
        expiration: { ...IDENTITY_EXPIRATION, on: false },
      },
      identitySafe,
    );
  }).pipe(
    Effect.catchTag("UpkeepFailed", (error) => Effect.as(warn(error), false)),
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () =>
        Effect.as(
          Effect.logWarning(
            "lake maintenance: Cloudflare did not confirm the catalog and identity settings within 5 seconds",
          ),
          false,
        ),
    }),
  );

const steps = (
  upkeep: LakeUpkeep["Service"],
  guard: ExpirationGuard,
): Steps => ({
  Start: ({ lag }) =>
    Effect.gen(function* () {
      const decided = transition(lag, guard);
      const events = decided === "held" ? UNREAD : yield* readEvents(upkeep);
      const current = decisionIn(
        events.kind === "found" ? events.config : undefined,
      );
      const expiration = decided === "unchanged" ? current : decided;
      if (expiration === "held") {
        yield* Effect.logWarning(
          upkeep.redact(
            `holding snapshot expiration off on ${PLACE_NAMES.catalog}: ${lagText(lag)}`,
          ),
        );
      }
      const guarded =
        expiration === "expiring" &&
        (events.kind === "missing" || current === "expiring");
      return guarded
        ? Upkeep.EventsGuarded({ expiration })
        : Upkeep.EventsUnguarded({ expiration });
    }),
  EventsUnguarded: ({ expiration }) =>
    upkeep.write("events", { expiration: HELD }).pipe(
      Effect.as(Upkeep.EventsGuarded({ expiration })),
      Effect.catchTag("UpkeepFailed", (error) =>
        Effect.as(warn(error), Upkeep.GuardFailed({ expiration })),
      ),
    ),
  EventsGuarded: ({ expiration }) =>
    Effect.gen(function* () {
      const catalog = yield* readCatalog(upkeep);
      const ready = yield* readyForCredential(upkeep, catalog, expiration);
      if (!ready && catalog?.credentialStored !== true) {
        yield* Effect.logInfo(
          `lake maintenance: the catalog credential is not stored until ${PLACE_NAMES.catalog} and ${PLACE_NAMES.identity} have safe settings`,
        );
        return Upkeep.Done({ expiration });
      }
      yield* attempt(upkeep.storeCredential);
      return Upkeep.CredentialSent({ expiration, catalog });
    }),
  GuardFailed: ({ expiration }) =>
    Effect.gen(function* () {
      const catalog = yield* readCatalog(upkeep);
      yield* Effect.logWarning(
        `lake maintenance: the catalog credential is not stored and catalog snapshot expiration is not turned on while ${PLACE_NAMES.events} may expire with other values`,
      );
      return Upkeep.CredentialWithheld({ expiration, catalog });
    }),
  CredentialSent: ({ expiration, catalog }) =>
    Effect.as(
      settled(expiration)(catalog)
        ? Effect.void
        : attempt(upkeep.write("catalog", configFor(expiration))),
      Upkeep.CatalogSet({ expiration }),
    ),
  CredentialWithheld: ({ expiration, catalog }) =>
    Effect.as(
      settled("held")(catalog)
        ? Effect.void
        : attempt(upkeep.write("catalog", configFor("held"))),
      Upkeep.CatalogSet({ expiration }),
    ),
  CatalogSet: ({ expiration }) =>
    Effect.as(
      attempt(
        settle(
          upkeep,
          "identity",
          { compaction: IDENTITY_COMPACTION },
          identityUncompacted,
        ),
      ),
      Upkeep.IdentityUncompacted({ expiration }),
    ),
  IdentityUncompacted: ({ expiration }) =>
    Effect.as(
      Effect.all(
        [
          attempt(
            settle(
              upkeep,
              "events",
              configFor(expiration),
              settled(expiration),
            ),
          ),
          expiration === "expiring"
            ? attempt(
                settle(
                  upkeep,
                  "identity",
                  { expiration: IDENTITY_EXPIRATION },
                  identityExpiring,
                ),
              )
            : Effect.void,
        ],
        { concurrency: "unbounded", discard: true },
      ),
      Upkeep.Done({ expiration }),
    ),
  Done: () => Effect.fail(new UpkeepStepRefused({ from: "Done", to: "Done" })),
});

export const upkeepStep = (
  upkeep: LakeUpkeep["Service"],
  guard: ExpirationGuard,
) => {
  const from = steps(upkeep, guard);
  return (state: Upkeep): Effect.Effect<Upkeep, UpkeepStepRefused> =>
    Effect.flatMap(Upkeep.$match(state, from), (next) => advance(state, next));
};

export const ensureLakeMaintenance = (
  upkeep: LakeUpkeep["Service"],
  lag: FoldLag,
  guard: ExpirationGuard,
) =>
  Effect.gen(function* () {
    const step = upkeepStep(upkeep, guard);
    let state: Upkeep = Upkeep.Start({ lag });
    while (!Upkeep.$is("Done")(state)) {
      state = yield* step(state);
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: "20 seconds",
      orElse: () =>
        Effect.logWarning(
          "lake maintenance not applied: Cloudflare did not answer within 20 seconds",
        ),
    }),
  );
