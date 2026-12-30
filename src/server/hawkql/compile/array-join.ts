import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import type { Call, Expr, Relation, Select, SelectQuery } from "../ast.ts";
import { tooComplex } from "../errors.ts";
import { isArray } from "./arrays.ts";
import {
  and,
  binary,
  call,
  coalesce,
  constant,
  fail,
  fresh,
  isNull,
} from "./context.ts";
import { checkExpanded, MAX_NODES, printChecked } from "./expanded.ts";
import { columnGuard } from "./guard.ts";
import type { Lowering } from "./lower-expr.ts";
import type { Recur } from "./spec.ts";
import { firstStored } from "./stored-text.ts";
import type { Lowered } from "./types.ts";
import { lowered, ty } from "./types.ts";

const DIGITS = 10;
const MAX_ARRAY_JOIN = DIGITS * DIGITS;

export interface ArrayJoinSlot {
  joined?: {
    readonly alias: string;
    readonly array: Expr;
    readonly knownLength?: number;
  };
  nodes?: number;
}

const isArrayJoin = (node: Node): node is Call =>
  node.kind === "call" && node.name === "arrayJoin";

const callsArrayJoin = (select: Select): boolean => {
  const stack: Node[] = [
    ...select.columns,
    ...(select.where === undefined ? [] : [select.where]),
    ...(select.groupBy?.kind === "exprs" ? select.groupBy.exprs : []),
    ...(select.having === undefined ? [] : [select.having]),
    ...select.orderBy.map((item) => item.expr),
  ];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (isArrayJoin(node)) {
      return true;
    }
    if (node.kind === "in") {
      stack.push(node.expr, ...("kind" in node.list ? [] : node.list));
    } else if (node.kind !== "subquery") {
      stack.push(...children(node));
    }
  }
  return false;
};

export const arrayJoinSlot = (select: Select): ArrayJoinSlot | undefined =>
  callsArrayJoin(select) ? {} : undefined;

const digits = (alias: string): Relation => ({
  kind: "subqueryRelation",
  alias,
  query: {
    kind: "unionAll",
    ctes: [],
    orderBy: [],
    selects: Array.from({ length: DIGITS }, (_unused, index) => ({
      kind: "select",
      ctes: [],
      distinct: false,
      columns: [{ kind: "alias", expr: constant(BigInt(index)), alias: "d" }],
      orderBy: [],
    })),
  },
});

const digit = (relation: string): Expr => ({
  kind: "columnRef",
  relation,
  name: "d",
});

const series = (): SelectQuery => ({
  kind: "select",
  ctes: [],
  distinct: false,
  columns: [
    {
      kind: "alias",
      expr: binary(
        "+",
        binary(
          "+",
          binary("*", digit("tens"), constant(BigInt(DIGITS))),
          digit("units"),
        ),
        constant(1n),
      ),
      alias: "k",
    },
  ],
  from: {
    kind: "join",
    join: "cross",
    left: digits("tens"),
    right: digits("units"),
  },
  orderBy: [],
});

const arrayLimit = (array: Expr, knownLength: number | undefined): Expr => {
  if (knownLength === undefined) {
    const length = call("array_length", array);
    return {
      kind: "case",
      whens: [
        {
          condition: binary(">", length, constant(BigInt(MAX_ARRAY_JOIN))),
          result: columnGuard(
            `HawkQL arrayJoin() takes arrays of at most ${MAX_ARRAY_JOIN} elements; this query reads a longer one`,
            length,
            "BIGINT",
          ),
        },
      ],
      otherwise: length,
    };
  }
  return constant(BigInt(knownLength));
};

export const withArrayJoin = (
  slot: ArrayJoinSlot | undefined,
  from: Relation | undefined,
  filters: readonly Expr[],
): { relation?: Relation; where?: Expr } => {
  const where = filters.length === 0 ? undefined : and(...filters);
  if (slot === undefined) {
    return {
      ...(from === undefined ? {} : { relation: from }),
      ...(where === undefined ? {} : { where }),
    };
  }
  if (slot.joined === undefined) {
    throw new Error("arrayJoin() was found but never lowered");
  }
  const { alias, array, knownLength } = slot.joined;
  const right: Relation = { kind: "subqueryRelation", query: series(), alias };
  const kept = binary(
    "<=",
    { kind: "columnRef", relation: alias, name: "k" },
    arrayLimit(array, knownLength),
  );
  return {
    relation:
      from === undefined
        ? right
        : { kind: "join", join: "cross", left: from, right },
    where: and(...filters, kept),
  };
};

