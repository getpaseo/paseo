import type { CharSet } from "./char-set";

/** One character from `set`, repeated between `min` and `max` times. `max` is Infinity for `+`. */
export interface Chars {
  kind: "chars";
  set: CharSet;
  min: number;
  max: number;
  /** The author's text for this item, for problem messages. */
  text: string;
  /** `text` without its repeat. */
  atom: string;
}

/** Alternatives taken between `min` and `max` times. `max` is never Infinity. */
export interface Group {
  kind: "group";
  alternatives: readonly Sequence[];
  min: number;
  max: number;
  text: string;
}

/** `\b`, or `\B` when negated. */
export interface WordBoundary {
  kind: "word-boundary";
  negated: boolean;
}

/** A lookahead or lookbehind over one character. */
export interface Look {
  kind: "look";
  behind: boolean;
  negated: boolean;
  set: CharSet;
}

export type Item = Chars | Group | WordBoundary | Look;
export type Sequence = readonly Item[];

/** Why a pattern is not accepted, in words for the plugin author. */
export class PatternProblem extends Error {}
