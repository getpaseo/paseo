import {
  type CharRange,
  type CharSet,
  NO_CHARS,
  WORD_CHARS,
  isWithin,
  onlyChar,
  overlaps,
  union,
} from "./char-set";
import { type Group, type Item, PatternProblem, type Sequence } from "./syntax";

/** One top-level alternative in the syntax shared by JavaScript, ICU, java.util.regex and Boost. */
export interface PortableAlternative {
  /** Leading lookbehinds, kept apart so alternatives that share them can share one check. */
  readonly guard: string;
  readonly body: string;
  /** Characters a match can begin with. */
  readonly first: CharSet;
}

/** The character next to a point in the pattern, on one side. */
interface Neighbor {
  set: CharSet;
  /** True when text outside the pattern, or no text at all, can sit there. */
  isOutside: boolean;
}

interface Neighbors {
  before: Neighbor;
  after: Neighbor;
}

const OUTSIDE: Neighbor = { set: NO_CHARS, isOutside: true };

// Unescaped, these mean themselves in all four engines. Every other ASCII punctuation character is
// written as \xHH, which no engine reads as syntax, inside a class or out.
const PLAIN_PUNCTUATION = new Set(' !"#%&,-:;=@~');

const WORD = formatSet(WORD_CHARS);
const AFTER_WORD = `(?<=${WORD})`;
const NOT_AFTER_WORD = `(?<!${WORD})`;
const BEFORE_WORD = `(?=${WORD})`;
const NOT_BEFORE_WORD = `(?!${WORD})`;

export function emitAlternative(alternative: Sequence): PortableAlternative {
  const parts = emitItems(alternative, { before: OUTSIDE, after: OUTSIDE });
  let guardLength = 0;
  while (guardLength < parts.length && parts[guardLength].startsWith("(?<")) {
    guardLength += 1;
  }
  return {
    guard: parts.slice(0, guardLength).join(""),
    body: parts.slice(guardLength).join(""),
    first: edgeOf(alternative, "first").set,
  };
}

function emitItems(sequence: Sequence, outside: Neighbors): string[] {
  return sequence.map((item, index) => {
    const before = neighbor(edgeOf(sequence.slice(0, index), "last"), outside.before);
    const after = neighbor(edgeOf(sequence.slice(index + 1), "first"), outside.after);
    return emitItem(item, { before, after });
  });
}

function emitItem(item: Item, neighbors: Neighbors): string {
  if (item.kind === "chars") {
    return formatSet(item.set) + formatRepeat(item.min, item.max);
  }
  if (item.kind === "look") {
    // A set never emits a literal ")", "*", "+" or "{", so a lookbehind cannot trip the native
    // wrapper's variable-width check, which reads up to the first ")".
    return `(?${item.behind ? "<" : ""}${item.negated ? "!" : "="}${formatSet(item.set)})`;
  }
  if (item.kind === "word-boundary") {
    return emitWordBoundary(item.negated, neighbors);
  }
  return emitGroup(item, neighbors);
}

function emitGroup(group: Group, neighbors: Neighbors): string {
  // In a repeated group the last character of one round sits before the first of the next.
  const repeats = group.max > 1;
  const inside: Neighbors = {
    before: repeats ? widened(neighbors.before, edgeOfGroup(group, "last")) : neighbors.before,
    after: repeats ? widened(neighbors.after, edgeOfGroup(group, "first")) : neighbors.after,
  };
  const alternatives = group.alternatives.map((alternative) =>
    emitItems(alternative, inside).join(""),
  );
  return `(?:${alternatives.join("|")})${formatRepeat(group.min, group.max)}`;
}

/**
 * `\b` and `\B` read Unicode letters on ICU and java.util.regex. A lookaround over the ASCII
 * word characters reads the same everywhere. One side is usually known from the pattern, which
 * leaves one check on the other side.
 */
