import { Effect } from "effect";

import { packBaseOf } from "./compile/pack-field.ts";
import type { PackBase, PackPlan, PackSort } from "./compile/pack.ts";
import {
  ELEMENT_SEPARATOR,
  FIELD_SEPARATOR,
  NULL_FIELD,
} from "./compile/pack.ts";
import type { Ty } from "./compile/types.ts";
import { HawkQLError } from "./errors.ts";

export const PACK_CAPS = {
  innerRows: 250_000,
  packedBytes: 10 * 1024 * 1024,
  bucketBytes: 1024 * 1024,
} as const;

export type Cell = string | number | boolean | null | readonly string[];

const tooBig = (code: string, message: string) =>
  new HawkQLError({ status: 422, code, message });

const corrupt = (code: string, message: string) =>
  new HawkQLError({ status: 503, code, message });

const refuse = (error: HawkQLError): never => {
  throw error;
};

const malformed = (): never =>
  refuse(corrupt("pack_malformed", "A packed HawkQL result was malformed."));

const HEX = /^(?:[0-9a-f]{2})*$/u;
const INTEGER = /^-?(?:0|[1-9]\d*)$/u;
const FLOAT = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
const NON_FINITE: ReadonlyMap<string, number> = new Map([
  ["NaN", Number.NaN],
  ["inf", Infinity],
  ["-inf", -Infinity],
  ["Infinity", Infinity],
  ["-Infinity", -Infinity],
]);
const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const decodeText = (hex: string): string => {
  if (!HEX.test(hex)) {
    return malformed();
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  try {
    return text.decode(bytes);
  } catch {
    return malformed();
  }
};

const decodeInteger = (field: string): number | string => {
  if (!INTEGER.test(field)) {
    return malformed();
  }
  const value = Number(field);
  return Number.isSafeInteger(value) ? value : field;
};

const decodeFloat = (field: string): number => {
  const special = NON_FINITE.get(field);
  if (special !== undefined) {
    return special;
  }
  const value = Number(field);
  return FLOAT.test(field) && Number.isFinite(value) ? value : malformed();
};

/** The items come twice, joined by two different marks: where the two texts differ, an item ends. */
const decodeList = (field: string): readonly string[] => {
  const packed = decodeText(field);
  const from = packed.indexOf(FIELD_SEPARATOR) + 1;
  const count = Number(packed.slice(0, from - 1));
  if (count === 0) {
    return [];
  }
  const half = (packed.length - from) / 2;
  const items: string[] = [];
  let start = from;
  for (let index = from; index < from + half; index += 1) {
    if (packed[index] !== packed[index + half]) {
      items.push(packed.slice(start, index));
      start = index + 1;
    }
  }
  items.push(packed.slice(start, from + half));
  return items.length === count ? items : malformed();
};

const decodeField = (field: string, base: PackBase): Cell => {
  if (field === NULL_FIELD) {
    return null;
  }
  switch (base) {
    case "string":
    case "datetime":
    case "date": {
      return decodeText(field);
    }
    case "array": {
      return decodeList(field);
    }
    case "integer": {
      return decodeInteger(field);
    }
    case "float": {
      return decodeFloat(field);
    }
    case "boolean": {
      if (field !== "true" && field !== "false") {
        return malformed();
      }
      return field === "true";
    }
    default: {
      return malformed();
    }
  }
};

const finite = (cell: Cell): Cell =>
  typeof cell === "number" && !Number.isFinite(cell) ? null : cell;

export const unpackTuple = (
  { items = [] }: Ty,
  packed: string,
): readonly Cell[] => {
  const fields = packed.split(FIELD_SEPARATOR);
  return fields.length === items.length
    ? items.map((item, index) =>
        finite(decodeField(fields[index] ?? "", packBaseOf(item) ?? "string")),
      )
    : malformed();
};

const checkScope = (projectId: number, fields: readonly string[]) => {
  const [low, high, count] = fields;
  if (count === undefined || !INTEGER.test(count)) {
    malformed();
  }
  const empty = low === NULL_FIELD && high === NULL_FIELD;
  const ours = low === String(projectId) && high === String(projectId);
  if (!(ours || (empty && count === "0"))) {
    refuse(
      corrupt(
        "project_check_failed",
        "The query result failed the project check.",
      ),
    );
  }
};

const decodeElement = (
  projectId: number,
  plan: PackPlan,
  element: string,
): Cell[] => {
  const fields = element.split(FIELD_SEPARATOR);
  if (fields.length !== plan.columns.length + 3) {
    return malformed();
  }
  checkScope(projectId, fields.slice(plan.columns.length));
  return plan.columns.map((column, index) =>
    decodeField(fields[index] ?? "", column.base),
  );
};

const utf8 = new TextEncoder();

export const compareBytes = (left: string, right: string): number => {
  const leftBytes = utf8.encode(left);
  const rightBytes = utf8.encode(right);
  const shared = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < shared; index += 1) {
    const diff = (leftBytes[index] ?? 0) - (rightBytes[index] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return leftBytes.length - rightBytes.length;
};

const compareCells = (base: PackBase, left: Cell, right: Cell): number => {
  if (typeof left === "object" || typeof right === "object") {
    return compareBytes(JSON.stringify(left), JSON.stringify(right));
  }
  if (base === "string" || base === "datetime" || base === "date") {
    return compareBytes(String(left), String(right));
  }
  if (base === "integer") {
    const diff = BigInt(String(left)) - BigInt(String(right));
    return Number(diff > 0n) - Number(diff < 0n);
  }
  const [one, other] = [Number(left), Number(right)];
  return Number(one > other) - Number(one < other);
};

const missing = (cell: Cell): number => {
  if (cell === null) {
    return 2;
  }
  return Number.isNaN(cell) ? 1 : 0;
};

const compareBy =
  (plan: PackPlan, keys: readonly PackSort[]) =>
  (left: readonly Cell[], right: readonly Cell[]): number => {
    for (const key of keys) {
      const one = left[key.index] ?? null;
      const other = right[key.index] ?? null;
      const base = plan.columns[key.index]?.base ?? "string";
      const gap = missing(one) - missing(other);
      if (gap !== 0) {
        return key.nulls === "first" ? -gap : gap;
      }
      if (one === null || other === null) {
        continue;
      }
      const order = compareCells(base, one, other);
      if (order !== 0) {
        return key.direction === "asc" ? order : -order;
      }
    }
    return 0;
  };

const unpackSync = (
  projectId: number,
  plan: PackPlan,
  buckets: readonly Readonly<Record<string, unknown>>[],
): Cell[][] => {
  let elements = 0;
  let bytes = 0;
  for (const bucket of buckets) {
    const packed = bucket["c1"];
    const count = Number(bucket["c2"]);
    if (
      typeof packed !== "string" ||
      !Number.isSafeInteger(count) ||
      count < 1
    ) {
      return malformed();
    }
    elements += count;
    bytes += packed.length;
    if (packed.length > PACK_CAPS.bucketBytes) {
      refuse(
        tooBig(
          "pack_bucket_too_large",
          `A packed bucket is over ${PACK_CAPS.bucketBytes} bytes; narrow the query.`,
        ),
      );
    }
  }
  if (elements > PACK_CAPS.innerRows) {
    refuse(
      tooBig(
        "pack_rows_exceeded",
        `The query packed ${elements} rows, over the ${PACK_CAPS.innerRows}-row cap; aggregate or filter more.`,
      ),
    );
  }
  if (bytes > PACK_CAPS.packedBytes) {
    refuse(
      tooBig(
        "pack_too_large",
        `The packed result is over ${PACK_CAPS.packedBytes} bytes; narrow the query.`,
      ),
    );
  }
  const rows: Cell[][] = [];
  for (const bucket of buckets) {
    const packed = String(bucket["c1"]);
    const decoded = packed
      .split(ELEMENT_SEPARATOR)
      .map((element) => decodeElement(projectId, plan, element));
    if (decoded.length !== Number(bucket["c2"])) {
      return malformed();
    }
    for (const row of decoded) {
      rows.push(row);
    }
  }
  const all = plan.columns.map((_column, index): PackSort => ({
    index,
    direction: "asc",
    nulls: "last",
  }));
  return rows
    .toSorted(compareBy(plan, [...plan.order, ...all]))
    .slice(plan.offset, plan.offset + plan.limit)
    .map((row) => row.map((cell) => finite(cell)));
};

export const unpack = (
  projectId: number,
  plan: PackPlan,
  buckets: readonly Readonly<Record<string, unknown>>[],
): Effect.Effect<readonly (readonly Cell[])[], HawkQLError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(unpackSync(projectId, plan, buckets));
    } catch (error) {
      if (error instanceof HawkQLError) {
        return Effect.fail(error);
      }
      throw error;
    }
  });
