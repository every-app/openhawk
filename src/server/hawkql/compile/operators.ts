import type { Binary, BinaryOp, Cast, Expr, InList, Interval } from "../ast.ts";
import {
  alignItem,
  alignTimes,
  compareDays,
  readsAsSent,
  sentBesideEmpty,
  sentText,
} from "./align-times.ts";
import { notArray, notArrays } from "./arrays.ts";
import type { CompareOp } from "./compare.ts";
import {
  checkComparable,
  compare,
  compareValues,
  nullForNaN,
  sameUuids,
} from "./compare.ts";
import {
  and,
  binary,
  cast,
  coalesce,
  constant,
  fail,
  isNull,
  or,
} from "./context.ts";
import type { CompileEnv } from "./context.ts";
import { timeAsNumber } from "./date-functions.ts";
import { textConstant, toDate, toDateTime, toText } from "./dates.ts";
import { lowerCall } from "./functions.ts";
import { lowerInSubquery } from "./in-subquery.ts";
import { intervalOf } from "./intervals.ts";
import { LIKE_OPS, likePattern } from "./like-pattern.ts";
import type { Lowering } from "./lower-expr.ts";
import { personIdSides } from "./person-ids.ts";
import { besideBooleans, booleanSides } from "./property-booleans.ts";
import { shiftTime } from "./shift-time.ts";
import type { Recur } from "./spec.ts";
import { typedConstants } from "./typed-constants.ts";
import type { Lowered } from "./types.ts";
import {
  booleanAsInteger,
  boolTy,
  byteTy,
  CAST_TARGETS,
  isNullConstant,
  isNumeric,
  lowered,
  ty,
} from "./types.ts";

const COMPARE_OPS: ReadonlySet<BinaryOp> = new Set<BinaryOp>([
  "=",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "like",
  "not like",
  "ilike",
  "not ilike",
  "=~",
  "!~",
  "=~*",
  "!~*",
]);

const REGEX_OPS: ReadonlySet<BinaryOp> = new Set<BinaryOp>([
  "=~",
  "!~",
  "=~*",
  "!~*",
]);

const textual = (value: Lowered) =>
  value.ty.base === "string" || value.ty.base === "null";

const isCompareOp = (op: BinaryOp): op is CompareOp => COMPARE_OPS.has(op);

const loose = (value: Lowered) =>
  isNumeric(value.ty) ||
  value.ty.base === "null" ||
  value.ty.base === "unknown";

type ArithmeticOp = "+" | "-" | "*" | "/" | "%";

const arithmetic = (
  env: CompileEnv,
  op: ArithmeticOp,
  left: Lowered,
  right: Lowered,
): Lowered => {
  const nullable = left.ty.nullable || right.ty.nullable;
  const dated = left.ty.base === "datetime" || left.ty.base === "date";
  if (dated && (op === "+" || op === "-") && right.ty.base === "interval") {
    return shiftTime(env, op, left, right);
  }
  if (!loose(left) || !loose(right)) {
    return fail(
      "type_mismatch",
      `Operator ${op} needs numbers (or a date and an INTERVAL).`,
    );
  }
  if (op === "/") {
    const divisor = right.sql.kind === "constant" ? right.sql.value : 0;
    return lowered(
      binary("/", cast(left.sql, "DOUBLE"), right.sql),
      {
        ...ty("float", nullable),
        ...(Number(divisor) === 0 ? { maybeNaN: true } : {}),
      },
      [left, right],
    );
  }
  const base =
    left.ty.base === "float" || right.ty.base === "float" ? "float" : "integer";
  const byte = op === "%" && base === "integer" && right.ty.byte === true;
  return lowered(
    binary(op, left.sql, right.sql),
    byte ? byteTy(nullable) : ty(base, nullable),
    [left, right],
  );
};

const lowerCompare = (
  lowering: Lowering,
  op: CompareOp,
  left: Lowered,
  operand: Lowered,
): Lowered => {
  const right = LIKE_OPS.has(op) ? likePattern(operand) : operand;
  if (REGEX_OPS.has(op) && (!textual(left) || !textual(right))) {
    return fail(
      "type_mismatch",
      `Operator ${op} takes text; wrap other values in toString().`,
    );
  }
  if (lowering.joinConstraint === true) {
    const nullable = left.ty.nullable || right.ty.nullable;
    return lowered(compareValues(op, left, right), ty("boolean", nullable), [
      left,
      right,
    ]);
  }
  return lowered(compare(op, left, right), ty("boolean"), [left, right]);
};

