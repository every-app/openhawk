import type { Call, Expr } from "../ast.ts";
import { onlyWhen } from "./aggregates.ts";
import {
  binary,
  call,
  cast,
  coalesce,
  constant,
  fail,
  isNull,
} from "./context.ts";
import { typeDefault } from "./fields.ts";
import type { Lowering } from "./lower-expr.ts";
import { sourceOrder } from "./sorted.ts";
import type { Recur, Spec } from "./spec.ts";
import { caseWhen, need, text } from "./spec.ts";
import { checkTupleSize } from "./tuple-size.ts";
import type { Base, Lowered, Ty } from "./types.ts";
import { arrayTy, isNumeric, lowered, ty, unify } from "./types.ts";

const ELEMENTS: ReadonlySet<Base> = new Set([
  "string",
  "integer",
  "float",
  "boolean",
  "datetime",
  "date",
  "tuple",
]);

export const isArray = (value: Lowered): boolean => value.ty.base === "array";

export const notArray = (what: string, value: Lowered): Lowered =>
  isArray(value)
    ? fail("type_mismatch", `${what} doesn't take an array.`)
    : value;

export const notArrays =
  (what: string, recur: Recur): Recur =>
  (expr) =>
    notArray(what, recur(expr));

const arrayArg = (name: string, args: readonly Lowered[]): Lowered => {
  const value = need(args, 0);
  return isArray(value)
    ? value
    : fail("type_mismatch", `${name}() takes an array.`);
};

const elementOf = (name: string, value: Lowered): Ty =>
  ELEMENTS.has(value.ty.base)
    ? value.ty
    : fail(
        "type_mismatch",
        `${name} takes text, numbers, booleans or dates, not nested arrays.`,
      );

export const lowerArrayLiteral = (items: readonly Lowered[]): Lowered => {
  let item: Ty | undefined;
  for (const value of items) {
    if (value.ty.nullable) {
      return fail(
        "type_mismatch",
        "An array can't hold values that may be null.",
      );
    }
    const next = elementOf("An array", value);
    item = item === undefined ? next : unify(item, next);
    if (item === undefined) {
      return fail("type_mismatch", "An array's values need one type.");
    }
  }
  const asFloat = item?.base === "float";
  return lowered(
    call(
      "array_of",
      ...items.map(({ sql }) => (asFloat ? cast(sql, "DOUBLE") : sql)),
    ),
    arrayTy(item),
    items,
  );
};

const wholeConstant = (
  name: string,
  what: string,
  value: Expr | undefined,
): bigint =>
  value?.kind === "constant" &&
  typeof value.value === "bigint" &&
  value.value > 0n &&
  value.value <= 1_000_000n
    ? value.value
    : fail(
        "unsupported_syntax",
        `${name}() needs a constant ${what} from 1 to 1000000.`,
      );

const slice = (array: Expr, from: bigint, length: bigint): Expr =>
  call("array_slice", array, constant(from), constant(from + length - 1n));

const collect =
  (name: string, distinct: boolean, test: boolean) =>
  (args: readonly Lowered[], lowering: Lowering, node: Call): Lowered => {
    const value = need(args, 0);
    const item = elementOf(`${name}()`, value);
    const kept = test ? onlyWhen(name, value, need(args, 1)) : value;
    const all = coalesce(
      {
        kind: "call",
        name: "array_agg",
        args: [kept.sql],
        distinct,
        ...(distinct
          ? {}
          : { orderBy: sourceOrder(lowering.state, lowering.scope) }),
        filter: { kind: "isNull", expr: kept.sql, negated: true },
      },
      call("array_of"),
    );
    const [most, ...rest] = node.params ?? [];
    if (rest.length > 0) {
      return fail("wrong_arity", `${name}() takes one parameter, a length.`);
    }
    return {
      ...lowered(
        most === undefined
          ? all
          : slice(all, 1n, wholeConstant(name, "length", most)),
        checkTupleSize(arrayTy(item)),
        args,
      ),
      aggregate: true,
    };
  };

const collector = (name: string, distinct: boolean, test: boolean): Spec => ({
  min: test ? 2 : 1,
  max: test ? 2 : 1,
  aggregate: true,
  params: true,
  lower: collect(name, distinct, test),
});

export const arrayLength = (value: Lowered): Lowered =>
  lowered(cast(call("array_length", value.sql), "BIGINT"), ty("integer"), [
    value,
  ]);

export const arrayElement = (value: Lowered, index: Lowered): Lowered => {
  const { item } = value.ty;
  if (index.ty.base !== "integer" || index.ty.nullable) {
    return fail("type_mismatch", "An array position must be a whole number.");
  }
  if (item === undefined) {
    return fail("type_mismatch", "An empty array has no elements to read.");
  }
  if (index.sql.kind === "constant" && index.sql.value === 0n) {
    return fail("type_mismatch", "Array positions start at 1.");
  }
  const read: Expr = { kind: "index", expr: value.sql, index: index.sql };
  const fallback = typeDefault(item);
  return lowered(
    fallback === undefined ? read : coalesce(read, fallback),
    { ...item, nullable: fallback === undefined },
    [value, index],
  );
};

