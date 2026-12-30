import type { Expr } from "../ast.ts";
import { call, cast, coalesce, constant } from "./context.ts";
import type { PackBase } from "./pack-plan.ts";
import {
  FIELD_SEPARATOR,
  LIST_MARKS,
  NULL_FIELD,
  PACKED_TIMES,
} from "./pack-plan.ts";
import type { Ty } from "./types.ts";

const PACKABLE: ReadonlySet<string> = new Set([
  "string",
  "integer",
  "float",
  "boolean",
  "datetime",
  "date",
  "array",
]);

const isPackBase = (base: string): base is PackBase => PACKABLE.has(base);

const isPackedText = (base: string | undefined): boolean =>
  base === "string" || base === "tuple";

export const packBaseOf = ({ base, item }: Ty): PackBase | undefined => {
  if (base === "json" || base === "tuple") {
    return "string";
  }
  return isPackBase(base) && (base !== "array" || isPackedText(item?.base))
    ? base
    : undefined;
};

const packed = (value: Expr, base: PackBase): Expr => {
  if (base === "array") {
    const list = call(
      "concat",
      cast(coalesce(call("array_length", value), constant(0n)), "VARCHAR"),
      constant(FIELD_SEPARATOR),
      ...LIST_MARKS.map((mark) => call("array_text", value, constant(mark))),
    );
    return call("encode", list, constant("hex"));
  }
  const time = PACKED_TIMES[base];
  if (base !== "string" && time === undefined) {
    return cast(value, "VARCHAR");
  }
  const text =
    time === undefined ? value : call("format_time", value, constant(time));
  return call("encode", text, constant("hex"));
};

export const packedField = (value: Expr, base: PackBase): Expr =>
  coalesce(packed(value, base), constant(NULL_FIELD));

export const joinedFields = (fields: readonly Expr[]): Expr =>
  call(
    "concat",
    ...fields.flatMap((field, index) =>
      index === 0 ? [field] : [constant(FIELD_SEPARATOR), field],
    ),
  );
