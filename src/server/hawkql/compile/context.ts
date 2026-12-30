import type { Expr, SelectQuery, TableRef } from "../ast.ts";
import type { Position } from "../errors.ts";
import { invalidQuery } from "../errors.ts";
import type { Engine } from "../printer.ts";
import type { QueryValues } from "../values.ts";
import type { ArrayJoinSlot } from "./array-join.ts";
import type { EventsColumn, ProjectLayout } from "./schema.ts";
import type { Sorted, SortedSource } from "./sorted.ts";
import type { Lowered, Ty } from "./types.ts";

export type Tier = "user" | "model";

export interface CompileEnv {
  readonly engine: Engine;
  readonly projectId: number;
  readonly tier: Tier;
  readonly timezone: string;
  readonly weekStart: 0 | 1;
  readonly now: string;
  readonly layout: ProjectLayout;
  /** PostHog DEFAULT_RETURNED_ROWS */
  readonly defaultLimit: number;
  readonly offset?: number;
  readonly personalKey?: boolean;
  readonly personKeys?: ReadonlyMap<string, string>;
  readonly params?: ReadonlyMap<string, Expr>;
  readonly values?: QueryValues | undefined;
}

export interface Column {
  readonly internal: string;
  readonly ty: Ty;
  readonly label: string | undefined;
  readonly printed?: string | undefined;
  readonly last?: string | undefined;
  readonly fromProperty?: boolean;
  readonly property?: boolean;
  readonly cteProperty?: boolean;
  readonly fromTotal?: boolean;
  readonly star?: false;
}

export interface RelationInfo {
  readonly name: string;
  readonly alias: string;
  readonly columns: readonly Column[];
  readonly events?: ReadonlyMap<string, EventsColumn>;
  readonly nullFill: boolean;
  readonly unserved?: UnservedFields;
  readonly session?: RelationInfo;
  readonly lazyFor?: string;
  readonly sorted?: SortedSource;
  readonly stored?: true;
}

export interface TimeWindow {
  readonly lower?: number;
  readonly upper?: number;
}

interface UnservedFields {
  readonly table: string;
  readonly fields: ReadonlySet<string>;
}

export interface CteInfo {
  readonly internal: string;
  readonly columns: readonly Column[];
  readonly sorted: Sorted;
}

export interface Scope {
  readonly parent?: Scope;
  readonly relations: readonly RelationInfo[];
  readonly ctes: ReadonlyMap<string, CteInfo>;
  readonly aliases: Map<string, Lowered>;
  readonly aggregateLevel: boolean;
  readonly arrayJoin?: ArrayJoinSlot;
}

export interface CompileState {
  readonly env: CompileEnv;
  readonly outermost: SelectQuery;
  readonly mentioned: ReadonlySet<string> | "all";
  readonly sessionWindows: WeakMap<TableRef, TimeWindow>;
  counter: number;
  tupleValues: number;
  readonly personKeyRelations: Set<string>;
  readonly personIds: Set<string>;
  readonly physical: Set<string>;
  readonly statementRange?: EventsScope["range"];
  readonly scopes: Map<string, EventsScope>;
  readonly references: Map<string, ReferenceBounds>;
  readonly keyed: Map<string, SelectQuery>;
  readonly dates: Map<string, Expr>;
}

export interface ReferenceBounds {
  readonly lower?: number;
  readonly upper?: number;
}

export interface EventsScope {
  readonly name: string;
  readonly range: {
    readonly lower?: string;
    readonly upper?: string;
    readonly events?: readonly string[];
  };
}

export const fresh = (state: CompileState, prefix: string): string => {
  state.counter += 1;
  return `${prefix}${state.counter}`;
};

export const fail = (
  code: string,
  message: string,
  position?: Position,
): never => {
  throw invalidQuery(code, message, position);
};

export const constant = (
  value: string | bigint | number | boolean | null,
): Expr => ({
  kind: "constant",
  value,
});
export const call = (name: string, ...args: Expr[]): Expr => ({
  kind: "call",
  name,
  args,
  distinct: false,
});
export const binary = (
  op: "=" | "!=" | "<" | "<=" | ">" | ">=" | "+" | "-" | "*" | "/" | "%",
  left: Expr,
  right: Expr,
): Expr => ({ kind: "binary", op, left, right });
export const and = (...exprs: Expr[]): Expr =>
  exprs.length === 1 && exprs[0] !== undefined
    ? exprs[0]
    : { kind: "logical", op: "and", exprs };
export const or = (...exprs: Expr[]): Expr =>
  exprs.length === 1 && exprs[0] !== undefined
    ? exprs[0]
    : { kind: "logical", op: "or", exprs };
export const isNull = (expr: Expr, negated = false): Expr => ({
  kind: "isNull",
  expr,
  negated,
});
export const cast = (expr: Expr, type: string): Expr => ({
  kind: "cast",
  expr,
  type,
  tryCast: false,
});
export const coalesce = (...exprs: Expr[]): Expr => call("coalesce", ...exprs);