export const lowerBinary = (
  lowering: Lowering,
  expr: Binary,
  read: Recur,
): Lowered => {
  const recur = notArrays("This comparison or operator", read);
  const { op } = expr;
  if (op === "||") {
    return lowerCall(
      lowering,
      {
        kind: "call",
        name: "concat",
        args: [expr.left, expr.right],
        distinct: false,
      },
      recur,
    );
  }
  const { env } = lowering.state;
  const given = personIdSides(
    lowering.state,
    recur(expr.left),
    recur(expr.right),
  );
  const sides = op === "=" || op === "!=" ? sentBesideEmpty(...given) : given;
  const textOp = LIKE_OPS.has(op) || REGEX_OPS.has(op);
  const sent = sentText(sides[0]) ?? sentText(sides[1]);
  if (textOp && sent !== undefined) {
    return fail(
      "type_mismatch",
      `Operator ${op} takes text; wrap a date in toString(). ${readsAsSent(sent)}`,
    );
  }
  if (isCompareOp(op)) {
    const days = compareDays(env, op, ...sides);
    if (days !== undefined) {
      return lowerCompare(lowering, days.op, days.left, days.right);
    }
  }
  const aligned = alignTimes(env, ...sides);
  const [left, right] = textOp
    ? aligned
    : sameUuids(
        ...(COMPARE_OPS.has(op) ? typedConstants(...aligned) : aligned),
      );
  if (LIKE_OPS.has(op) && [left, right].some((side) => isNumeric(side.ty))) {
    return fail(
      "type_mismatch",
      `Operator ${op} takes text; wrap a number in toString().`,
    );
  }
  if (isCompareOp(op)) {
    const truths = LIKE_OPS.has(op) ? undefined : booleanSides(left, right);
    if (truths !== undefined) {
      return lowerCompare(lowering, op, ...truths);
    }
    checkComparable(left, right);
    if (isNumeric(left.ty) || isNumeric(right.ty)) {
      return lowerCompare(
        lowering,
        op,
        booleanAsInteger(left),
        booleanAsInteger(right),
      );
    }
    return lowerCompare(lowering, op, left, right);
  }
  if (op === "is distinct from" || op === "is not distinct from") {
    checkComparable(left, right);
    return lowered(
      { kind: "binary", op, left: left.sql, right: right.sql },
      ty("boolean"),
      [left, right],
    );
  }
  return arithmetic(env, op, left, right);
};

const besideEmptyTexts = (
  value: Lowered,
  list: readonly Lowered[],
): readonly [Lowered, readonly Lowered[]] => {
  const times = list.filter((item) => textConstant(item) !== "");
  return times.length === 0
    ? [sentText(value) ?? value, list]
    : [value, sentText(value) === undefined ? list : times];
};

export const lowerIn = (
  lowering: Lowering,
  expr: InList,
  read: Recur,
): Lowered => {
  const recur = notArrays("This comparison or operator", read);
  const subject = besideBooleans(recur(expr.expr), expr.list);
  if ("kind" in expr.list) {
    return lowerInSubquery(lowering, subject, expr.list, expr.negated);
  }
  const [value, list] = besideEmptyTexts(
    subject,
    expr.list.map((item) => recur(item)),
  );
  const items = list.map((item) => {
    const [, listed] = personIdSides(lowering.state, value, item);
    const aligned = alignItem(lowering.state.env, value, listed);
    return sameUuids(...typedConstants(value, aligned))[1];
  });
  for (const item of items) {
    checkComparable(value, item);
  }
  const nonNull = items.filter((item) => !isNullConstant(item));
  const nullable =
    value.ty.nullable || nonNull.some((item) => item.ty.nullable);
  const membership = (negated: boolean): Expr => {
    const listed: Expr =
      nonNull.length === 0
        ? constant(negated)
        : {
            kind: "in",
            expr: value.sql,
            list: nonNull.map((item) => item.sql),
            negated,
          };
    return nullable ? coalesce(listed, constant(negated)) : listed;
  };
  if (nonNull.length === items.length) {
    return lowered(membership(expr.negated), ty("boolean"), [value, ...items]);
  }
  const sql = expr.negated
    ? and(isNull(value.sql, true), membership(true))
    : or(membership(false), isNull(value.sql));
  return lowered(sql, ty("boolean"), [value, ...items]);
};

const SQL_TYPES: Readonly<Record<string, string>> = {
  integer: "BIGINT",
  float: "DOUBLE",
  boolean: "BOOLEAN",
};

export const lowerCast = (
  lowering: Lowering,
  expr: Cast,
  recur: Recur,
): Lowered => {
  const target = CAST_TARGETS.get(expr.type.toLowerCase());
  if (target === undefined) {
    return fail(
      "unsupported_syntax",
      `Unsupported type cast to '${expr.type}'.`,
      expr.position,
    );
  }
  if (expr.tryCast) {
    return fail(
      "unsupported_syntax",
      "TRY_CAST isn't supported yet; use toFloat() or toInt().",
      expr.position,
    );
  }
  const given = notArray("CAST", recur(expr.expr));
  const inner =
    target === "integer" || target === "boolean" ? nullForNaN(given) : given;
  const { env } = lowering.state;
  switch (target) {
    case "string": {
      return toText(env, inner);
    }
    case "date": {
      return toDate(env, inner);
    }
    case "datetime": {
      return toDateTime(env, inner);
    }
    case "boolean": {
      if (inner.ty.base === "string") {
        return fail(
          "unsupported_syntax",
          "Casting text to Bool isn't supported; compare it with 'true' instead.",
          expr.position,
        );
      }
      break;
    }
    case "integer":
    case "float": {
      if (inner.ty.base === "datetime" || inner.ty.base === "date") {
        return timeAsNumber(inner, target);
      }
      break;
    }
    case "array":
    case "tuple":
    case "interval":
    case "json":
    case "null":
    case "unknown":
    default: {
      break;
    }
  }
  const sqlType = SQL_TYPES[target] ?? "VARCHAR";
  const { nullable } = inner.ty;
  return lowered(
    {
      kind: "cast",
      expr: inner.sql,
      type: sqlType,
      tryCast: false,
      ...(inner.ty.base === "string" ? { canFail: true } : {}),
    },
    target === "boolean" ? boolTy(nullable) : ty(target, nullable),
    [inner],
  );
};

export const lowerInterval = (expr: Interval, recur: Recur): Lowered =>
  intervalOf(recur(expr.value), expr.unit);
