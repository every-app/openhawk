import type { Constant, Expr, Field, Index, SelectQuery } from "../ast.ts";
import { arrayElement, isArray, lowerArrayLiteral } from "./arrays.ts";
import { lowerBetween } from "./between.ts";
import { lowerCase } from "./case-when.ts";
import type { Column, CompileState, Scope } from "./context.ts";
import { fail, isNull } from "./context.ts";
import { resolveField } from "./fields.ts";
import { lowerCall } from "./functions.ts";
import { onSessions, sessionsOnly } from "./lazy-session.ts";
import { lowerBinary, lowerCast, lowerIn, lowerInterval } from "./operators.ts";
import { checkPersonIdUse } from "./person-ids.ts";
import { settled, settledInside } from "./settled.ts";
import { asCondition } from "./spec.ts";
import { checkTupleUse } from "./tuples.ts";
import type { Lowered, Ty } from "./types.ts";
import { boolTy, byteTy, isNumeric, lowered, NULL_TY, ty } from "./types.ts";

export interface SubqueryResult {
  readonly query: SelectQuery;
  readonly columns: readonly Pick<Column, "internal" | "ty">[];
  readonly fromTotal: boolean;
}

export interface Lowering {
  readonly state: CompileState;
  readonly scope: Scope;
  readonly subquery: (query: SelectQuery) => SubqueryResult;
  readonly joinConstraint?: boolean;
}

const MOST_BYTE = 255n;

const constantTy = (value: Constant): Ty => {
  if (typeof value.value === "string") {
    return ty("string");
  }
  if (typeof value.value === "bigint") {
    return value.value >= 0n && value.value <= MOST_BYTE
      ? byteTy()
      : ty("integer");
  }
  if (typeof value.value === "number") {
    return ty("float");
  }
  return typeof value.value === "boolean" ? ty("boolean") : NULL_TY;
};

const lowerSubquery = (lowering: Lowering, query: SelectQuery): Lowered => {
  const result = lowering.subquery(query);
  const [only] = result.columns;
  if (result.columns.length !== 1 || only === undefined) {
    return fail(
      "syntax_error",
      "A subquery used as a value must return one column.",
    );
  }
  return lowered(
    { kind: "subquery", query: result.query },
    { ...only.ty, nullable: true },
  );
};

const logicalTy = (parts: readonly Lowered[]): Ty => {
  const nullable = parts.some((part) => part.ty.nullable);
  return parts.some((part) => part.ty.printsAsWord === true)
    ? boolTy(nullable)
    : ty("boolean", nullable);
};

const lowerLogical = (
  expr: Expr & { kind: "logical" },
  recur: (child: Expr) => Lowered,
): Lowered => {
  const parts = expr.exprs.map((item) =>
    asCondition(expr.op.toUpperCase(), recur(item)),
  );
  return lowered(
    { kind: "logical", op: expr.op, exprs: parts.map((part) => part.sql) },
    logicalTy(parts),
    parts,
  );
};

const lowerNegate = (inner: Lowered): Lowered => {
  if (
    !isNumeric(inner.ty) &&
    inner.ty.base !== "null" &&
    inner.ty.base !== "unknown"
  ) {
    return fail("type_mismatch", "Only numbers can be negated.");
  }
  return lowered(
    { kind: "negate", expr: inner.sql },
    { ...inner.ty, byte: false },
    [inner],
  );
};

const indexedField = (expr: Index): Field => {
  const keys: string[] = [];
  let base: Expr = expr;
  while (base.kind === "index") {
    const { index } = base;
    if (index.kind !== "constant" || typeof index.value !== "string") {
      break;
    }
    keys.unshift(index.value);
    base = base.expr;
  }
  return base.kind === "field"
    ? { ...base, chain: [...base.chain, ...keys] }
    : fail(
        "unsupported_syntax",
        "[] works only with a property name in quotes, as in properties['key'].",
      );
};

const lowerIndex = (expr: Index, recur: (child: Expr) => Lowered): Lowered => {
  const { index } = expr;
  if (index.kind === "constant" && typeof index.value === "string") {
    return recur(indexedField(expr));
  }
  const value = recur(expr.expr);
  return isArray(value)
    ? arrayElement(value, recur(index))
    : recur(indexedField(expr));
};

export const lowerExpr = (lowering: Lowering, expr: Expr): Lowered => {
  const recur = (child: Expr) =>
    settledInside(
      checkTupleUse(
        expr,
        child,
        checkPersonIdUse(expr, child, lowerExpr(lowering, child)),
      ),
    );
  switch (expr.kind) {
    case "constant": {
      return lowered(expr, constantTy(expr));
    }
    case "field": {
      const value = resolveField(
        lowering.state,
        lowering.scope,
        expr.chain,
        expr.position,
      );
      return expr.stored === true ? (value.stored ?? value) : value;
    }
    case "placeholder": {
      const bound = lowering.state.env.params?.get(expr.chain.join("."));
      if (bound !== undefined) {
        return recur(
          sessionsOnly(lowering.scope.relations) ? onSessions(bound) : bound,
        );
      }
      return fail(
        "unsupported_syntax",
        `{${expr.chain.join(".")}} has no value. Send it in the query's values.`,
        expr.position,
      );
    }
    case "star": {
      return fail(
        "syntax_error",
        "* is only allowed as a column or in count(*).",
        expr.position,
      );
    }
    case "call": {
      return lowerCall(lowering, expr, recur);
    }
    case "binary": {
      return lowerBinary(lowering, expr, recur);
    }
    case "logical": {
      return lowerLogical(expr, recur);
    }
    case "not": {
      const inner = asCondition("NOT", recur(expr.expr));
      return lowered({ kind: "not", expr: inner.sql }, logicalTy([inner]), [
        inner,
      ]);
    }
    case "negate": {
      return lowerNegate(recur(expr.expr));
    }
    case "isNull": {
      const inner = recur(expr.expr);
      return lowered(isNull(inner.sql, expr.negated), ty("boolean"), [inner]);
    }
    case "between": {
      return lowerBetween(lowering, expr, recur);
    }
    case "in": {
      return lowerIn(lowering, expr, recur);
    }
    case "case": {
      return lowerCase(lowering.state.env, expr, recur);
    }
    case "cast": {
      return lowerCast(lowering, expr, recur);
    }
    case "interval": {
      return lowerInterval(expr, recur);
    }
    case "index": {
      return lowerIndex(expr, recur);
    }
    case "array": {
      return lowerArrayLiteral(expr.items.map((item) => recur(item)));
    }
    case "tuple": {
      return fail(
        "unsupported_syntax",
        "(a, b) is only allowed after IN; write tuple(a, b) for a tuple.",
      );
    }
    case "subquery": {
      return lowerSubquery(lowering, expr.query);
    }
    case "alias": {
      return fail(
        "unsupported_syntax",
        "Aliases are only allowed on SELECT columns.",
        expr.position,
      );
    }
    case "columnRef":
    case "hidden":
    default: {
      return fail("syntax_error", "Unexpected expression.");
    }
  }
};

export const lowerSettled = (
  lowering: Lowering,
  expr: Expr,
  select: SelectQuery,
): Lowered =>
  (select === lowering.state.outermost ? settled : settledInside)(
    lowerExpr(lowering, expr),
  );
