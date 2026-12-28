import {
  type CharSet,
  DIGITS,
  HIGH_SURROGATES,
  LOW_SURROGATES,
  LOWERCASE,
  NON_ASCII,
  SURROGATES,
  UPPERCASE,
  WORD_CHARS,
  charSet,
  intersection,
  onlyChar,
  overlaps,
  shifted,
  singleChar,
  union,
} from "./char-set";
import { type Chars, type Item, PatternProblem, type Sequence } from "./syntax";

export const MAX_REPEAT_COUNT = 64;
export const MAX_GROUP_REPEAT_COUNT = 16;

const FLAG_PROBLEMS: Record<string, string> = {
  m: "^ and $ are not supported, so it has no effect",
  s: '"." is not supported, so it has no effect',
  u: "\\d, \\w and \\b always match ASCII only, on every platform",
  v: "\\d, \\w and \\b always match ASCII only, on every platform",
  y: "Paseo decides where matching starts",
};

const UNSUPPORTED_SYNTAX: Record<string, string> = {
  ".": '"." is not supported; list the characters it should match, such as [A-Za-z0-9]',
  "^": '"^" is not supported; use \\b or a lookbehind such as (?<![A-Za-z0-9_]) to say what comes before a match',
  $: '"$" is not supported; use \\b or a lookahead such as (?![A-Za-z0-9_]) to say what comes after a match',
  "{": 'write "\\{" to match "{"',
  "}": 'write "\\}" to match "}"',
  "]": 'write "\\]" to match "]"',
  ")": 'write "\\)" to match ")"',
};

const UNSUPPORTED_ESCAPES: Record<string, string> = {
  s: '"\\s" is not supported; write a space, or a class such as [ \\t]',
  D: '"\\D" is not supported; list the characters to match, such as [A-Za-z]',
  W: '"\\W" is not supported; list the characters to match, such as [-./]',
  S: '"\\S" is not supported; list the characters to match, such as [A-Za-z0-9]',
  B: '"\\B" is not supported inside [...]',
  k: 'the backreference "\\k" is not supported',
  p: '"\\p" is not supported; list the characters to match, such as [A-Za-z]',
  P: '"\\P" is not supported; list the characters to match, such as [A-Za-z]',
};

const CONTROL_ESCAPES: Record<string, number> = { t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d };

const LINE_SEPARATORS: CharSet = [[0x2028, 0x2029]];
const CASE_OFFSET = 0x20;

interface Cursor {
  readonly source: string;
  readonly ignoreCase: boolean;
  index: number;
}

interface Repeat {
  min: number;
  max: number;
}

/** Reads `pattern` as the supported subset of JavaScript regex syntax, or throws a PatternProblem. */
export function parsePattern(pattern: RegExp): Sequence[] {
  for (const flag of pattern.flags) {
    if (flag !== "i" && flag !== "g") {
      const reason = FLAG_PROBLEMS[flag] ?? 'only "i" and "g" are supported';
      throw new PatternProblem(`remove the "${flag}" flag: ${reason}`);
    }
  }
  const cursor: Cursor = { source: pattern.source, ignoreCase: pattern.ignoreCase, index: 0 };
  const alternatives = parseAlternatives(cursor);
  if (cursor.index < cursor.source.length) {
    throw new PatternProblem(UNSUPPORTED_SYNTAX[")"]);
  }
  return hoistSoleGroup(alternatives);
}

/** `(a|b)` around a whole pattern means the same as `a|b`. */
function hoistSoleGroup(alternatives: Sequence[]): Sequence[] {
  if (alternatives.length !== 1 || alternatives[0].length !== 1) {
    return alternatives;
  }
  const item = alternatives[0][0];
  if (item.kind !== "group" || item.min !== 1 || item.max !== 1) {
    return alternatives;
  }
  return hoistSoleGroup([...item.alternatives]);
}

function parseAlternatives(cursor: Cursor): Sequence[] {
  const alternatives = [parseSequence(cursor)];
  while (cursor.source[cursor.index] === "|") {
    cursor.index += 1;
    alternatives.push(parseSequence(cursor));
  }
  return alternatives;
}

