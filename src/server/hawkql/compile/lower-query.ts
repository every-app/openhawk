import type {
  Cte,
  Expr,
  GroupBy,
  Select,
  SelectQuery,
  UnionAll,
} from "../ast.ts";
import { arrayJoinSlot, withArrayJoin } from "./array-join.ts";
import type {
  Column,
  CompileState,
  CteInfo,
  RelationInfo,
  Scope,
} from "./context.ts";
import { fail, fresh, isNull } from "./context.ts";
import { checkDistinctOrder, orderGroupKeys } from "./distinct-order.ts";
import { groupsRows } from "./functions.ts";
import { aggregateHidden, hiddenColumns, rowHidden } from "./hidden.ts";
import { noInSubquery } from "./in-subquery.ts";
import {
  attachSessions,
  withLazySessions,
  withSessions,
} from "./lazy-session.ts";
import { limitKeys, withLimits } from "./limit-by.ts";
import type { Lowering, SubqueryResult } from "./lower-expr.ts";
import { lowerSettled } from "./lower-expr.ts";
import { selectPrefix } from "./output-names.ts";
import {
  atPosition,
  distinctKeys,
  groupKeys,
  splittingKeys,
} from "./positions.ts";
import { unionProperties } from "./property-booleans.ts";
import { rangedFrom } from "./reference-range.ts";
import type { LoweredQuery } from "./relations.ts";
import { lowerFrom } from "./relations.ts";
import { RESERVED_NAMES } from "./schema.ts";
import {
  checkAlias,
  checkedLimit,
  namesOf,
  noAggregate,
  outputColumns,
  starColumns,
} from "./select-parts.ts";
import type { UnnamedColumn } from "./select-parts.ts";
import {
  keyedCtes,
  printedOrder,
  sortedBy,
  sortKeys,
  sortedUnion,
} from "./sorted.ts";
import type { SortKey } from "./sorted.ts";
import { conditionIn } from "./spec.ts";
import { checkTupleSize, countTuple } from "./tuple-size.ts";
import { sortable } from "./tuples.ts";
import type { Lowered } from "./types.ts";
import { unify } from "./types.ts";
import { readsTotal } from "./without-repeats.ts";

interface Lowerer {
  readonly state: CompileState;
  readonly query: (
    query: SelectQuery,
    parent: Scope | undefined,
    ctes: ReadonlyMap<string, CteInfo>,
    hidden: boolean,
  ) => LoweredQuery;
}

const lowerCtes = (
  lowerer: Lowerer,
  ctes: readonly Cte[],
  parent: Scope | undefined,
  inherited: ReadonlyMap<string, CteInfo>,
) => {
  const scoped = new Map(inherited);
  const printed: Cte[] = [];
  for (const cte of ctes) {
    if (RESERVED_NAMES.has(cte.name.toLowerCase())) {
      fail("reserved_alias", `${cte.name} is reserved.`, cte.position);
    }
    const inner = lowerer.query(cte.query, parent, scoped, true);
    const internal = fresh(lowerer.state, "q");
    scoped.set(cte.name, {
      internal,
      columns: inner.columns.map((column) =>
        column.property === true ? { ...column, cteProperty: true } : column,
      ),
      sorted: inner.sorted,
    });
    printed.push({ name: internal, query: inner.query });
  }
  return { scoped, printed };
};

const subqueryOf =
  (lowerer: Lowerer, scope: Scope) =>
  (query: SelectQuery): SubqueryResult => {
    const inner = lowerer.query(query, scope, scope.ctes, false);
    return { ...inner, fromTotal: readsTotal([inner]) };
  };

