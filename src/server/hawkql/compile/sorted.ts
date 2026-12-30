import { holdsSubquery } from "../ast-walk.ts";
import type {
  Alias,
  Cte,
  Expr,
  OrderExpr,
  Relation,
  Select,
  SelectQuery,
  UnionAll,
} from "../ast.ts";
import type { Sortable } from "./compare.ts";
import { withoutNaN } from "./compare.ts";
import type { Column, CompileState, Scope } from "./context.ts";
import { fail, fresh } from "./context.ts";
import { checkTogether, printChecked } from "./expanded.ts";
import { guardedOrder, levelsOf, levelsOfUnion, windowsIn } from "./guards.ts";
import type { Level, Levels } from "./guards.ts";
import { hiddenColumns, rowHidden } from "./hidden.ts";
import { outputPrefix } from "./output-names.ts";
import type { Lowered } from "./types.ts";
import { holdsTuple } from "./types.ts";

export interface SortKey extends Omit<OrderExpr, "expr"> {
  readonly value: Sortable;
}

interface NamedKey extends Omit<SortKey, "value"> {
  readonly name: string;
  readonly ty: Sortable["ty"];
}

export interface Sorted {
  readonly keys: readonly (NamedKey & { readonly ownName: string })[];
  readonly keyed?: () => SelectQuery;
  readonly holdsSubquery: boolean;
  readonly separate: () => SelectQuery;
  readonly order: readonly OrderExpr[];
  readonly levels: Levels;
}

export interface SortedSource extends Sorted {
  readonly source: string;
}

const sameValue = (left: Expr, right: Expr): boolean =>
  left === right ||
  (left.kind === "columnRef" &&
    right.kind === "columnRef" &&
    left.relation === right.relation &&
    left.name === right.name);

const byName = (item: OrderExpr, columns: readonly Expr[]): OrderExpr => {
  const key = columns.find(
    (column): column is Alias =>
      column.kind === "alias" && column.expr === item.expr,
  );
  return key === undefined || item.expr.kind === "columnRef"
    ? item
    : { ...item, expr: { kind: "columnRef", name: key.alias } };
};

const ordered = (order: readonly SortKey[]): readonly OrderExpr[] =>
  order.map(({ value, ...rest }) => ({ ...rest, expr: withoutNaN(value) }));

export const sortedBy = (
  query: Select,
  order: readonly SortKey[],
  finish: (query: Select) => Select,
  level?: Level,
): Sorted => {
  const limitBy = level?.select.limitBy !== undefined;
  const prefix = outputPrefix(
    order.map(({ value }) => value),
    order.map(({ value }) => value.sql),
    "k",
  );
  const keys = order.map(({ value: { sql, ty }, ...rest }, index) => {
    const ownName = `${prefix}${index}`;
    const selected = query.columns.find(
      (column): column is Alias =>
        column.kind === "alias" && sameValue(column.expr, sql),
    );
    return { ...rest, ty, name: selected?.alias ?? ownName, ownName };
  });
  const own = order.map(({ value }, index): Alias => ({
    kind: "alias",
    expr: value.sql,
    alias: `${prefix}${index}`,
  }));
  const withKeys = (added: readonly Alias[]): Select => {
    const columns = [...query.columns, ...added];
    const orderBy = limitBy
      ? query.orderBy
      : query.orderBy.map((item) => byName(item, columns));
    return { ...query, columns, orderBy };
  };
  const added = own.filter(({ alias }) =>
    keys.some(({ name }) => name === alias),
  );
  const keyed = withKeys(added);
  const unchanged =
    added.length === 0 &&
    keyed.orderBy.every((item, index) => item === query.orderBy[index]);
  return {
    keys,
    ...(unchanged ? {} : { keyed: () => finish(keyed) }),
    holdsSubquery: holdsSubquery(own),
    separate: () => finish(withKeys(own)),
    order: limitBy ? [] : ordered(order),
    levels: levelsOf(query, order.length, level),
  };
};

const orderOf = (
  keys: readonly NamedKey[],
  relation?: string,
): readonly SortKey[] =>
  keys.map(({ name, ty, ...rest }) => ({
    ...rest,
    value: {
      sql: {
        kind: "columnRef",
        name,
        ...(relation === undefined ? {} : { relation }),
      },
      ty,
    },
  }));

const unionKeys = (
  columns: readonly Column[],
  items: readonly OrderExpr[],
): readonly NamedKey[] =>
  items.map(({ expr, direction, nulls = "last" }) => {
    const matches = columns.filter(
      ({ label }) =>
        expr.kind === "field" &&
        expr.chain.length === 1 &&
        label === expr.chain[0],
    );
    const [only] = matches;
    return matches.length === 1 && only !== undefined && !holdsTuple(only.ty)
      ? { name: only.internal, ty: only.ty, direction, nulls }
      : fail(
          "unsupported_syntax",
          "ORDER BY after UNION ALL must name an output column that isn't a tuple.",
        );
  });

export const sortedUnion = (
  state: CompileState,
  union: UnionAll,
  columns: readonly Column[],
  members: readonly { readonly sorted: Sorted }[],
  hidden: boolean,
): { readonly query: SelectQuery; readonly sorted: Sorted } => {
  const keys = unionKeys(columns, union.orderBy);
  const alias = fresh(state, "t");
  const { ctes, limit, ...unsorted } = union;
  const order = orderOf(keys, alias);
  const wrapped: Select = {
    kind: "select",
    ctes,
    distinct: false,
    columns: [
      ...columns.map(({ internal }): Expr => ({
        kind: "alias",
        expr: { kind: "columnRef", relation: alias, name: internal },
        alias: internal,
      })),
      ...(hidden
        ? hiddenColumns(
            rowHidden(state, [
              { name: alias, alias, columns, nullFill: false },
            ]),
          )
        : []),
    ],
    from: {
      kind: "subqueryRelation",
      alias,
      query: { ...unsorted, ctes: [], orderBy: [] },
    },
    orderBy: ordered(order),
    ...(limit === undefined ? {} : { limit }),
  };
  return {
    query: keys.some(({ ty }) => ty.maybeNaN === true)
      ? wrapped
      : { ...union, orderBy: ordered(orderOf(keys)) },
    sorted: {
      ...sortedBy(wrapped, order, (query) => query),
      levels: levelsOfUnion(
        members.map(({ sorted }) => sorted.levels),
        limit !== undefined,
      ),
    },
  };
};