function parseSequence(cursor: Cursor): Sequence {
  const items: Item[] = [];
  while (cursor.index < cursor.source.length && !"|)".includes(cursor.source[cursor.index])) {
    items.push(parseItem(cursor));
  }
  if (items.length === 0) {
    throw new PatternProblem(
      "the pattern has an empty alternative; write (?:...)? to make a part optional",
    );
  }
  rejectSplitSurrogatePairs(items);
  return items;
}

function parseItem(cursor: Cursor): Item {
  const start = cursor.index;
  const char = cursor.source[start];
  if (char === "(") {
    return parseGroupOrLook(cursor);
  }
  if (char === "*" || char === "+" || char === "?") {
    throw new PatternProblem(`"${char}" has nothing to repeat`);
  }
  if (char in UNSUPPORTED_SYNTAX) {
    throw new PatternProblem(UNSUPPORTED_SYNTAX[char]);
  }
  const escaped = cursor.source[start + 1];
  if (char === "\\" && (escaped === "b" || escaped === "B")) {
    cursor.index += 2;
    return { kind: "word-boundary", negated: escaped === "B" };
  }
  const written = char === "[" ? parseClass(cursor) : parseCharacter(cursor, "outside-class");
  const set = cursor.ignoreCase ? withBothCases(written) : written;
  const atom = cursor.source.slice(start, cursor.index);
  const repeat = parseRepeat(cursor);
  return { kind: "chars", set, ...repeat, text: cursor.source.slice(start, cursor.index), atom };
}

