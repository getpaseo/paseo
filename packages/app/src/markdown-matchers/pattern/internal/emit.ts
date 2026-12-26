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

/** Set when a match is emitted to be read on its own, with no text around it. */
interface Alone {
  /** True when nothing in the pattern consumes text before this point. */
  atStart: boolean;
  /** True when nothing in the pattern consumes text after this point. */
  atEnd: boolean;
}

interface Surroundings {
  before: Neighbor;
  after: Neighbor;
  alone: Alone | null;
}

const OUTSIDE: Neighbor = { set: NO_CHARS, isOutside: true };
const IN_TEXT: Surroundings = { before: OUTSIDE, after: OUTSIDE, alone: null };
const ON_ITS_OWN: Surroundings = { ...IN_TEXT, alone: { atStart: true, atEnd: true } };

// Unescaped, these mean themselves in all four engines. Every other ASCII punctuation character is
// written as \xHH, which no engine reads as syntax, inside a class or out.
const PLAIN_PUNCTUATION = new Set(' !"#%&,-:;=@~');

const WORD = formatSet(WORD_CHARS);

export function emitAlternative(alternative: Sequence): PortableAlternative {
  const parts = emitItems(alternative, IN_TEXT);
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

/**
 * One alternative as it reads against a match alone, between `^` and `$`. A lookaround that reads
 * outside the match is taken to hold, since that text is not there to check.
 */
export function emitWholeMatch(alternative: Sequence): string {
  return emitItems(alternative, ON_ITS_OWN).join("");
}

function emitItems(sequence: Sequence, outside: Surroundings): string[] {
  return sequence.map((item, index) => {
    const preceding = sequence.slice(0, index);
    const following = sequence.slice(index + 1);
    return emitItem(item, {
      before: neighbor(edgeOf(preceding, "last"), outside.before),
      after: neighbor(edgeOf(following, "first"), outside.after),
      alone: outside.alone && {
        atStart: outside.alone.atStart && preceding.every(isAssertion),
        atEnd: outside.alone.atEnd && following.every(isAssertion),
      },
    });
  });
}

function isAssertion(item: Item): boolean {
  return item.kind === "look" || item.kind === "word-boundary";
}

function emitItem(item: Item, surroundings: Surroundings): string {
  if (item.kind === "chars") {
    return formatSet(item.set) + formatRepeat(item.min, item.max);
  }
  if (item.kind === "look") {
    return emitLook(item, formatSet(item.set), surroundings.alone);
  }
  if (item.kind === "word-boundary") {
    return emitWordBoundary(item.negated, surroundings);
  }
  return emitGroup(item, surroundings);
}

function emitLook(
  { behind, negated }: { behind: boolean; negated: boolean },
  set: string,
  alone: Alone | null,
): string {
  // A set never emits a literal ")", "*", "+" or "{", so a lookbehind cannot trip the native
  // wrapper's variable-width check, which reads up to the first ")".
  const look = `(?${behind ? "<" : ""}${negated ? "!" : "="}${set})`;
  if (!alone) {
    return look;
  }
  if (behind ? alone.atStart : alone.atEnd) {
    return "";
  }
  // Elsewhere it may read the match or past it, such as after an optional part. A negative one
  // already holds where there is no text. Boost takes no "^" inside a lookbehind.
  if (negated) {
    return look;
  }
  return behind ? `(?:^|${look})` : `(?:${look}|$)`;
}

function emitGroup(group: Group, surroundings: Surroundings): string {
  // In a repeated group the last character of one round sits before the first of the next.
  const repeats = group.max > 1;
  const { before, after, alone } = surroundings;
  const inside: Surroundings = {
    before: repeats ? widened(before, edgeOfGroup(group, "last")) : before,
    after: repeats ? widened(after, edgeOfGroup(group, "first")) : after,
    alone: alone && repeats ? { atStart: false, atEnd: false } : alone,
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
function emitWordBoundary(negated: boolean, { before, after, alone }: Surroundings): string {
  const afterWord = emitLook({ behind: true, negated: false }, WORD, alone);
  const notAfterWord = emitLook({ behind: true, negated: true }, WORD, alone);
  const beforeWord = emitLook({ behind: false, negated: false }, WORD, alone);
  const notBeforeWord = emitLook({ behind: false, negated: true }, WORD, alone);
  if (isAlwaysWord(before)) {
    return negated ? beforeWord : notBeforeWord;
  }
  if (isNeverWord(before)) {
    return negated ? notBeforeWord : beforeWord;
  }
  if (isAlwaysWord(after)) {
    return negated ? afterWord : notAfterWord;
  }
  if (isNeverWord(after)) {
    return negated ? notAfterWord : afterWord;
  }
  if (before.isOutside) {
    // Both sides unknown where an attempt begins means two lookbehinds at every character of the
    // text. That costs four to five times a single guard, and iOS reads lookbehinds slowly.
    throw new PatternProblem(
      `"${negated ? "\\B" : "\\b"}" at the start of the pattern must be followed by a character that is always a letter, digit or "_", or never one; use a lookbehind such as (?<![A-Za-z0-9_]) instead`,
    );
  }
  if (negated) {
    return `(?:${afterWord}${beforeWord}|${notAfterWord}${notBeforeWord})`;
  }
  return `(?:${afterWord}${notBeforeWord}|${notAfterWord}${beforeWord})`;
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