const lowerSelect = (
  lowerer: Lowerer,
  select: Select,
  parent: Scope | undefined,
  inherited: ReadonlyMap<string, CteInfo>,
  hidden: boolean,
): LoweredQuery => {
  const { state } = lowerer;
  const { scoped, printed } = lowerCtes(
    lowerer,
    select.ctes,
    parent,
    inherited,
  );
  const arrayJoin = arrayJoinSlot(select);
  const base: Scope = {
    ...(parent === undefined ? {} : { parent }),
    relations: [],
    ctes: scoped,
    aliases: new Map(),
    aggregateLevel: groupsRows(select, state.env.params),
    ...(arrayJoin === undefined ? {} : { arrayJoin }),
  };
  const subquery = subqueryOf(lowerer, base);
  const joined = withSessions(state, select, scoped);
  const from =
    joined === undefined
      ? undefined
      : lowerFrom(
          state,
          joined,
          base,
          (query, outer, ctes, withHidden) =>
            lowerer.query(query, outer, ctes, withHidden),
          subquery,
        );
  const relations: readonly RelationInfo[] = attachSessions(from?.infos ?? []);
  const scope: Scope = { ...base, relations };
  const lowering: Lowering = {
    state,
    scope,
    subquery: subqueryOf(lowerer, scope),
  };
  const lower = (expr: Expr) => lowerSettled(lowering, expr, select);

  const sources = select.columns.flatMap((column) =>
    column.kind === "star" ? starColumns(scope, column.table) : [column],
  );
  const values: Lowered[] = [];
  const unnamed: UnnamedColumn[] = [];
  for (const column of sources) {
    const value = lower(column.kind === "alias" ? column.expr : column);
    if (column.kind === "alias") {
      checkAlias(scope, column.alias);
      scope.aliases.set(column.alias, value);
    }
    values.push(value);
    unnamed.push({
      ty: countTuple(state, value.ty),
      ...namesOf(column, value, state.env.timezone),
      ...(value.property === undefined ? {} : { property: true }),
      ...(value.cteProperty === true ? { cteProperty: true } : {}),
      ...(value.fromProperty === true ? { fromProperty: true } : {}),
    });
  }
  const userWhere = conditionIn("WHERE", select.where, lower);
  if (userWhere !== undefined) {
    noAggregate(userWhere, "WHERE");
  }
  if (select.qualify !== undefined) {
    return fail(
      "unsupported_syntax",
      "QUALIFY isn't supported yet; filter a subquery instead.",
    );
  }
  const keysOf = (expr: Expr) =>
    groupKeys(
      noInSubquery(
        atPosition("GROUP BY", expr, lower(expr), values),
        "GROUP BY",
      ),
    );
  const lowerGroupBy = (group: GroupBy): GroupBy =>
    group.kind === "exprs"
      ? {
          kind: "exprs",
          exprs: splittingKeys(
            group.exprs.flatMap((expr) => keysOf(expr)),
            state.env.engine,
          ),
        }
      : {
          kind: "groupingSets",
          sets: group.sets.map((set) => set.flatMap((expr) => keysOf(expr))),
        };
  const groupBy =
    select.groupBy === undefined ? undefined : lowerGroupBy(select.groupBy);
  const having = conditionIn("HAVING", select.having, lower);
  const orderValues: Lowered[] = [];
  const written: SortKey[] = [];
  for (const item of select.orderBy) {
    const value = noInSubquery(
      sortable(atPosition("ORDER BY", item.expr, lower(item.expr), values)),
      "ORDER BY",
    );
    orderValues.push(value);
    written.push({
      value,
      direction: item.direction,
      nulls: item.nulls ?? "last",
    });
  }
  const keys = limitKeys(select, lower, orderValues);
  const aggregating =
    groupBy !== undefined ||
    having?.aggregate === true ||
    [...values, ...orderValues, ...keys].some((value) => value.aggregate);
  const outer = { aggregating, hidden, values };
  const order = sortKeys(state, scope, select, written, outer);
  const orderBy = printedOrder(state, scope, select, order, outer);
  const prefix = selectPrefix(values, { orderBy, groupBy, keys, having });
  const columns = outputColumns(prefix, unnamed, {
    total: aggregating && select.groupBy === undefined,
    relations,
    values: [...values, userWhere, having],
  });
  if (having !== undefined && !aggregating) {
    return fail("syntax_error", "HAVING needs GROUP BY or an aggregate.");
  }
  const personGuards = relations
    .filter(
      (relation) =>
        relation.events !== undefined &&
        !relation.nullFill &&
        state.personKeyRelations.has(relation.alias),
    )
    .map((relation): Expr =>
      isNull(
        { kind: "columnRef", relation: relation.alias, name: "person_key" },
        true,
      ),
    );
  const whereParts = [
    ...personGuards,
    ...(userWhere === undefined ? [] : [userWhere.sql]),
  ];
  const { relation: fromRelation, where } = withArrayJoin(
    arrayJoin,
    rangedFrom(state, from?.relation, relations, userWhere?.sql),
    whereParts,
  );
  const printedColumns: Expr[] = values.map((value, index) => ({
    kind: "alias",
    expr: value.sql,
    alias: `${prefix}${index}`,
  }));
  let distinct = select.distinct;
  let finalGroupBy = groupBy;
  const deduped = distinct && !aggregating;
  checkDistinctOrder(deduped, values, orderValues, from);
  if (hidden) {
    const row = rowHidden(state, withLazySessions(relations));
    if (deduped) {
      values.map((value) => noInSubquery(value, "SELECT DISTINCT"));
      if (values.some((value) => value.window)) {
        return fail(
          "unsupported_syntax",
          "SELECT DISTINCT with window functions isn't supported.",
        );
      }
      distinct = false;
      finalGroupBy = {
        kind: "exprs",
        exprs: [
          ...distinctKeys(values, state.env.engine),
          ...orderGroupKeys(
            values,
            orderValues,
            from,
            printed,
            state.env.engine,
          ),
        ],
      };
    } else if (distinct) {
      return fail(
        "unsupported_syntax",
        "SELECT DISTINCT with GROUP BY or aggregates isn't supported; use a subquery.",
      );
    }
    const aggregated = aggregating || finalGroupBy !== undefined;
    printedColumns.push(
      ...hiddenColumns(aggregated ? aggregateHidden(row) : row),
    );
  }
  const limit = checkedLimit(select.limit);
  const query: Select = {
    kind: "select",
    ctes: keyedCtes(state, printed),
    distinct,
    columns: printedColumns,
    ...(fromRelation === undefined ? {} : { from: fromRelation }),
    ...(where === undefined ? {} : { where }),
    ...(finalGroupBy === undefined ? {} : { groupBy: finalGroupBy }),
    ...(having === undefined ? {} : { having: having.sql }),
    orderBy,
    ...(limit === undefined ? {} : { limit }),
  };
  const finish = withLimits(state, scope, select, { aggregating, keys });
  return {
    query: finish(query),
    columns,
    sorted: sortedBy(query, order, finish, { scope, select, values }),
  };
};