function parseGroupOrLook(cursor: Cursor): Item {
  const start = cursor.index;
  const look = /^\(\?(<?)([=!])/.exec(cursor.source.slice(start, start + 4));
  if (look) {
    cursor.index += look[0].length;
    const body = parseGroupBody(cursor);
    const text = cursor.source.slice(start, cursor.index);
    // JavaScript itself refuses a repeat on \b or a lookbehind, but allows one on a lookahead.
    if ("?*+{".includes(cursor.source[cursor.index] ?? " ")) {
      throw new PatternProblem(`"${text}" cannot be repeated`);
    }
    return {
      kind: "look",
      behind: look[1] === "<",
      negated: look[2] === "!",
      set: lookSet(body, text),
    };
  }
  cursor.index += groupOpeningLength(cursor.source.slice(start));
  const alternatives = parseGroupBody(cursor);
  const repeat = parseRepeat(cursor);
  const text = cursor.source.slice(start, cursor.index);
  if (repeat.max === Infinity) {
    throw new PatternProblem(
      `"${text}" repeats a group without a limit, which is not supported; repeat one character or class, or give the group a limit such as {1,4}`,
    );
  }
  if (repeat.max > MAX_GROUP_REPEAT_COUNT) {
    throw new PatternProblem(
      `"${text}" repeats a group more than ${MAX_GROUP_REPEAT_COUNT} times; the limit is ${MAX_GROUP_REPEAT_COUNT}`,
    );
  }
  if (repeat.max > 1 && alternatives.some(holdsRepeatedGroup)) {
    throw new PatternProblem(
      `"${text}" repeats a group that holds another repeated group, which is not supported; write the inner group out, or repeat one character or class`,
    );
  }
  return { kind: "group", alternatives, ...repeat, text };
}

/** Capturing and named groups only group: a match reports its whole text. */
function groupOpeningLength(rest: string): number {
  if (rest.startsWith("(?:")) {
    return 3;
  }
  const named = /^\(\?<[A-Za-z_$][A-Za-z0-9_$]*>/.exec(rest);
  if (named) {
    return named[0].length;
  }
  if (rest.startsWith("(?")) {
    throw new PatternProblem(
      `"${rest.slice(0, 3)}" groups are not supported; for case, set the i flag on the whole pattern`,
    );
  }
  return 1;
}

function holdsRepeatedGroup(sequence: Sequence): boolean {
  return sequence.some(
    (item) => item.kind === "group" && (item.max > 1 || item.alternatives.some(holdsRepeatedGroup)),
  );
}

function parseGroupBody(cursor: Cursor): Sequence[] {
  const alternatives = parseAlternatives(cursor);
  if (cursor.source[cursor.index] !== ")") {
    throw new PatternProblem("a group is missing its closing parenthesis");
  }
  cursor.index += 1;
  return alternatives;
}

function lookSet(body: Sequence[], text: string): CharSet {
  const item = body.length === 1 && body[0].length === 1 ? body[0][0] : null;
  if (item?.kind !== "chars" || item.min !== 1 || item.max !== 1) {
    throw new PatternProblem(
      `"${text}" is not supported; a lookahead or lookbehind takes one character or class, such as (?<![A-Za-z0-9_])`,
    );
  }
  return item.set;
}

function parseClass(cursor: Cursor): CharSet {
  const start = cursor.index;
  cursor.index += 1;
  if (cursor.source[cursor.index] === "^") {
    throw new PatternProblem(
      "negated classes such as [^a] are not supported; list the characters to match",
    );
  }
  let set: CharSet = [];
  while (cursor.source[cursor.index] !== "]") {
    if (cursor.index >= cursor.source.length) {
      throw new PatternProblem('a class is missing its closing "]"');
    }
    set = union(set, parseClassMember(cursor));
  }
  cursor.index += 1;
  const text = cursor.source.slice(start, cursor.index);
  if (set.length === 0) {
    throw new PatternProblem('"[]" matches nothing; list the characters to match');
  }
  if (overlaps(set, SURROGATES)) {
    throw new PatternProblem(
      `"${text}" holds a character outside the Basic Multilingual Plane, such as an emoji, which is not supported inside [...]; write it outside the class`,
    );
  }
  return set;
}

function parseClassMember(cursor: Cursor): CharSet {
  const first = parseCharacter(cursor, "in-class");
  const isRange = cursor.source[cursor.index] === "-" && cursor.source[cursor.index + 1] !== "]";
  if (!isRange) {
    return first;
  }
  cursor.index += 1;
  const last = parseCharacter(cursor, "in-class");
  const from = onlyChar(first);
  const to = onlyChar(last);
  if (from === null || to === null || from > to) {
    throw new PatternProblem(
      'a range inside [...] needs one character on each side, such as a-z; write "\\-" for a hyphen',
    );
  }
  return [[from, to]];
}

function parseCharacter(cursor: Cursor, place: "in-class" | "outside-class"): CharSet {
  const start = cursor.index;
  let set: CharSet;
  if (cursor.source[start] === "\\") {
    set = parseEscape(cursor, place);
  } else {
    set = singleChar(cursor.source.charCodeAt(start));
    cursor.index += 1;
  }
  const text = cursor.source.slice(start, cursor.index);
  if (overlaps(set, LINE_SEPARATORS)) {
    throw new PatternProblem("the line separators U+2028 and U+2029 are not supported");
  }
  if (cursor.ignoreCase && overlaps(set, NON_ASCII)) {
    throw new PatternProblem(
      `the i flag covers ASCII letters only, and the pattern has "${text}"; remove the flag and write both cases, such as [éÉ]`,
    );
  }
  return set;
}

function parseEscape(cursor: Cursor, place: "in-class" | "outside-class"): CharSet {
  const letter = cursor.source[cursor.index + 1];
  cursor.index += 2;
  if (letter === "d") {
    return DIGITS;
  }
  if (letter === "w") {
    return WORD_CHARS;
  }
  if (letter === "b" && place === "in-class") {
    return singleChar(0x08);
  }
  if (letter in CONTROL_ESCAPES) {
    return singleChar(CONTROL_ESCAPES[letter]);
  }
  if (letter === "x") {
    return singleChar(parseHex(cursor, 2, "\\x"));
  }
  if (letter === "u") {
    return singleChar(parseHex(cursor, 4, "\\u"));
  }
  if (letter === "c") {
    return singleChar(parseControlLetter(cursor));
  }
  if (letter === "0" && !/[0-9]/.test(cursor.source[cursor.index] ?? "")) {
    return singleChar(0);
  }
  if (/[0-9]/.test(letter)) {
    throw new PatternProblem(`the backreference or octal escape "\\${letter}" is not supported`);
  }
  if (letter in UNSUPPORTED_ESCAPES) {
    throw new PatternProblem(UNSUPPORTED_ESCAPES[letter]);
  }
  const code = letter.charCodeAt(0);
  if (code >= 0x80 || /[A-Za-z]/.test(letter)) {
    throw new PatternProblem(`"\\${letter}" is not a supported escape; write "${letter}"`);
  }
  return singleChar(code);
}

function parseHex(cursor: Cursor, length: number, escape: string): number {
  const digits = cursor.source.slice(cursor.index, cursor.index + length);
  if (digits.length !== length || !/^[0-9A-Fa-f]+$/.test(digits)) {
    throw new PatternProblem(`"${escape}" needs exactly ${length} hex digits`);
  }
  cursor.index += length;
  return Number.parseInt(digits, 16);
}

function parseControlLetter(cursor: Cursor): number {
  const letter = cursor.source[cursor.index] ?? "";
  if (!/^[A-Za-z]$/.test(letter)) {
    throw new PatternProblem('"\\c" needs a letter, such as \\cI');
  }
  cursor.index += 1;
  return letter.charCodeAt(0) % 32;
}

/** The i flag without the u flag folds ASCII letters only, so both cases are written out. */
function withBothCases(set: CharSet): CharSet {
  const asUppercase = shifted(intersection(set, LOWERCASE), -CASE_OFFSET);
  const asLowercase = shifted(intersection(set, UPPERCASE), CASE_OFFSET);
  return charSet([...set, ...asUppercase, ...asLowercase]);
}

function parseRepeat(cursor: Cursor): Repeat {
  const start = cursor.index;
  const repeat = readRepeat(cursor);
  const text = cursor.source.slice(start, cursor.index);
  if (text !== "" && cursor.source[cursor.index] === "?") {
    throw new PatternProblem(`the lazy repeat "${text}?" is not supported; use "${text}"`);
  }
  if (repeat.max === 0) {
    throw new PatternProblem(`"${text}" repeats zero times; remove that part of the pattern`);
  }
  const largestCount = repeat.max === Infinity ? repeat.min : repeat.max;
  if (largestCount > MAX_REPEAT_COUNT) {
    throw new PatternProblem(
      `"${text}" has a count above ${MAX_REPEAT_COUNT}; the limit is ${MAX_REPEAT_COUNT}`,
    );
  }
  return repeat;
}

function readRepeat(cursor: Cursor): Repeat {
  const char = cursor.source[cursor.index];
  if (char === "?" || char === "*" || char === "+") {
    cursor.index += 1;
    return { min: char === "+" ? 1 : 0, max: char === "?" ? 1 : Infinity };
  }
  if (char !== "{") {
    return { min: 1, max: 1 };
  }
  const counted = /^\{([0-9]+)(,([0-9]*))?\}/.exec(cursor.source.slice(cursor.index));
  if (!counted) {
    throw new PatternProblem(UNSUPPORTED_SYNTAX["{"]);
  }
  cursor.index += counted[0].length;
  const min = Number(counted[1]);
  if (counted[2] === undefined) {
    return { min, max: min };
  }
  return { min, max: counted[3] === "" ? Infinity : Number(counted[3]) };
}

/**
 * Without the `u` flag a character outside the Basic Multilingual Plane is two code units.
 * It is portable only as a whole: the engines that match by code point never see half of one.
 */
function rejectSplitSurrogatePairs(items: readonly Item[]): void {
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind !== "chars" || !overlaps(item.set, SURROGATES)) {
      continue;
    }
    const next = items[index + 1];
    const isWholePair =
      isOne(item, HIGH_SURROGATES) && next?.kind === "chars" && isOne(next, LOW_SURROGATES);
    if (!isWholePair) {
      throw new PatternProblem(
        "a character outside the Basic Multilingual Plane, such as an emoji, cannot take a repeat; write it once, or put it in a group that is optional or has a fixed count",
      );
    }
    index += 1;
  }
}

function isOne(item: Chars, within: CharSet): boolean {
  return item.min === 1 && item.max === 1 && overlaps(item.set, within);
}
