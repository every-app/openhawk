import type { Expr, SelectQuery } from "../ast.ts";
import {
  binary,
  call,
  cast,
  coalesce,
  constant,
  fail,
  fresh,
  isNull,
} from "./context.ts";
import { typeDefault } from "./fields.ts";
import type { Lowering } from "./lower-expr.ts";
import { isUtc } from "./timezone.ts";
import type { Base, Lowered, Ty } from "./types.ts";
import { lowered, ty } from "./types.ts";
import { withoutRepeats } from "./without-repeats.ts";

const KEYED: ReadonlyMap<Base, string> = new Map<Base, string>([
  ["string", "VARCHAR"],
  ["integer", "BIGINT"],
  ["float", "DOUBLE"],
  ["boolean", "BOOLEAN"],
  ["datetime", "TIMESTAMP"],
  ["date", "DATE"],
  ["null", "VARCHAR"],
]);

const present = (value: Expr, type: Ty): Expr => {
  const fallback =
    type.whenEmpty === "default" || (!type.nullable && type.base !== "boolean")
      ? typeDefault(type)
      : undefined;
  return fallback === undefined ? value : coalesce(value, fallback);
};

const keyOf = (read: Expr, type: Ty): Expr => {
  const value = present(read, type);
  const given = cast(value, KEYED.get(type.base) ?? "VARCHAR");
  const typed = type.base === "float" ? binary("+", given, constant(0)) : given;
  return coalesce(
    call(
      "concat",
      coalesce(
        type.base === "string" ? value : cast(typed, "VARCHAR"),
        constant(""),
      ),
      {
        kind: "case",
        whens: [
          ...(type.maybeNaN === true
            ? [{ condition: call("isnan", value), result: constant("e") }]
            : []),
          { condition: isNull(value), result: constant("n") },
        ],
        otherwise: constant("v"),
      },
    ),
    constant(""),
  );
};

const maybeNull = (type: Ty): boolean =>
  type.nullable || type.base === "boolean";

const checkKeys = (left: Ty, right: Ty): void => {
  if (!KEYED.has(left.base) || !KEYED.has(right.base)) {
    fail(
      "type_mismatch",
      "IN (SELECT …) can't compare these values when they may be null; read one property instead.",
    );
  }
  if (
    left.base !== right.base &&
    left.base !== "null" &&
    right.base !== "null"
  ) {
    fail(
      "type_mismatch",
      "Values that may be null need the same type on both sides of IN (SELECT …).",
    );
  }
  if (left.whenEmpty === "unknown" || right.whenEmpty === "unknown") {
    fail(
      "unsupported_syntax",
      "IN (SELECT …) can't use a calculation on an aggregate that may have no rows; give it a value for that case with ifNull(…, …).",
    );
  }
};

export const lowerInSubquery = (
  lowering: Lowering,
  value: Lowered,
  query: SelectQuery,
  negated: boolean,
): Lowered => {
  const result = lowering.subquery(query);
  const [only] = result.columns;
  if (result.columns.length !== 1 || only === undefined) {
    return fail(
      "syntax_error",
      "The subquery after IN must return one column.",
    );
  }
  if (
    only.ty.base !== "null" &&
    value.ty.base !== "null" &&
    only.ty.personId !== value.ty.personId
  ) {
    return fail(
      "type_mismatch",
      "person_id can only be compared with another person_id in IN (SELECT …).",
    );
  }
  if (only.ty.base === "array" || only.ty.base === "tuple") {
    return fail(
      "type_mismatch",
      "The subquery after IN can't return arrays or tuples.",
    );
  }
  if (
    !isUtc(lowering.state.env.timezone) &&
    value.ty.base !== only.ty.base &&
    [value.ty.base, only.ty.base].every(
      (base) => base === "date" || base === "datetime",
    )
  ) {
    return fail(
      "type_mismatch",
      "IN (SELECT …) can't compare a date with a date-time; use toDate(…) on both sides.",
    );
  }
  const list = result.fromTotal ? result.query : withoutRepeats(result.query);
  const found = (expr: Expr, from: SelectQuery): Lowered => ({
    ...lowered({ kind: "in", expr, list: from, negated }, ty("boolean"), [
      value,
    ]),
    inSubquery: true,
    fromTotal: result.fromTotal || value.fromTotal === true,
  });
  const plain = !maybeNull(value.ty) && !maybeNull(only.ty);
  if (plain && !negated) {
    return found(value.sql, list);
  }
  if (!plain) {
    checkKeys(value.ty, only.ty);
  }
  const key = plain ? present : keyOf;
  const alias = fresh(lowering.state, "t");
  return found(key(value.sql, value.ty), {
    kind: "select",
    ctes: [],
    distinct: false,
    columns: [
      {
        kind: "alias",
        expr: key(
          { kind: "columnRef", relation: alias, name: only.internal },
          only.ty,
        ),
        alias: "c0",
      },
    ],
    from: { kind: "subqueryRelation", query: list, alias },
    orderBy: [],
  });
};

export const noInSubquery = (value: Lowered, place: string): Lowered =>
  value.inSubquery === true
    ? fail(
        "unsupported_syntax",
        `IN (SELECT …) can't be used in ${place}. Name it in a subquery first, as in SELECT countIf(found) FROM (SELECT event IN (SELECT …) AS found FROM events).`,
      )
    : value;
