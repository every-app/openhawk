import type { Expr } from "../ast.ts";
import type { Position } from "../errors.ts";
import type { CompileState, RelationInfo, Scope } from "./context.ts";
import { call, cast, coalesce, constant, fail } from "./context.ts";
import { SESSION_FIELD } from "./lazy-session.ts";
import { FIELD_SEPARATOR } from "./pack-plan.ts";
import { readProperty } from "./properties.ts";
import { groupAt, RESERVED_NAMES, UNSERVED_EVENTS_FIELDS } from "./schema.ts";
import { isNamed } from "./select-parts.ts";
import { tupleSql } from "./tuples.ts";
import type { Lowered, Ty } from "./types.ts";
import { lowered, NULL_TY, ty } from "./types.ts";

const NO_UUID = "00000000-0000-0000-0000-000000000000";

const EMPTY_LIST = {
  sql: constant(`0${FIELD_SEPARATOR}`),
  ty: ty("string"),
};

const tupleDefaults = new WeakMap<readonly Ty[], Expr>();

const defaultInside = (item: Ty, sql: Expr | undefined) => {
  if (item.nullable) {
    return { sql: constant(null), ty: NULL_TY };
  }
  return item.base === "array"
    ? EMPTY_LIST
    : { sql: sql ?? constant(null), ty: item };
};

export const typeDefault = (type: Ty): Expr | undefined => {
  switch (type.base) {
    case "string": {
      return constant(type.eventUuid === true ? NO_UUID : "");
    }
    case "json": {
      return constant("");
    }
    case "integer": {
      return constant(0n);
    }
    case "float": {
      return constant(0);
    }
    case "boolean": {
      return constant(false);
    }
    case "datetime": {
      return cast(constant("1970-01-01T00:00:00Z"), "TIMESTAMP");
    }
    case "date": {
      return cast(constant("1970-01-01"), "DATE");
    }
    case "array": {
      return call("array_of");
    }
    case "tuple": {
      const { items = [] } = type;
      const made = tupleDefaults.get(items);
      if (made !== undefined) {
        return made;
      }
      const sql = tupleSql(
        items.map((item) => defaultInside(item, typeDefault(item))),
      );
      tupleDefaults.set(items, sql);
      return sql;
    }
    case "interval":
    case "null":
    case "unknown":
    default: {
      return undefined;
    }
  }
};

const filled = (relation: RelationInfo, value: Lowered): Lowered => {
  const fallback =
    relation.nullFill && !value.ty.nullable ? typeDefault(value.ty) : undefined;
  return fallback === undefined
    ? value
    : { ...value, sql: coalesce(value.sql, fallback) };
};

const physical =
  (state: CompileState, relation: RelationInfo) =>
  (name: string): Expr => {
    state.physical.add(name);
    return { kind: "columnRef", relation: relation.alias, name };
  };

const GROUP_KEY = /^\$group_(?<index>[0-4])$/u;

const mappedGroup = (
  state: CompileState,
  path: readonly string[],
): { readonly index: number; readonly type: string } | undefined => {
  const match = path.length === 1 ? GROUP_KEY.exec(path[0] ?? "") : null;
  const index = Number(match?.groups?.["index"]);
  const type = state.env.layout.groupTypes[index];
  return type === undefined ? undefined : { index, type };
};

const PROPERTY_OWNERS: ReadonlyMap<string, string> = new Map([
  ["person", "person"],
  ...["group_0", "group_1", "group_2", "group_3", "group_4"].map(
    (name) => [name, "group"] as const,
  ),
]);

const eventsField = (
  state: CompileState,
  relation: RelationInfo,
  chain: readonly string[],
  position: Position | undefined,
): Lowered | undefined => {
  const [head, ...rest] =
    chain.length === 2 && chain[0] === "person" && chain[1] === "id"
      ? ["person_id"]
      : chain;
  const columns = relation.events;
  if (columns === undefined || head === undefined) {
    return undefined;
  }
  if (rest[0] === "properties" && PROPERTY_OWNERS.has(head)) {
    return fail(
      "unsupported_field",
      `${head}.properties isn't available in HawkQL yet: ${PROPERTY_OWNERS.get(head)} properties aren't stored with events. Properties sent on the event itself are in properties.`,
      position,
    );
  }
  if (UNSERVED_EVENTS_FIELDS.has(head)) {
    return fail(
      "unsupported_field",
      `events.${head} isn't available in HawkQL yet.`,
      position,
    );
  }
  const column = columns.get(head);
  if (column === undefined) {
    return undefined;
  }
  if (column.personKey === true) {
    state.personKeyRelations.add(relation.alias);
  }
  const value = lowered(column.build(physical(state, relation)), column.ty);
  if (rest.length === 0) {
    return {
      ...filled(relation, value),
      ...(column.computed === true ? { computed: true } : {}),
    };
  }
  if (column.ty.base !== "json") {
    return fail("unknown_field", `${chain.join(".")} isn't a field.`, position);
  }
  const sent = head === "properties" && relation.stored !== true;
  const read = readProperty(state, relation, value.sql, rest, sent);
  const group = head === "properties" ? mappedGroup(state, rest) : undefined;
  return filled(
    relation,
    group === undefined
      ? read
      : lowered(
          coalesce(
            groupAt(
              value.sql,
              physical(state, relation)("received_at"),
              group.index,
              group.type,
              state.env.layout.groupReassignments,
            ),
            read.sql,
          ),
          ty("string", true),
        ),
  );
};

