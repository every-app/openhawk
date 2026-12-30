import type { Expr } from "../ast.ts";
import { instantInAnyYear, startOfHourInAnyYear } from "./any-year.ts";
import type { CompileEnv } from "./context.ts";
import { call, cast, constant, fail } from "./context.ts";
import { clockOf, engineConverts } from "./move-clock.ts";
import { zonedInstant } from "./parsed-instant.ts";
import { dateOfText, timeOfText } from "./text-dates.ts";
import {
  dayOf,
  instantOfTime,
  instantOfWall,
  isoMicros,
  isUtc,
  parseWall,
  wallAt,
} from "./timezone.ts";
import type { Lowered, Ty } from "./types.ts";
import {
  booleanAsInteger,
  inAnyYear,
  lowered,
  secondsTy,
  serverTime,
  ty,
} from "./types.ts";
import { timeOfSeconds } from "./unix-seconds.ts";
import {
  constantInstant,
  instantOfClock,
  startOfDay,
  startOfHour,
} from "./zoned.ts";

const zoned = (type: Ty, zone: string | undefined): Ty =>
  zone === undefined ? type : { ...type, zone };

export const textConstant = (value: Lowered): string | undefined =>
  value.sql.kind === "constant" && typeof value.sql.value === "string"
    ? value.sql.value
    : undefined;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;
// PostHog posthog/hogql/printer/clickhouse.py: these constants use toDateTime, the others keep microseconds.
const WHOLE_SECONDS = /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/u;

const WITH_EXPONENT = "^(-?[0-9])([.]([0-9]+))?e[+]?(1[6-9]|20)$";
const CUT_AT_EXPONENT = [16, 17, 18, 19, 20]
  .map((exponent) => `^(-?[0-9]{${exponent + 1}})[0-9]*e${exponent}$`)
  .join("|");

const floatText = (value: Expr): Expr => {
  let text = cast(value, "VARCHAR");
  for (const [pattern, replacement] of [
    [String.raw`\.0$`, ""],
    [WITH_EXPONENT, `\${1}\${3}${"0".repeat(20)}e\${4}`],
    [CUT_AT_EXPONENT, "$1$2$3$4$5"],
  ] as const) {
    text = call(
      "regexp_replace",
      text,
      constant(pattern),
      constant(replacement),
    );
  }
  return text;
};

const timeTy = (text: string): Ty =>
  WHOLE_SECONDS.test(text) ? secondsTy() : ty("datetime");

const boolText = (value: Lowered): Lowered => {
  const { nullable } = value.ty;
  const no = constant("false");
  return lowered(
    {
      kind: "case",
      whens: [
        { condition: value.sql, result: constant("true") },
        ...(nullable
          ? [
              {
                condition: { kind: "not", expr: value.sql } as const,
                result: no,
              },
            ]
          : []),
      ],
      ...(nullable ? {} : { otherwise: no }),
    },
    ty("string", nullable),
    [value],
  );
};

export const toText = (env: CompileEnv, value: Lowered): Lowered => {
  switch (value.ty.base) {
    case "string": {
      return value.ty.eventUuid === true
        ? { ...value, ty: { ...value.ty, eventUuid: false } }
        : value;
    }
    case "null":
    case "json": {
      return value;
    }
    case "integer": {
      return lowered(
        cast(value.sql, "VARCHAR"),
        ty("string", value.ty.nullable),
        [value],
      );
    }
    case "float": {
      return lowered(floatText(value.sql), ty("string", value.ty.nullable), [
        value,
      ]);
    }
    case "boolean": {
      return value.ty.printsAsWord === true
        ? boolText(value)
        : toText(env, booleanAsInteger(value));
    }
    case "datetime": {
      const wall = clockOf(env, value);
      return lowered(
        call(
          "format_time",
          wall,
          constant(
            value.ty.wholeSeconds === true
              ? "%Y-%m-%d %H:%M:%S"
              : "%Y-%m-%d %H:%M:%S%.6f",
          ),
        ),
        {
          ...ty("string", value.ty.nullable),
          ...(value.ty.shownNullable === true ? { shownNullable: true } : {}),
        },
        [value],
      );
    }
    case "date": {
      return lowered(
        call("format_time", value.sql, constant("%Y-%m-%d")),
        ty("string", value.ty.nullable),
        [value],
      );
    }
    case "array":
    case "tuple":
    case "interval":
    case "unknown":
    default: {
      return fail("type_mismatch", "toString() can't convert this value.");
    }
  }
};

export const toDate = (env: CompileEnv, value: Lowered): Lowered => {
  switch (value.ty.base) {
    case "datetime": {
      const wall = clockOf(env, value);
      return lowered(
        cast(wall, "DATE"),
        inAnyYear(ty("date", value.ty.nullable), value.ty),
        [value],
      );
    }
    case "date":
    case "null": {
      return { ...value, ty: inAnyYear(ty("date", true), value.ty) };
    }
    case "string": {
      const day = textConstant(value);
      if (day === undefined) {
        return lowered(dateOfText(value), inAnyYear(ty("date", true)), [value]);
      }
      if (!ISO_DATE.test(day) || parseWall(day) === undefined) {
        return fail("invalid_date", `'${day}' isn't a date; use 'YYYY-MM-DD'.`);
      }
      return lowered(cast(constant(day), "DATE"), ty("date"));
    }
    case "integer":
    case "float":
    case "boolean":
    case "json":
    case "array":
    case "tuple":
    case "interval":
    case "unknown":
    default: {
      return fail(
        "type_mismatch",
        "toDate() takes a date-time, a date or a 'YYYY-MM-DD' text constant; wrap a number of seconds in toDateTime().",
      );
    }
  }
};

