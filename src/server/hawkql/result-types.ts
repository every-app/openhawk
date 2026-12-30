import type { Base, Ty } from "./compile/types.ts";

const NAMES: ReadonlyMap<Base, string> = new Map([
  ["integer", "Int64"],
  ["float", "Float64"],
  ["date", "Date"],
  ["null", "Nothing"],
]);

export const resultType = (type: Ty, timezone: string): string => {
  const { base } = type;
  if (base === "array") {
    return `Array(${type.item === undefined ? "Nothing" : resultType(type.item, timezone)})`;
  }
  if (base === "tuple") {
    const name = `Tuple(${(type.items ?? []).map((item) => resultType(item, timezone)).join(", ")})`;
    return type.nullable ? `Nullable(${name})` : name;
  }
  let name = NAMES.get(base) ?? (type.eventUuid === true ? "UUID" : "String");
  if (base === "datetime") {
    const zone =
      type.showsOffset === false ? [] : [`'${type.zone ?? timezone}'`];
    name =
      type.wholeSeconds === true
        ? ["DateTime", ...zone.map((each) => `(${each})`)].join("")
        : `DateTime64(${["6", ...zone].join(", ")})`;
  }
  if (base === "boolean") {
    name = type.printsAsWord === true ? "Bool" : "UInt8";
  }
  return type.shownNullable === true ||
    (type.nullable && type.whenEmpty !== "nan")
    ? `Nullable(${name})`
    : name;
};
