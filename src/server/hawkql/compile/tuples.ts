import type { Expr } from "../ast.ts";
import { constant, fail, isNull } from "./context.ts";
import { joinedFields, packBaseOf, packedField } from "./pack-field.ts";
import { NULL_FIELD } from "./pack-plan.ts";
import type { Spec } from "./spec.ts";
import { checkTupleSize } from "./tuple-size.ts";
import type { Lowered, Ty } from "./types.ts";
import { holdsTuple, isNullConstant, lowered } from "./types.ts";

type Item = Pick<Lowered, "sql" | "ty">;

const COLLECTORS: ReadonlySet<string> = new Set([
  "groupArray",
  "groupArrayIf",
  "groupUniqArray",
  "groupUniqArrayIf",
]);
const MEASURES: ReadonlySet<string> = new Set(["length", "empty", "notempty"]);

const packedItem = (item: Item): Expr => {
  const { sql, ty } = item;
  if (ty.base === "null") {
    return isNullConstant(item)
      ? constant(NULL_FIELD)
      : packedField(sql, "integer");
  }
  const base = packBaseOf(ty);
  if (base === undefined) {
    return fail(
      "type_mismatch",
      "tuple() takes text, numbers, booleans, dates, tuples, and arrays of text or tuples.",
    );
  }
  const field = packedField(sql, base);
  return base === "array"
    ? {
        kind: "case",
        whens: [{ condition: isNull(sql), result: constant(NULL_FIELD) }],
        otherwise: field,
      }
    : field;
};

export const tupleSql = (items: readonly Item[]): Expr =>
  joinedFields(items.map((item) => packedItem(item)));

const tupleTy = (items: readonly Ty[]): Ty => ({
  base: "tuple",
  nullable: false,
  items,
});

export const TUPLE_SPECS: Readonly<Record<string, Spec>> = {
  tuple: {
    min: 1,
    max: 99,
    lower: (args) =>
      lowered(
        tupleSql(args),
        checkTupleSize(tupleTy(args.map(({ ty }) => ty))),
        args,
      ),
  },
};

const refuse = (what: string): never =>
  fail(
    "unsupported_syntax",
    `${what}. Tuples can only be selected, grouped, put in another tuple, or collected with groupArray() or groupUniqArray().`,
  );

const allows = (parent: Expr, child: Expr, { ty }: Lowered): boolean =>
  parent.kind === "call" &&
  (parent.name === "tuple" ||
    (ty.base === "tuple"
      ? COLLECTORS.has(parent.name) && child === parent.args[0]
      : MEASURES.has(parent.name.toLowerCase())));

export const checkTupleUse = (
  parent: Expr,
  child: Expr,
  value: Lowered,
): Lowered =>
  !holdsTuple(value.ty) || allows(parent, child, value)
    ? value
    : refuse(
        parent.kind === "call"
          ? `${parent.name}() can't take a tuple`
          : "A tuple can't be used here",
      );

export const sortable = (value: Lowered): Lowered =>
  holdsTuple(value.ty) ? refuse("ORDER BY can't take a tuple") : value;