const SECOND = 1_000_000n;

export const readTime = (env: CompileEnv, zone: string, wall: bigint): bigint =>
  isUtc(env.timezone) ? instantOfWall(zone, wall) : instantOfTime(zone, wall);

const wholeSeconds = (time: Expr): Expr => {
  const at = constantInstant(time);
  return at === undefined
    ? call("date_trunc", constant("second"), time)
    : cast(
        constant(isoMicros(at - (((at % SECOND) + SECOND) % SECOND))),
        "TIMESTAMP",
      );
};

const instantOf = (
  env: CompileEnv,
  zone: string,
  clock: Expr,
  { anyYear }: Ty,
): Expr =>
  anyYear === true || engineConverts(env, zone, clock)
    ? instantInAnyYear(zone, clock)
    : instantOfClock(env, zone, clock);

export const toDateTime = (
  env: CompileEnv,
  value: Lowered,
  zone?: string,
): Lowered => {
  const reading = zone ?? env.timezone;
  switch (value.ty.base) {
    case "datetime": {
      return lowered(
        wholeSeconds(value.sql),
        inAnyYear(
          zoned(
            secondsTy(value.ty.nullable),
            zone ??
              (value.ty.showsOffset === false ? undefined : value.ty.zone),
          ),
          value.ty,
        ),
        [value],
      );
    }
    case "null": {
      return { ...value, ty: zoned(ty("datetime", value.ty.nullable), zone) };
    }
    case "date": {
      return lowered(
        instantOf(env, reading, cast(value.sql, "TIMESTAMP"), value.ty),
        inAnyYear(zoned(secondsTy(value.ty.nullable), zone), value.ty),
        [value],
      );
    }
    case "string": {
      const text = textConstant(value);
      if (text === undefined) {
        return lowered(
          timeOfText(reading, value),
          inAnyYear(zoned(ty("datetime", true), zone)),
          [value],
        );
      }
      const wall = parseWall(text);
      const zoneGiven = wall === undefined || text.endsWith("Z");
      const at = zoneGiven
        ? (wall ?? zonedInstant(text))
        : readTime(env, reading, wall);
      if (at === undefined) {
        return fail(
          "invalid_date",
          `'${text}' isn't a date-time; use 'YYYY-MM-DD hh:mm:ss'.`,
        );
      }
      return lowered(
        cast(constant(isoMicros(at)), "TIMESTAMP"),
        zone === undefined
          ? timeTy(text)
          : { ...ty("datetime"), zone, shownNullable: true },
      );
    }
    case "float": {
      const time = timeOfSeconds(value);
      return { ...time, ty: zoned(time.ty, zone) };
    }
    case "integer":
    case "boolean":
    case "json":
    case "array":
    case "tuple":
    case "interval":
    case "unknown":
    default: {
      return fail(
        "type_mismatch",
        "toDateTime() takes a date or a date-time text constant.",
      );
    }
  }
};

const wallOf = (env: CompileEnv, value: Lowered, zone?: string): Expr =>
  value.ty.base === "datetime" ? clockOf(env, value, zone) : value.sql;

export const startOf = (
  env: CompileEnv,
  unit: string,
  value: Lowered,
  options: { readonly asDate: boolean; readonly zone?: string },
): Lowered => {
  if (value.ty.base !== "datetime" && value.ty.base !== "date") {
    return fail("type_mismatch", "This function takes a date-time or a date.");
  }
  const truncated = call(
    "date_trunc",
    constant(unit),
    wallOf(env, value, options.zone),
  );
  if (options.asDate) {
    return lowered(
      cast(truncated, "DATE"),
      inAnyYear(ty("date", value.ty.nullable), value.ty),
      [value],
    );
  }
  const zone =
    options.zone ?? (value.ty.base === "datetime" ? value.ty.zone : undefined);
  const reading = zone ?? env.timezone;
  const start = (): Expr => {
    if (value.ty.base === "datetime" && unit === "hour") {
      return value.ty.anyYear === true
        ? startOfHourInAnyYear(reading, value.sql)
        : startOfHour(env, reading, value.sql);
    }
    return value.ty.base === "datetime" &&
      unit === "day" &&
      value.ty.anyYear !== true &&
      !engineConverts(env, reading, value.sql)
      ? startOfDay(env, reading, value.sql)
      : instantOf(env, reading, truncated, value.ty);
  };
  const started = lowered(
    start(),
    inAnyYear(
      value.ty.showsOffset === false && options.zone === undefined
        ? serverTime(secondsTy(value.ty.nullable))
        : zoned(secondsTy(value.ty.nullable), zone),
      value.ty,
    ),
    [value],
  );
  return unit === "day" ? { ...started, startsDayIn: reading } : started;
};

export const startOfSundayWeek = (env: CompileEnv, value: Lowered): Lowered => {
  if (value.ty.base !== "datetime" && value.ty.base !== "date") {
    return fail(
      "type_mismatch",
      "toStartOfWeek() takes a date-time or a date.",
    );
  }
  const day: Expr = { kind: "interval", value: constant(1n), unit: "day" };
  const shifted = {
    kind: "binary",
    op: "+",
    left: cast(wallOf(env, value), "TIMESTAMP"),
    right: day,
  } as const;
  const monday = call("date_trunc", constant("week"), shifted);
  return lowered(
    cast({ kind: "binary", op: "-", left: monday, right: day }, "DATE"),
    inAnyYear(ty("date", value.ty.nullable), value.ty),
    [value],
  );
};

export const today = (env: CompileEnv): Lowered => {
  const now = parseWall(env.now) ?? 0n;
  return lowered(
    cast(constant(dayOf(wallAt(env.timezone, now))), "DATE"),
    ty("date"),
  );
};
