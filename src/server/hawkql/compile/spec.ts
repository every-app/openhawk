import type { Call, Expr } from "../ast.ts";
import { binary, call, constant, fail } from "./context.ts";
import type { Lowering } from "./lower-expr.ts";
import type { Lowered, Ty } from "./types.ts";
import { holdsTuple, isText, isTime, lowered, ty } from "./types.ts";
import { checkedZone } from "./zoned.ts";

export type Recur = (expr: Expr) => Lowered;

export interface Spec {
  readonly min: number;
  readonly max: number;
  readonly aggregate?: true;
  readonly params?: true;
  readonly lower: (
    args: readonly Lowered[],
    lowering: Lowering,
    node: Call,
  ) => Lowered;
}

export const need = (args: readonly Lowered[], index: number): Lowered => {
  const value = args[index];
  if (value === undefined) {
    throw new Error("arity was checked");
  }
  return value;
};

export const zoneArg = (
  args: readonly Lowered[],
  index: number,
): string | undefined => {
  const value = args[index];
  if (value === undefined) {
    return undefined;
  }
  if (value.sql.kind !== "constant" || typeof value.sql.value !== "string") {
    return fail(
      "invalid_timezone",
      "The time zone must be a text constant like 'America/New_York'.",
    );
  }
  return checkedZone(value.sql.value);
};

export const plainCall =
  (name: string, type: (args: readonly Lowered[]) => Ty) =>
  (args: readonly Lowered[]): Lowered =>
    lowered(call(name, ...args.map((arg) => arg.sql)), type(args), args);

export const anyNullable = (args: readonly Lowered[]) =>
  args.some((arg) => arg.ty.nullable);

export const text = (args: readonly Lowered[], position: number): Lowered => {
  const value = need(args, position);
  if (value.ty.base !== "string" && value.ty.base !== "null") {
    return fail(
      "type_mismatch",
      "This function takes text; wrap other values in toString().",
    );
  }
  return value;
};

export const caseWhen = (test: Expr, result: Expr): Expr => ({
  kind: "case",
  whens: [{ condition: test, result }],
});

const notCondition = (what: string): never =>
  fail(
    "type_mismatch",
    `${what} takes a condition, such as event = 'signup' or properties.paid = true.`,
  );

export const asCondition = (what: string, value: Lowered): Lowered => {
  if (isText(value.ty) || isTime(value.ty) || holdsTuple(value.ty)) {
    return notCondition(what);
  }
  return value.ty.base === "float"
    ? {
        ...value,
        sql: binary("!=", value.sql, constant(0)),
        ty: ty("boolean", value.ty.nullable),
      }
    : value;
};

export const conditionIn = (
  clause: string,
  expr: Expr | undefined,
  lower: Recur,
): Lowered | undefined =>
  expr === undefined ? undefined : asCondition(clause, lower(expr));

export const conditionOf = (what: string, value: Lowered): Expr => {
  const { sql, ty: type } = value;
  if (type.byte === true) {
    return sql.kind === "constant"
      ? constant(sql.value !== 0n)
      : binary("!=", sql, constant(0n));
  }
  switch (type.base) {
    case "boolean":
    case "null":
    case "unknown": {
      return sql;
    }
    case "string":
    case "integer":
    case "float":
    case "datetime":
    case "date":
    case "json":
    case "array":
    case "tuple":
    case "interval":
    default: {
      return notCondition(what);
    }
  }
};
