import type { SelectQuery } from "../ast.ts";
import type { EarlyRead } from "../early-read.ts";
import { printEarly } from "../early-read.ts";
import { HawkQLError, overBytes } from "../errors.ts";
import type { Engine } from "../printer.ts";
import { printQuery, SCOPED_EVENTS } from "../printer.ts";
import type {
  Column,
  CompileEnv,
  CompileState,
  EventsScope,
} from "./context.ts";
import { fail } from "./context.ts";
import { checkExpanded, utf8Length } from "./expanded.ts";
import { onSessions } from "./lazy-session.ts";
import { makeLowerer } from "./lower-query.ts";
import type { PackPlan } from "./pack-plan.ts";
import { sourcesIn } from "./reference-range.ts";
import { mentionedNames } from "./sessions.ts";
import { checkedZone } from "./zoned.ts";

export interface PerReference {
  readonly sql: string;
  readonly scopes: readonly EventsScope[];
  readonly early?: EarlyRead;
}

export interface Page {
  readonly limit: number;
  readonly offset: number;
}

export interface Compiled {
  readonly sql: string;
  readonly columns: readonly Column[];
  readonly probe: boolean;
  readonly limit: number;
  /** Refuse a full read: the query may have more rows than Basin returns. */
  readonly mustFit?: true;
  /** Set when the request's row limit applied, not one in the SQL. */
  readonly page?: Page;
  readonly personIds: readonly string[];
  readonly personColumns: readonly number[];
  readonly physicalColumns: readonly string[];
  readonly pack?: PackPlan;
  readonly range: EventsScope["range"];
  readonly perReference?: PerReference;
  /** The same query, reading its property values before duplicates go. */
  readonly early?: EarlyRead;
}

export const lowerStatement = (
  query: SelectQuery,
  env: CompileEnv,
  statementRange?: Compiled["range"],
) => {
  if (!Number.isSafeInteger(env.projectId) || env.projectId <= 0) {
    return fail("invalid_scope", "Invalid project.");
  }
  checkedZone(env.timezone);
  const state: CompileState = {
    env,
    outermost: query,
    mentioned: mentionedNames([
      query,
      ...[...(env.params?.values() ?? [])].flatMap((bound) => [
        bound,
        onSessions(bound),
      ]),
    ]),
    sessionWindows: new WeakMap(),
    counter: 0,
    tupleValues: 0,
    personKeyRelations: new Set(),
    personIds: new Set(),
    physical: new Set(),
    ...(statementRange === undefined ? {} : { statementRange }),
    scopes: new Map(),
    references: new Map(),
    keyed: new Map(),
    dates: new Map(),
  };
  const lowered = makeLowerer(state)(query, undefined, new Map(), true);
  return { state, lowered };
};

export const personColumnsOf = (columns: readonly Column[]) =>
  columns.flatMap(({ ty }, index) => (ty.personId === true ? [index] : []));

export const printStatement = (query: SelectQuery, engine: Engine): string => {
  checkExpanded(query, engine);
  for (const form of [engine, { ...engine, plainWhere: true }]) {
    const sql = printQuery(query, form);
    if (utf8Length(sql) <= engine.maxSqlBytes) {
      return sql;
    }
  }
  throw overBytes(engine.maxSqlBytes);
};

export const earlyOf = (
  query: SelectQuery,
  engine: Engine,
): { readonly early?: EarlyRead } => {
  const early = printEarly(query, engine);
  return early === undefined ? {} : { early };
};

export const perReferenceOf = (
  range: Compiled["range"],
  build: (statementRange: Compiled["range"]) => {
    readonly state: CompileState;
    readonly query: () => SelectQuery;
  },
): { readonly perReference?: PerReference } => {
  try {
    const { state, query } = build(range);
    const split = query();
    const used = sourcesIn(split);
    const scopes = [
      { name: SCOPED_EVENTS, range },
      ...state.scopes.values(),
    ].filter((scope) => used.has(scope.name));
    if (scopes.length < 2) {
      return {};
    }
    return {
      perReference: {
        sql: printStatement(split, state.env.engine),
        scopes,
        ...earlyOf(split, state.env.engine),
      },
    };
  } catch (error) {
    if (error instanceof HawkQLError) {
      return {};
    }
    throw error;
  }
};