function emitWordBoundary(negated: boolean, { before, after }: Neighbors): string {
  if (isAlwaysWord(before)) {
    return negated ? BEFORE_WORD : NOT_BEFORE_WORD;
  }
  if (isNeverWord(before)) {
    return negated ? NOT_BEFORE_WORD : BEFORE_WORD;
  }
  if (isAlwaysWord(after)) {
    return negated ? AFTER_WORD : NOT_AFTER_WORD;
  }
  if (isNeverWord(after)) {
    return negated ? NOT_AFTER_WORD : AFTER_WORD;
  }
  if (before.isOutside) {
    // Both sides unknown where an attempt begins means two lookbehinds at every character of the
    // text. That costs four to five times a single guard, and iOS reads lookbehinds slowly.
    throw new PatternProblem(
      `"${negated ? "\\B" : "\\b"}" at the start of the pattern must be followed by a character that is always a letter, digit or "_", or never one; use a lookbehind such as (?<![A-Za-z0-9_]) instead`,
    );
  }
  if (negated) {
    return `(?:${AFTER_WORD}${BEFORE_WORD}|${NOT_AFTER_WORD}${NOT_BEFORE_WORD})`;
  }
  return `(?:${AFTER_WORD}${NOT_BEFORE_WORD}|${NOT_AFTER_WORD}${BEFORE_WORD})`;
}

function isAlwaysWord(side: Neighbor): boolean {
  return !side.isOutside && isWithin(side.set, WORD_CHARS);
}

function isNeverWord(side: Neighbor): boolean {
  return !side.isOutside && !overlaps(side.set, WORD_CHARS);
}

interface Edge {
  /** Characters the sequence can begin (or end) with. */
  set: CharSet;
  /** True when the sequence can match without consuming a character. */
  canBeEmpty: boolean;
}

function neighbor(edge: Edge, beyond: Neighbor): Neighbor {
  if (!edge.canBeEmpty) {
    return { set: edge.set, isOutside: false };
  }
  return { set: union(edge.set, beyond.set), isOutside: beyond.isOutside };
}

function widened(side: Neighbor, edge: Edge): Neighbor {
  return { set: union(side.set, edge.set), isOutside: side.isOutside };
}

function edgeOf(sequence: Sequence, side: "first" | "last"): Edge {
  const ordered = side === "first" ? sequence : sequence.toReversed();
  let set = NO_CHARS;
  for (const item of ordered) {
    if (item.kind === "chars") {
      set = union(set, item.set);
      if (item.min > 0) {
        return { set, canBeEmpty: false };
      }
    }
    if (item.kind === "group") {
      const edge = edgeOfGroup(item, side);
      set = union(set, edge.set);
      if (!edge.canBeEmpty) {
        return { set, canBeEmpty: false };
      }
    }
  }
  return { set, canBeEmpty: true };
}

function edgeOfGroup(group: Group, side: "first" | "last"): Edge {
  const edges = group.alternatives.map((alternative) => edgeOf(alternative, side));
  return {
    set: edges.map((edge) => edge.set).reduce(union),
    canBeEmpty: group.min === 0 || edges.some((edge) => edge.canBeEmpty),
  };
}

function formatSet(set: CharSet): string {
  const only = onlyChar(set);
  if (only !== null) {
    return formatChar(only, "outside-class");
  }
  return `[${set.map(formatRange).join("")}]`;
}

function formatRange([first, last]: CharRange): string {
  const from = formatChar(first, "in-class");
  const to = formatChar(last, "in-class");
  if (first === last) {
    return from;
  }
  return last === first + 1 ? from + to : `${from}-${to}`;
}

function formatChar(codeUnit: number, place: "in-class" | "outside-class"): string {
  const char = String.fromCharCode(codeUnit);
  if (codeUnit >= 0x80 || /[A-Za-z0-9_]/.test(char)) {
    return char;
  }
  if (place === "outside-class" && PLAIN_PUNCTUATION.has(char)) {
    return char;
  }
  return `\\x${codeUnit.toString(16).padStart(2, "0")}`;
}

function formatRepeat(min: number, max: number): string {
  if (max === Infinity) {
    if (min === 0) {
      return "*";
    }
    return min === 1 ? "+" : `{${min},}`;
  }
  if (min === max) {
    return min === 1 ? "" : `{${min}}`;
  }
  return min === 0 && max === 1 ? "?" : `{${min},${max}}`;
}
