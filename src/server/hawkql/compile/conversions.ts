import type { Expr } from "../ast.ts";
import { and, call, cast, constant, fail } from "./context.ts";
import type { Lowered } from "./types.ts";
import { booleanAsInteger, lowered, ty } from "./types.ts";

const FLOAT_TEXT = "^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$";
const INTEGER_TEXT = "^[+-]?0*[0-9]{1,18}$";
const NINETEEN_DIGITS = "0*[1-9][0-9]{18}$";
const MAX_INT64 = "9223372036854775807";
const MIN_INT64_DIGITS = "9223372036854775808";

const matches = (text: Expr, pattern: string): Expr =>
  call("regex_match", text, constant(pattern));

const only = (condition: Expr, value: Expr): Expr => ({
  kind: "case",
  whens: [{ condition, result: value }],
});

const finite = (value: Expr): Expr =>
  only(
    {
      kind: "binary",
      op: "<=",
      left: call("abs", value),
      right: constant(Number.MAX_VALUE),
    },
    value,
  );

const inInt64 = (value: Expr): Expr =>
  and(
    {
      kind: "binary",
      op: ">=",
      left: value,
      right: constant(-9_223_372_036_854_775_808),
    },
    {
      kind: "binary",
      op: "<",
      left: value,
      right: constant(9_223_372_036_854_775_808),
    },
  );

export const wholePart = (value: Expr): Expr =>
  cast(only(inInt64(value), call("trunc", value)), "BIGINT");

export const textToFloat = (text: Expr): Expr =>
  finite(cast(only(matches(text, FLOAT_TEXT), text), "DOUBLE"));

const textToInt = (text: Expr): Expr => {
  const digits = call("ltrim", text, constant("+-0"));
  const nineteen = (sign: string, most: string): Expr =>
    and(matches(text, `^${sign}${NINETEEN_DIGITS}`), {
      kind: "binary",
      op: "<=",
      left: digits,
      right: constant(most),
    });
  const integer: Expr = {
    kind: "logical",
    op: "or",
    exprs: [
      matches(text, INTEGER_TEXT),
      nineteen("[+]?", MAX_INT64),
      nineteen("-", MIN_INT64_DIGITS),
    ],
  };
  return cast(only(integer, text), "BIGINT");
};

const textOf = (value: Lowered): Expr | undefined => {
  const { sql, ty: type } =
    value.ty.base === "datetime" ? (value.stored ?? value) : value;
  return type.base === "string" ? sql : undefined;
};

export const toFloat = (value: Lowered): Lowered => {
  const text = textOf(value);
  if (text !== undefined) {
    return lowered(textToFloat(text), ty("float", true), [value]);
  }
  switch (value.ty.base) {
    case "integer":
    case "null": {
      return lowered(cast(value.sql, "DOUBLE"), ty("float", true), [value]);
    }
    case "float": {
      return lowered(
        value.property === undefined ? finite(value.sql) : value.sql,
        ty("float", true),
        [value],
      );
    }
    case "boolean": {
      return toFloat(booleanAsInteger(value));
    }
    case "string":
    case "datetime":
    case "date":
    case "json":
    case "array":
    case "tuple":
    case "interval":
    case "unknown":
    default: {
      return fail("type_mismatch", "toFloat() takes text or a number.");
    }
  }
};

export const toInt = (value: Lowered): Lowered => {
  const text = textOf(value);
  if (text !== undefined) {
    return lowered(textToInt(text), ty("integer", true), [value]);
  }
  switch (value.ty.base) {
    case "integer":
    case "null": {
      return { ...value, ty: ty("integer", true) };
    }
    case "float": {
      const whole: Expr = {
        kind: "binary",
        op: "=",
        left: call("trunc", value.sql),
        right: value.sql,
      };
      return lowered(
        cast(only(and(inInt64(value.sql), whole), value.sql), "BIGINT"),
        ty("integer", true),
        [value],
      );
    }
    case "boolean": {
      return lowered(booleanAsInteger(value).sql, ty("integer", true), [value]);
    }
    case "string":
    case "datetime":
    case "date":
    case "json":
    case "array":
    case "tuple":
    case "interval":
    case "unknown":
    default: {
      return fail("type_mismatch", "toInt() takes text or a number.");
    }
  }
};