const lowerUnion = (
  lowerer: Lowerer,
  union: UnionAll,
  parent: Scope | undefined,
  inherited: ReadonlyMap<string, CteInfo>,
  hidden: boolean,
): LoweredQuery => {
  const [head, ...others] = union.selects;
  const root = head?.kind === "select" ? head.ctes : [];
  const selects =
    head?.kind === "select" && root.length > 0
      ? [{ ...head, ctes: [] }, ...others]
      : union.selects;
  const { scoped, printed } = lowerCtes(
    lowerer,
    [...union.ctes, ...root],
    parent,
    inherited,
  );
  const members = selects.map((member) =>
    lowerer.query(member, parent, scoped, hidden),
  );
  const [first, ...rest] = members;
  if (first === undefined) {
    return fail("syntax_error", "UNION ALL needs members.");
  }
  if (rest.some((member) => member.columns.length !== first.columns.length)) {
    return fail(
      "syntax_error",
      "Every UNION ALL member must return the same number of columns.",
    );
  }
  const columns: Column[] = [];
  for (const [index, column] of first.columns.entries()) {
    let type = column.ty;
    for (const member of rest) {
      const other = member.columns[index];
      if (
        member.columns.length !== first.columns.length ||
        other === undefined
      ) {
        return fail(
          "syntax_error",
          "Every UNION ALL member must return the same number of columns.",
        );
      }
      const joined = unify(type, other.ty);
      if (joined === undefined) {
        return fail(
          "type_mismatch",
          `UNION ALL column ${index + 1} has different types; wrap it in toString() in every SELECT.`,
        );
      }
      type = checkTupleSize(joined);
    }
    columns.push({ ...column, ty: type, fromTotal: readsTotal(members) });
  }
  const limit = checkedLimit(union.limit);
  const printedUnion: UnionAll = {
    kind: "unionAll",
    ctes: keyedCtes(lowerer.state, printed),
    selects: members.map((member) => member.query),
    orderBy: union.orderBy,
    ...(limit === undefined ? {} : { limit }),
  };
  return {
    ...sortedUnion(lowerer.state, printedUnion, columns, members, hidden),
    columns: unionProperties(columns, members),
  };
};

export const makeLowerer = (state: CompileState): Lowerer["query"] => {
  const lowerer: Lowerer = {
    state,
    query: (query, parent, ctes, hidden) =>
      query.kind === "select"
        ? lowerSelect(lowerer, query, parent, ctes, hidden)
        : lowerUnion(lowerer, query, parent, ctes, hidden),
  };
  return lowerer.query;
};
