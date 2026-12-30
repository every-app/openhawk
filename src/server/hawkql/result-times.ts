import { localTime } from "./compile/timezone.ts";
import type { Ty } from "./compile/types.ts";
import { unpackTuple } from "./unpack.ts";

type Rows = readonly (readonly unknown[])[];

const FRACTION = /\.(?<digits>\d+)Z$/u;
const NO_MICROS = "000000";

const inMicros = (instant: string): string => {
  const digits = FRACTION.exec(instant)?.groups?.["digits"];
  if (digits === undefined) {
    return instant;
  }
  const micros = digits
    .slice(0, NO_MICROS.length)
    .padEnd(NO_MICROS.length, "0");
  const second = instant.slice(0, -`.${digits}Z`.length);
  return micros === NO_MICROS ? `${second}Z` : `${second}.${micros}Z`;
};

const inZone = (type: Ty, value: unknown, timezone: string): unknown => {
  if (
    type.base === "boolean" &&
    type.printsAsWord !== true &&
    typeof value === "boolean"
  ) {
    return Number(value);
  }
  if (type.base === "datetime" && typeof value === "string") {
    const time = localTime(type.zone ?? timezone, inMicros(value));
    return type.showsOffset === false ? time.replace(/Z$/u, "") : time;
  }
  if (type.base === "tuple" && typeof value === "string") {
    return unpackTuple(type, value).map((each, index) => {
      const item = type.items?.[index];
      return item === undefined ? each : inZone(item, each, timezone);
    });
  }
  const { item } = type;
  return item !== undefined && Array.isArray(value)
    ? value.map((each) => inZone(item, each, timezone))
    : value;
};

export const inTimezone = (
  types: readonly Ty[],
  rows: Rows,
  timezone: string,
): Rows =>
  rows.map((row) =>
    row.map((value, index) => {
      const type = types[index];
      return type === undefined ? value : inZone(type, value, timezone);
    }),
  );
