import { invalidQuery, tooComplex } from "../errors.ts";
import type { CompileState } from "./context.ts";
import type { Ty } from "./types.ts";
import { holdsTuple } from "./types.ts";

const MAX_VALUES = 200;
const MAX_LEVELS = 5;
const MAX_SELECTED_VALUES = 20_000;

interface Size {
  readonly values: number;
  readonly levels: number;
}

const sizeOf = ({ base, item, items }: Ty): Size => {
  const inside = base === "tuple" ? (items ?? []) : [];
  const sizes = (item === undefined ? inside : [item]).map((each) =>
    sizeOf(each),
  );
  return sizes.length === 0
    ? { values: 1, levels: 0 }
    : {
        values: sizes.reduce((total, { values }) => total + values, 0),
        levels: 1 + Math.max(...sizes.map(({ levels }) => levels)),
      };
};

export const checkTupleSize = (type: Ty): Ty => {
  const { values, levels } = sizeOf(type);
  if (values > MAX_VALUES || levels > MAX_LEVELS) {
    throw invalidQuery(
      "too_complex",
      `tuple() can hold at most ${MAX_VALUES} values, in at most ${MAX_LEVELS} levels of tuples and arrays.`,
    );
  }
  return type;
};

export const countTuple = (state: CompileState, type: Ty): Ty => {
  if (holdsTuple(type)) {
    state.tupleValues += sizeOf(type).values;
    if (state.tupleValues > MAX_SELECTED_VALUES) {
      return tooComplex();
    }
  }
  return type;
};