const sameElement = (name: string, array: Lowered, value: Lowered): Expr => {
  const { item } = array.ty;
  if (item === undefined || value.ty.base === "null") {
    return value.sql;
  }
  if (item.base === value.ty.base) {
    return value.sql;
  }
  return isNumeric(item) && isNumeric(value.ty) && item.base === "float"
    ? cast(value.sql, "DOUBLE")
    : fail(
        "type_mismatch",
        `${name}() needs a value of the same type as the array.`,
      );
};

const always = (args: readonly Lowered[], result: Expr): Expr => {
  let sql = result;
  for (const arg of args) {
    sql = {
      kind: "case",
      whens: [{ condition: isNull(arg.sql), result }],
      otherwise: sql,
    };
  }
  return sql;
};

const isEmpty =
  (op: "=" | "!=") =>
  (value: Lowered): Lowered =>
    lowered(
      binary(op, call("array_length", value.sql), constant(0n)),
      ty("boolean"),
      [value],
    );

export const arrayEmpty = isEmpty("=");
export const arrayNotEmpty = isEmpty("!=");

const unary = (name: string, build: (array: Expr) => Expr): Spec => ({
  min: 1,
  max: 1,
  lower: (args) => {
    const value = arrayArg(name, args);
    return lowered(build(value.sql), value.ty, args);
  },
});

export const ARRAY_SPECS: Readonly<Record<string, Spec>> = {
  groupArray: collector("groupArray", false, false),
  groupArrayIf: collector("groupArrayIf", false, true),
  groupUniqArray: collector("groupUniqArray", true, false),
  groupUniqArrayIf: collector("groupUniqArrayIf", true, true),
  has: {
    min: 2,
    max: 2,
    lower: (args) => {
      const array = arrayArg("has", args);
      const value = need(args, 1);
      if (value.ty.base === "null" || array.ty.item === undefined) {
        return lowered(always(args, constant(false)), ty("boolean"), args);
      }
      return lowered(
        coalesce(
          call("array_has", array.sql, sameElement("has", array, value)),
          constant(false),
        ),
        ty("boolean"),
        args,
      );
    },
  },
  indexOf: {
    min: 2,
    max: 2,
    lower: (args) => {
      const array = arrayArg("indexOf", args);
      const value = need(args, 1);
      if (value.ty.base === "null" || array.ty.item === undefined) {
        return lowered(always(args, constant(0n)), ty("integer"), args);
      }
      return lowered(
        coalesce(
          cast(
            call(
              "array_position",
              array.sql,
              sameElement("indexOf", array, value),
            ),
            "BIGINT",
          ),
          constant(0n),
        ),
        ty("integer"),
        args,
      );
    },
  },
  arrayElement: {
    min: 2,
    max: 2,
    lower: (args) =>
      arrayElement(arrayArg("arrayElement", args), need(args, 1)),
  },
  arrayStringConcat: {
    min: 1,
    max: 2,
    lower: (args) => {
      const array = arrayArg("arrayStringConcat", args);
      const separator = args[1];
      if (
        separator !== undefined &&
        (separator.sql.kind !== "constant" ||
          typeof separator.sql.value !== "string")
      ) {
        return fail(
          "unsupported_syntax",
          "arrayStringConcat() needs a constant separator.",
        );
      }
      const { item } = array.ty;
      if (
        item !== undefined &&
        item.base !== "string" &&
        item.base !== "integer"
      ) {
        return fail(
          "type_mismatch",
          "arrayStringConcat() takes an array of text or whole numbers.",
        );
      }
      return lowered(
        call("array_text", array.sql, separator?.sql ?? constant("")),
        ty("string"),
        args,
      );
    },
  },
  arraySort: unary("arraySort", (array) => call("array_sort", array)),
  arrayReverseSort: unary("arrayReverseSort", (array) =>
    call("array_reverse", call("array_sort", array)),
  ),
  arrayDistinct: unary("arrayDistinct", (array) =>
    call("array_distinct", array),
  ),
  arraySlice: {
    min: 3,
    max: 3,
    lower: (args) => {
      const array = arrayArg("arraySlice", args);
      return lowered(
        slice(
          array.sql,
          wholeConstant("arraySlice", "start", need(args, 1).sql),
          wholeConstant("arraySlice", "length", need(args, 2).sql),
        ),
        array.ty,
        args,
      );
    },
  },
  splitByChar: {
    min: 2,
    max: 2,
    lower: (args) => {
      const [separator, value] = [need(args, 0).sql, text(args, 1)];
      if (
        separator.kind !== "constant" ||
        typeof separator.value !== "string" ||
        new TextEncoder().encode(separator.value).length !== 1
      ) {
        return fail(
          "unsupported_syntax",
          "splitByChar() needs a constant separator of one plain character.",
        );
      }
      if (value.ty.base === "null") {
        return fail("type_mismatch", "splitByChar() needs text, not NULL.");
      }
      const source = value.ty.nullable
        ? coalesce(value.sql, constant(""))
        : value.sql;
      return lowered(
        coalesce(
          caseWhen(
            binary("!=", source, constant("")),
            call("array_split", source, separator),
          ),
          call("array_of", constant("")),
        ),
        arrayTy(ty("string")),
        args,
      );
    },
  },
};
