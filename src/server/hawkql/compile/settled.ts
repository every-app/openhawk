import { cast, coalesce, constant } from "./context.ts";
import { typeDefault } from "./fields.ts";
import type { Base, Lowered } from "./types.ts";

const EMPTY_VALUES: ReadonlySet<Base> = new Set<Base>([
  "string",
  "integer",
  "float",
  "boolean",
]);

const NOT_A_NUMBER = cast(constant("NaN"), "DOUBLE");

export const settled = (value: Lowered): Lowered => {
  const { whenEmpty, ...type } = value.ty;
  if (whenEmpty !== "default" || !EMPTY_VALUES.has(type.base)) {
    return value;
  }
  const fallback = typeDefault(value.ty);
  return fallback === undefined
    ? value
    : {
        ...value,
        sql: coalesce(value.sql, fallback),
        ty: { ...type, nullable: false },
      };
};

export const settledInside = (value: Lowered): Lowered => {
  const { whenEmpty, ...type } = value.ty;
  return whenEmpty === "nan"
    ? {
        ...value,
        sql: coalesce(value.sql, NOT_A_NUMBER),
        ty: { ...type, nullable: false, maybeNaN: true },
      }
    : settled(value);
};
