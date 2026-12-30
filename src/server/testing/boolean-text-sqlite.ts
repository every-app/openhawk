import { closing, opening } from "./sql-spans.ts";

const QUOTED = /'(?:''|[^'])*'|"(?:""|[^"])*"/uy;
const COMPARES =
  /^(?:NOT | (?:[=<>]|!=|<>|<=|>=|AND|OR|LIKE|ILIKE|IS|(?:NOT )?IN) )/u;
const COLUMN = /^"(?<relation>\w+)"\."(?<name>\w+)"$/u;
const CAST_COLUMN = /CAST\((?<column>"\w+"\."\w+") AS VARCHAR\)/gu;
const CASE_WORD = /^ (?:WHEN |THEN |ELSE |END\b)/u;
const KEEPS_KIND = /^(?:coalesce|min|max|nullif|first_value|any_value)\(/u;

const outside = (
  sql: string,
  visit: (rest: string, index: number) => boolean,
): number => {
  let index = 0;
  while (index < sql.length) {
    QUOTED.lastIndex = index;
    const quoted = QUOTED.exec(sql);
    if (quoted) {
      index += quoted[0].length;
    } else if (sql.charAt(index) === "(") {
      index = closing(sql, index);
    } else {
      if (visit(sql.slice(index), index)) {
        return index;
      }
      index += 1;
    }
  }
  return -1;
};

const partsOf = (sql: string): readonly string[] => {
  const parts: string[] = [];
  let start = 0;
  outside(sql, (rest, index) => {
    if (rest.startsWith(", ")) {
      parts.push(sql.slice(start, index));
      start = index + 2;
    }
    return false;
  });
  return [...parts, sql.slice(start)];
};

const resultsOf = (sql: string): readonly string[] => {
  const results: string[] = [];
  let start: number | undefined;
  outside(sql, (rest, index) => {
    const word = CASE_WORD.exec(rest)?.[0];
    if (word === undefined) {
      return false;
    }
    if (start !== undefined) {
      results.push(sql.slice(start, index));
    }
    start =
      word === " THEN " || word === " ELSE " ? index + word.length : undefined;
    return false;
  });
  return results;
};

const selected = (
  whole: string,
  relation: string,
  name: string,
): string | undefined => {
  const end = whole.indexOf(`) AS "${relation}"`);
  if (end === -1) {
    return undefined;
  }
  const query = whole.slice(opening(whole, end + 1) + 1, end);
  const from = outside(query, (rest) => rest.startsWith(" FROM "));
  const ending = ` AS "${name}"`;
  return partsOf(query.slice("SELECT ".length, from === -1 ? undefined : from))
    .find((part) => part.endsWith(ending))
    ?.slice(0, -ending.length);
};

const isBoolean = (whole: string, sql: string): boolean => {
  if (sql === "TRUE" || sql === "FALSE" || sql.startsWith("bool_or(")) {
    return true;
  }
  if (sql.startsWith("(") && closing(sql, 0) === sql.length) {
    return isBoolean(whole, sql.slice(1, -1));
  }
  const column = COLUMN.exec(sql)?.groups;
  if (column !== undefined) {
    const source = selected(
      whole,
      column["relation"] ?? "",
      column["name"] ?? "",
    );
    return source !== undefined && isBoolean(whole, source);
  }
  if (sql.startsWith("CASE ")) {
    return resultsOf(sql).some((result) => isBoolean(whole, result));
  }
  if (KEEPS_KIND.test(sql) && closing(sql, sql.indexOf("(")) === sql.length) {
    return partsOf(sql.slice(sql.indexOf("(") + 1, -1)).some((part) =>
      isBoolean(whole, part),
    );
  }
  return outside(sql, (rest) => COMPARES.test(rest)) !== -1;
};

const VARCHAR = " AS VARCHAR";

const comparisonsAsWords = (sql: string): string => {
  let out = sql;
  for (let at = out.lastIndexOf("CAST("); at >= 0;) {
    const end = closing(out, at + 4);
    const inner = out.slice(at + 5, end - 1);
    const value = inner.slice(0, -VARCHAR.length);
    if (
      inner.endsWith(VARCHAR) &&
      !COLUMN.test(value) &&
      isBoolean(out, value)
    ) {
      out = `${out.slice(0, at)}(CASE ${value} WHEN 1 THEN 'true' WHEN 0 THEN 'false' END)${out.slice(end)}`;
    }
    at = at === 0 ? -1 : out.lastIndexOf("CAST(", at - 1);
  }
  return out;
};

export const booleansAsWords = (sql: string): string =>
  comparisonsAsWords(sql).replaceAll(
    CAST_COLUMN,
    (cast: string, column: string) =>
      isBoolean(sql, column)
        ? `(CASE ${column} WHEN 1 THEN 'true' WHEN 0 THEN 'false' ELSE ${cast} END)`
        : cast,
  );