const derivedField = (
  relation: RelationInfo,
  chain: readonly string[],
  position: Position | undefined,
): Lowered | undefined => {
  const [head, ...rest] = chain;
  if (head !== undefined && relation.unserved?.fields.has(head) === true) {
    return fail(
      "unsupported_field",
      `${relation.unserved.table}.${head} isn't available in HawkQL yet.`,
      position,
    );
  }
  const matches = relation.columns.filter((column) => isNamed(column, head));
  if (matches.length > 1) {
    return fail(
      "ambiguous_field",
      `${relation.name}.${head ?? ""} names more than one column.`,
      position,
    );
  }
  const [column] = matches;
  if (column === undefined) {
    return undefined;
  }
  const value: Lowered = {
    ...lowered(
      { kind: "columnRef", relation: relation.alias, name: column.internal },
      column.ty,
    ),
    ...(column.fromProperty === true ? { fromProperty: true } : {}),
    ...(column.cteProperty === true ? { cteProperty: true } : {}),
  };
  if (rest.length === 0) {
    return filled(relation, value);
  }
  if (column.ty.base !== "json") {
    return fail("unknown_field", `${chain.join(".")} isn't a field.`, position);
  }
  return filled(relation, {
    ...lowered(
      call("json_text", value.sql, ...rest.map((key) => constant(key))),
      {
        base: "string",
        nullable: true,
      },
    ),
    property: { source: value.sql, path: rest },
    fromProperty: true,
  });
};

const sessionField = (
  session: RelationInfo,
  chain: readonly string[],
  position: Position | undefined,
): Lowered => {
  const [, ...rest] = chain;
  return (
    (rest.length === 0 ? undefined : derivedField(session, rest, position)) ??
    fail("unknown_field", `${chain.join(".")} isn't a field.`, position)
  );
};

const inRelation = (
  state: CompileState,
  relation: RelationInfo,
  chain: readonly string[],
  position: Position | undefined,
): Lowered | undefined => {
  if (relation.events === undefined) {
    return derivedField(relation, chain, position);
  }
  return chain[0] === SESSION_FIELD && relation.session !== undefined
    ? sessionField(relation.session, chain, position)
    : eventsField(state, relation, chain, position);
};

const hasField = (relation: RelationInfo, name: string): boolean =>
  relation.events === undefined
    ? relation.columns.some((column) => isNamed(column, name)) ||
      relation.unserved?.fields.has(name) === true
    : relation.events.has(name) || UNSERVED_EVENTS_FIELDS.has(name);

const resolveIn = (
  state: CompileState,
  scope: Scope,
  chain: readonly string[],
  position: Position | undefined,
): Lowered | undefined => {
  const [head, ...rest] = chain;
  if (head === undefined) {
    return undefined;
  }
  const alias = scope.aliases.get(head);
  if (alias !== undefined) {
    if (rest.length > 0) {
      return fail(
        "unknown_field",
        `${chain.join(".")}: ${head} is an alias.`,
        position,
      );
    }
    return alias;
  }
  const named = scope.relations.find((relation) => relation.name === head);
  if (named !== undefined && rest.length > 0 && !hasField(named, head)) {
    return (
      inRelation(state, named, rest, position) ??
      fail("unknown_field", `${chain.join(".")} isn't a field.`, position)
    );
  }
  const holders = scope.relations.filter((relation) =>
    hasField(relation, head),
  );
  if (holders.length > 1) {
    return fail(
      "ambiguous_field",
      `${head} is in more than one table; qualify it (${holders.map((relation) => `${relation.name}.${head}`).join(", ")}).`,
      position,
    );
  }
  const [holder] = holders;
  return holder === undefined
    ? undefined
    : inRelation(state, holder, chain, position);
};

export const resolveField = (
  state: CompileState,
  scope: Scope,
  chain: readonly string[],
  position: Position | undefined,
): Lowered => {
  const [head, second] = chain;
  const qualified = scope.relations.some((relation) => relation.name === head)
    ? second
    : undefined;
  const column = qualified ?? head;
  if (column !== undefined && RESERVED_NAMES.has(column.toLowerCase())) {
    return fail(
      "reserved_field",
      `${column} is reserved; the project scope comes from the request.`,
      position,
    );
  }
  const found = resolveIn(state, scope, chain, position);
  if (found !== undefined) {
    return found;
  }
  for (let outer = scope.parent; outer !== undefined; outer = outer.parent) {
    const relationNames = new Set(
      outer.relations.map((relation) => relation.name),
    );
    if (
      outer.aliases.has(head ?? "") ||
      relationNames.has(head ?? "") ||
      outer.relations.some((relation) => hasField(relation, head ?? ""))
    ) {
      return fail(
        "unsupported_syntax",
        `${chain.join(".")} refers to an outer query; correlated subqueries aren't supported.`,
        position,
      );
    }
  }
  return fail("unknown_field", `Unknown field ${chain.join(".")}.`, position);
};
