import type { Expr } from "../ast.ts";

export type Base =
  | "string"
  | "integer"
  | "float"
  | "boolean"
  | "datetime"
  | "date"
  | "json"
  | "array"
  | "tuple"
  | "interval"
  | "null"
  | "unknown";

export interface Ty {
  readonly whenEmpty?: "default" | "nan" | "unknown";
  readonly base: Base;
  readonly nullable: boolean;
  readonly item?: Ty;
  readonly items?: readonly Ty[];
  readonly maybeNaN?: boolean;
  readonly zone?: string;
  readonly shownNullable?: boolean;
  readonly showsOffset?: boolean;
  readonly eventUuid?: boolean;
  readonly printsAsWord?: boolean;
  readonly byte?: boolean;
  readonly wholeSeconds?: boolean;
  readonly personId?: boolean;
  readonly anyYear?: boolean;
}

export const ty = (base: Base, nullable = false): Ty => ({ base, nullable });

export const boolTy = (nullable = false): Ty => ({
  ...ty("boolean", nullable),
  printsAsWord: true,
});

export const byteTy = (nullable = false): Ty => ({
  ...ty("integer", nullable),
  byte: true,
});

export const secondsTy = (nullable = false): Ty => ({
  ...ty("datetime", nullable),
  wholeSeconds: true,
});

export const serverTime = (type: Ty): Ty => ({
  ...type,
  zone: "UTC",
  showsOffset: false,
});

export const inAnyYear = (
  type: Ty,
  from: Ty = { ...type, anyYear: true },
): Ty => (from.anyYear === true ? { ...type, anyYear: true } : type);

export const arrayTy = (item: Ty | undefined): Ty => ({
  base: "array",
  nullable: false,
  ...(item === undefined ? {} : { item: { ...item, nullable: false } }),
});

export const NULL_TY: Ty = { base: "null", nullable: true };

interface PropertyRead {
  readonly source: Expr;
  readonly path: readonly string[];
}

export interface Lowered {
  readonly sql: Expr;
  readonly ty: Ty;
  readonly aggregate: boolean;
  readonly window: boolean;
  readonly inSubquery?: boolean;
  readonly fromTotal?: boolean;
  readonly fromProperty?: boolean;
  readonly property?: PropertyRead;
  readonly computed?: true;
  readonly stored?: Lowered;
  readonly clock?: { readonly zone: string; readonly sql: Expr };
  readonly startsDayIn?: string;
  readonly cteProperty?: boolean;
}

export const lowered = (
  sql: Expr,
  type: Ty,
  parts: readonly Lowered[] = [],
): Lowered => ({
  sql,
  ty: {
    ...type,
    ...(type.nullable && parts.some((part) => part.ty.whenEmpty !== undefined)
      ? { whenEmpty: "unknown" }
      : {}),
    ...(type.base === "float" && parts.some((part) => part.ty.maybeNaN === true)
      ? { maybeNaN: true }
      : {}),
  },
  aggregate: parts.some((part) => part.aggregate),
  window: parts.some((part) => part.window),
  inSubquery: parts.some((part) => part.inSubquery === true),
  fromTotal: parts.some((part) => part.fromTotal === true),
});

export const isNumeric = (type: Ty): boolean =>
  type.base === "integer" || type.base === "float";

export const isTime = (type: Ty): boolean =>
  type.base === "datetime" || type.base === "date";

export const isText = (type: Ty): boolean =>
  type.base === "string" || type.base === "json";

export const booleanAsInteger = (value: Lowered): Lowered =>
  value.ty.base === "boolean"
    ? {
        ...value,
        sql: { kind: "cast", expr: value.sql, type: "BIGINT", tryCast: false },
        ty: byteTy(value.ty.nullable),
      }
    : value;

export const isNullConstant = (value: Pick<Lowered, "sql">): boolean =>
  value.sql.kind === "constant" && value.sql.value === null;

export const holdsTuple = ({ base, item }: Ty): boolean =>
  base === "tuple" || item?.base === "tuple";

type Unify = (left: Ty, right: Ty) => Ty | undefined;

const unifiedTuples = (left: Ty, right: Ty, unifyItem: Unify) => {
  const [ours = [], theirs = []] = [left.items, right.items];
  const items = ours.flatMap((item, index) => {
    const other = theirs[index];
    const both = other === undefined ? undefined : unifyItem(item, other);
    const kept = [item, other].every(
      (each) => each?.base === "null" || each?.base === both?.base,
    );
    return both === undefined || !kept ? [] : [both];
  });
  return items.length === ours.length && items.length === theirs.length
    ? { ...left, nullable: left.nullable || right.nullable, items }
    : undefined;
};

const unified = (left: Ty, right: Ty): Ty | undefined => {
  const nullable = left.nullable || right.nullable;
  if (left.base === "null") {
    return { ...right, nullable: true };
  }
  if (right.base === "null") {
    return { ...left, nullable: true };
  }
  if (left.personId !== right.personId) {
    return undefined;
  }
  if (left.byte === true && right.byte === true) {
    return byteTy(nullable);
  }
  if (left.base === "datetime" && right.base === "datetime") {
    return {
      ...inAnyYear(left, right),
      nullable,
      wholeSeconds: left.wholeSeconds === true && right.wholeSeconds === true,
    };
  }
  if (left.base === right.base) {
    return {
      ...(left.byte === true ? right : inAnyYear(left, right)),
      nullable,
    };
  }
  if (isNumeric(left) && isNumeric(right)) {
    return { base: "float", nullable };
  }
  if (left.base === "unknown" || right.base === "unknown") {
    return { base: "unknown", nullable };
  }
  return undefined;
};

const isEventUuid = (type: Ty): boolean =>
  type.eventUuid === true || type.base === "null";

const unifiedValues = (
  left: Ty,
  right: Ty,
  unifyItem: Unify,
): Ty | undefined => {
  const type =
    left.base === "tuple" && right.base === "tuple"
      ? unifiedTuples(left, right, unifyItem)
      : unified(left, right);
  if (type === undefined) {
    return undefined;
  }
  return {
    ...type,
    ...(type.eventUuid === true && !(isEventUuid(left) && isEventUuid(right))
      ? { eventUuid: false }
      : {}),
    ...(left.whenEmpty === undefined && right.whenEmpty === undefined
      ? {}
      : { whenEmpty: "unknown" }),
    ...(left.maybeNaN === true || right.maybeNaN === true
      ? { maybeNaN: true }
      : {}),
  };
};

const unifiedArrays = (
  left: Ty,
  right: Ty,
  unifyItem: Unify,
): Ty | undefined => {
  if (left.item === undefined || right.item === undefined) {
    return left.item === undefined ? right : left;
  }
  const item =
    left.item.base === right.item.base
      ? unifyItem(left.item, right.item)
      : undefined;
  return item === undefined ? undefined : { ...left, item };
};

export const unify = (left: Ty, right: Ty): Ty | undefined =>
  left.base === "array" && right.base === "array"
    ? unifiedArrays(left, right, unify)
    : unifiedValues(left, right, unify);

export const CAST_TARGETS: ReadonlyMap<string, Base> = new Map<string, Base>([
  ["int", "integer"],
  ["integer", "integer"],
  ["float", "float"],
  ["double", "float"],
  ["double precision", "float"],
  ["real", "float"],
  ["text", "string"],
  ["varchar", "string"],
  ["char", "string"],
  ["string", "string"],
  ["boolean", "boolean"],
  ["bool", "boolean"],
  ["date", "date"],
  ["datetime", "datetime"],
  ["timestamp", "datetime"],
  ["timestamptz", "datetime"],
]);
