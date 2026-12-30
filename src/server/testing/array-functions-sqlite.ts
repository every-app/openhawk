import type { DatabaseSync } from "node:sqlite";

type SqlValue = string | number | bigint | Uint8Array | null;
type Item = string | number | boolean;

const isItem = (item: unknown): item is Item =>
  typeof item === "string" ||
  typeof item === "number" ||
  typeof item === "boolean";

const itemsOf = (value: SqlValue | undefined): readonly Item[] | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(String(value));
  return Array.isArray(parsed)
    ? parsed.filter((item) => isItem(item))
    : undefined;
};

const plain = (value: SqlValue | undefined): Item =>
  typeof value === "number" ? value : String(value);

const byBytes = (left: Item, right: Item): number =>
  typeof left === "number" && typeof right === "number"
    ? left - right
    : Buffer.compare(Buffer.from(String(left)), Buffer.from(String(right)));

const mapped =
  (change: (items: readonly Item[], ...rest: SqlValue[]) => readonly Item[]) =>
  (value: SqlValue, ...rest: SqlValue[]): string | null => {
    const items = itemsOf(value);
    return items === undefined ? null : JSON.stringify(change(items, ...rest));
  };

export const registerArrayFunctions = (db: DatabaseSync): void => {
  db.function("make_array", { varargs: true }, (...items: SqlValue[]) =>
    JSON.stringify(items.map((item) => (item === null ? null : plain(item)))),
  );
  db.function("string_to_array", (value, separator) => {
    if (value === null) {
      return null;
    }
    return JSON.stringify(
      value === "" ? [] : String(value).split(String(separator)),
    );
  });
  db.function(
    "array_to_string",
    (value, separator) => itemsOf(value)?.join(String(separator)) ?? null,
  );
  db.function("array_has", (value, wanted) => {
    const items = itemsOf(value);
    return items === undefined || wanted === null
      ? null
      : Number(items.includes(plain(wanted)));
  });
  db.function("array_position", (value, wanted) => {
    const at = itemsOf(value)?.indexOf(plain(wanted)) ?? -1;
    return at === -1 ? null : at + 1;
  });
  db.function(
    "array_sort",
    mapped((items) => items.toSorted(byBytes)),
  );
  db.function(
    "array_reverse",
    mapped((items) => items.toReversed()),
  );
  db.function(
    "array_distinct",
    mapped((items) => [...new Set(items)]),
  );
  db.function("array_slice", { varargs: true }, (...args: SqlValue[]) => {
    const [value = null, from = null, through = null] = args;
    return mapped((items) => items.slice(Number(from) - 1, Number(through)))(
      value,
    );
  });
};