const textKeys = (keys: readonly Lowered[]): Expr[] =>
  keys.map((key) =>
    key.sql.kind === "constant" && typeof key.sql.value === "string"
      ? key.sql
      : fail(
          "unsupported_syntax",
          "JSONExtractArrayRaw paths must be text constants.",
        ),
  );

const registerArrayJoin = (
  lowering: Lowering,
  slot: ArrayJoinSlot,
  node: Call,
  array: Expr,
  knownLength?: number,
) => {
  const joined = slot.joined ?? {
    alias: fresh(lowering.state, "t"),
    array,
    ...(knownLength === undefined ? {} : { knownLength }),
  };
  const { engine } = lowering.state.env;
  slot.nodes = (slot.nodes ?? 0) + checkExpanded(array, engine);
  if (slot.nodes > MAX_NODES) {
    return tooComplex();
  }
  if (printChecked(joined.array, engine) !== printChecked(array, engine)) {
    return fail(
      "unsupported_syntax",
      "Only one distinct arrayJoin() per SELECT is supported; nest a subquery for another.",
      node.position,
    );
  }
  slot.joined = joined;
  return joined;
};

const constantLength = (array: Expr): number | undefined => {
  if (array.kind === "array") {
    return array.items.length;
  }
  const [separator, text] =
    array.kind === "call" && array.name === "splitByChar" ? array.args : [];
  return separator?.kind === "constant" &&
    typeof separator.value === "string" &&
    text?.kind === "constant" &&
    typeof text.value === "string"
    ? text.value.split(separator.value).length
    : undefined;
};

export const lowerArrayJoin = (
  lowering: Lowering,
  node: Call,
  recur: Recur,
): Lowered => {
  const slot = lowering.scope.arrayJoin;
  const [inner, ...extra] = node.args;
  if (inner === undefined || extra.length > 0) {
    return fail(
      "unsupported_syntax",
      "arrayJoin() takes one array or JSONExtractArrayRaw(…) argument.",
      node.position,
    );
  }
  if (slot === undefined) {
    return fail(
      "unsupported_syntax",
      "arrayJoin() is only supported in a SELECT's own columns and clauses.",
      node.position,
    );
  }
  if (inner.kind === "call" && inner.name === "JSONExtractArrayRaw") {
    if (inner.args.length === 0) {
      return fail(
        "unsupported_syntax",
        "arrayJoin() takes one array or JSONExtractArrayRaw(…) argument.",
        node.position,
      );
    }
    const [source, ...keys] = firstStored(inner.args).map((arg) => recur(arg));
    if (source === undefined) {
      return fail("wrong_arity", "JSONExtractArrayRaw() takes a JSON value.");
    }
    if (source.ty.base !== "string" && source.ty.base !== "json") {
      return fail("type_mismatch", "JSONExtractArrayRaw() takes JSON text.");
    }
    if (source.aggregate || source.window) {
      return fail(
        "unsupported_syntax",
        "arrayJoin() over an aggregate isn't supported; aggregate in a subquery and call arrayJoin() outside it.",
        node.position,
      );
    }
    const array = call("json_array", source.sql, ...textKeys(keys));
    const joined = registerArrayJoin(lowering, slot, node, array);
    return lowered(
      {
        kind: "index",
        expr: {
          kind: "case",
          whens: [{ condition: isNull(source.sql, true), result: array }],
        },
        index: { kind: "columnRef", relation: joined.alias, name: "k" },
      },
      ty("string"),
      [source],
    );
  }
  const value = recur(inner);
  if (!isArray(value)) {
    return fail(
      "unsupported_syntax",
      "arrayJoin() takes an array or JSONExtractArrayRaw(…) argument.",
      node.position,
    );
  }
  if (value.aggregate || value.window) {
    return fail(
      "unsupported_syntax",
      "arrayJoin() over an aggregate isn't supported; aggregate in a subquery and call arrayJoin() outside it.",
      node.position,
    );
  }
  const { item } = value.ty;
  if (item === undefined) {
    return fail(
      "type_mismatch",
      "arrayJoin() can't unnest an empty array literal.",
      node.position,
    );
  }
  const knownLength = constantLength(inner);
  if (knownLength !== undefined && knownLength > MAX_ARRAY_JOIN) {
    return fail(
      "unsupported_syntax",
      `HawkQL arrayJoin() takes arrays of at most ${MAX_ARRAY_JOIN} elements.`,
      node.position,
    );
  }
  const array =
    value.sql.kind === "call"
      ? value.sql
      : coalesce(value.sql, call("array_of"));
  const joined = registerArrayJoin(lowering, slot, node, array, knownLength);
  return lowered(
    {
      kind: "index",
      expr: array,
      index: { kind: "columnRef", relation: joined.alias, name: "k" },
    },
    item,
    [value],
  );
};