const sourceKeys = (
  state: CompileState,
  { relations: [first] }: Scope,
  selected?: readonly Lowered[],
): readonly SortKey[] => {
  if (first?.sorted === undefined) {
    return [];
  }
  const { source, keys, keyed } = first.sorted;
  const order = orderOf(keys, first.alias);
  if (
    selected !== undefined &&
    !order.every((key) =>
      selected.some((value) => sameValue(value.sql, key.value.sql)),
    )
  ) {
    return [];
  }
  if (keyed !== undefined && !state.keyed.has(source)) {
    state.keyed.set(source, keyed());
  }
  return order;
};

export const sourceOrder = (
  state: CompileState,
  scope: Scope,
): readonly OrderExpr[] => ordered(sourceKeys(state, scope));

const varies = (expr: Expr): boolean => expr.kind !== "constant";

const windowKeys = (values: readonly Lowered[]): (readonly SortKey[])[] =>
  windowsIn(values).flatMap(({ partitionBy, orderBy }) => {
    const order = orderBy.filter(({ expr }) => varies(expr));
    return order.length === 0
      ? []
      : [
          [
            ...partitionBy
              .filter((expr) => varies(expr))
              .map((sql): SortKey => ({
                value: { sql, ty: {} },
                direction: "asc",
                nulls: "last",
              })),
            ...order.map(({ expr, direction, nulls = "last" }): SortKey => ({
              value: { sql: expr, ty: {} },
              direction,
              nulls,
            })),
          ],
        ];
  });

const separateKeys = (
  state: CompileState,
  { relations: [first] }: Scope,
  select: Select,
  order: readonly SortKey[],
  values: readonly Lowered[],
): readonly SortKey[] => {
  if (
    first?.sorted === undefined ||
    select.distinct ||
    (first.sorted.holdsSubquery && select.where === undefined)
  ) {
    return order;
  }
  const { source, keys, separate } = first.sorted;
  const ref = (name: string): Expr => ({
    kind: "columnRef",
    relation: first.alias,
    name,
  });
  const separated = order.map((item) => {
    const { sql } = item.value;
    const key = values.some((value) => sameValue(value.sql, sql))
      ? undefined
      : keys.find(({ name }) => sameValue(ref(name), sql));
    if (key === undefined) {
      return item;
    }
    return { ...item, value: { sql: ref(key.ownName), ty: key.ty } };
  });
  if (separated.some((item, index) => item !== order[index])) {
    state.keyed.set(source, separate());
  }
  return separated;
};

interface Options {
  readonly aggregating: boolean;
  readonly hidden: boolean;
  readonly values: readonly Lowered[];
}

const inheritedOrder = (
  state: CompileState,
  scope: Scope,
  select: Select,
  { aggregating, hidden, values }: Options,
): readonly SortKey[] => {
  const picksRows =
    hidden || select.limit !== undefined || select.limitBy !== undefined;
  if (select.orderBy.length > 0 || aggregating || !picksRows) {
    return [];
  }
  const windows =
    (scope.relations[0]?.sorted?.keys.length ?? 0) === 0
      ? []
      : windowKeys(values);
  const last = windows.at(-1);
  if (last === undefined) {
    return sourceKeys(state, scope, select.distinct ? values : undefined);
  }
  checkTogether(
    windows.flatMap((keys) => keys.map(({ value }) => value.sql)),
    state.env.engine,
  );
  const printed = new Set(
    windows.map((keys) =>
      ordered(keys)
        .map(
          ({ expr, direction, nulls }) =>
            `${printChecked(expr, state.env.engine)} ${direction} ${nulls ?? ""}`,
        )
        .join(),
    ),
  );
  return printed.size === 1 || select.limitBy !== undefined ? last : [];
};

export const sortKeys = (
  state: CompileState,
  scope: Scope,
  select: Select,
  written: readonly SortKey[],
  options: Options,
): readonly SortKey[] => {
  const order = [...written, ...inheritedOrder(state, scope, select, options)];
  return options.aggregating
    ? order
    : separateKeys(state, scope, select, order, options.values);
};

export const printedOrder = (
  state: CompileState,
  scope: Scope,
  select: Select,
  order: readonly SortKey[],
  options: Options,
): readonly OrderExpr[] => {
  const level = { scope, select, values: options.values };
  return guardedOrder(state, level, ordered(order), options);
};

export const keyedRelation = (
  state: CompileState,
  relation: Relation,
): Relation => {
  if (relation.kind === "join") {
    return { ...relation, left: keyedRelation(state, relation.left) };
  }
  if (relation.kind !== "subqueryRelation" || relation.alias === undefined) {
    return relation;
  }
  const query = state.keyed.get(relation.alias);
  return query === undefined ? relation : { ...relation, query };
};

export const keyedCtes = (
  { keyed }: CompileState,
  ctes: readonly Cte[],
): readonly Cte[] =>
  ctes.map((cte) => ({ ...cte, query: keyed.get(cte.name) ?? cte.query }));
