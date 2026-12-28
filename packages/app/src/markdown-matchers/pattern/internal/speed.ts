import {
  ALL_CHARS,
  type CharSet,
  NO_CHARS,
  WORD_CHARS,
  intersection,
  isWithin,
  overlaps,
  union,
  without,
} from "./char-set";
import { type Chars, type Group, type Item, PatternProblem, type Sequence } from "./syntax";

/**
 * The engines backtrack, so a pattern's worst case depends on its shape. Two numbers bound it:
 *
 * - restarts: places inside the text one attempt reads where another attempt can begin. Each one
 *   makes the engine read that text again.
 * - ways: how many times one attempt can run the rest of the pattern over the same text.
 *
 * Their product bounds the steps per character of text, whatever the text is.
 */
export const MAX_WORK = 8;
export const MAX_ALTERNATIVES = 32;

/** Throws a PatternProblem unless every engine matches `alternatives` in time linear in the text. */
export function requireFastMatching(alternatives: readonly Sequence[]): void {
  const alternativeCount = countAlternatives(alternatives);
  if (alternativeCount > MAX_ALTERNATIVES) {
    throw new PatternProblem(
      `the pattern has ${alternativeCount} alternatives separated by "|"; the limit is ${MAX_ALTERNATIVES}`,
    );
  }
  for (const alternative of alternatives) {
    requireFastAlternative(alternative);
  }
}

function requireFastAlternative(alternative: Sequence): void {
  if (minLength(alternative) === 0) {
    throw new PatternProblem(
      "the pattern can match empty text; make at least one character required",
    );
  }
  const { ways, endless } = restOfPattern(alternative, END_OF_PATTERN);
  // The walk over start positions follows each way through parts that consume nothing, so it
  // only runs on a pattern within the limit. A count above the limit is a lower bound.
  if (ways > MAX_WORK) {
    throw tooManyWays(ways);
  }
  const windows = startWindows(alternative);
  const { restarts } = restartsInSequence(alternative, NO_CHARS, { windows, passed: [] });
  // Reported after the restarts, whose advice (guard the start) is the first thing to fix.
  if (endless) {
    throw new PatternProblem(
      `"${endless.text}" can also match the text that follows it, and that text has no length limit, which is slow on long text; make the part after "${endless.text}" start with a character that "${endless.text}" cannot match`,
    );
  }
  if ((restarts + 1) * ways <= MAX_WORK) {
    return;
  }
  if (ways > restarts + 1) {
    throw tooManyWays(ways);
  }
  throw new PatternProblem(
    `the pattern can start again in ${restarts} places inside text it is already reading, which is slow on long text; start it with \\b or a lookbehind such as (?<![A-Za-z0-9_-]), or with a character that the rest cannot match`,
  );
}

function tooManyWays(ways: number): PatternProblem {
  return new PatternProblem(
    `the pattern can read the same text in ${ways} ways, which is slow on long text; make each repeated or optional part unable to match the character that follows it`,
  );
}

/** One more than the number of "|" in the pattern. */
function countAlternatives(alternatives: readonly Sequence[]): number {
  let count = alternatives.length;
  for (const item of alternatives.flat()) {
    if (item.kind === "group") {
      count += countAlternatives(item.alternatives) - 1;
    }
  }
  return count;
}

function minLength(sequence: Sequence): number {
  let length = 0;
  for (const item of sequence) {
    if (item.kind === "chars") {
      length += item.min;
    }
    if (item.kind === "group") {
      const shortest = Math.min(...item.alternatives.map(minLength));
      length += item.min * shortest;
    }
  }
  return length;
}

/** A match can start at a character in `first` that follows a character in `before`. */
interface StartWindow {
  before: CharSet;
  first: CharSet;
}

function startWindows(alternative: Sequence): StartWindow[] {
  const found: StartWindow[] = [];
  collectStartWindows(alternative, [{ before: ALL_CHARS, first: ALL_CHARS }], found);
  return found;
}

/** Returns the windows still open after `sequence`, for when it matches without consuming. */
function collectStartWindows(
  sequence: Sequence,
  entering: readonly StartWindow[],
  found: StartWindow[],
): StartWindow[] {
  let open = [...entering];
  for (const item of sequence) {
    if (item.kind === "word-boundary") {
      open = open.flatMap((window) => splitAtWordBoundary(window, item.negated));
    }
    if (item.kind === "look") {
      const keep = (set: CharSet) =>
        item.negated ? without(set, item.set) : intersection(set, item.set);
      open = open.map((window) =>
        item.behind
          ? { before: keep(window.before), first: window.first }
          : { before: window.before, first: keep(window.first) },
      );
    }
    if (item.kind === "chars") {
      found.push(
        ...open
          .map((window) => ({ before: window.before, first: intersection(window.first, item.set) }))
          .filter(isPossible),
      );
      if (item.min > 0) {
        return [];
      }
    }
    if (item.kind === "group") {
      const through = item.alternatives.flatMap((inner) => collectStartWindows(inner, open, found));
      open = item.min === 0 ? [...open, ...through] : through;
    }
    open = open.filter(isPossible);
  }
  return open;
}

function splitAtWordBoundary(window: StartWindow, negated: boolean): StartWindow[] {
  const wordBefore = intersection(window.before, WORD_CHARS);
  const otherBefore = without(window.before, WORD_CHARS);
  const wordFirst = intersection(window.first, WORD_CHARS);
  const otherFirst = without(window.first, WORD_CHARS);
  if (negated) {
    return [
      { before: wordBefore, first: wordFirst },
      { before: otherBefore, first: otherFirst },
    ];
  }
  return [
    { before: otherBefore, first: wordFirst },
    { before: wordBefore, first: otherFirst },
  ];
}

function isPossible(window: StartWindow): boolean {
  return window.before.length > 0 && window.first.length > 0;
}

interface RestartContext {
  windows: readonly StartWindow[];
  /** Items every attempt has matched before reaching this point. */
  passed: readonly Item[];
}

interface Reach {
  /** Characters that can sit just before this point, inside the match. */
  previous: CharSet;
  restarts: number;
}

function restartsInSequence(sequence: Sequence, entering: CharSet, context: RestartContext): Reach {
  let previous = entering;
  let restarts = 0;
  const passed = [...context.passed];
  for (const item of sequence) {
    if (item.kind === "chars") {
      restarts += restartsInChars(item, previous, { windows: context.windows, passed });
      previous = item.min === 0 ? union(previous, item.set) : item.set;
    }
    if (item.kind === "group") {
      const reach = restartsInGroup(item, previous, { windows: context.windows, passed });
      restarts += reach.restarts;
      previous = reach.previous;
    }
    passed.push(item);
  }
  return { previous, restarts };
}

function restartsInGroup(group: Group, entering: CharSet, context: RestartContext): Reach {
  let previous = entering;
  let restarts = 0;
  for (let round = 0; round < group.max; round += 1) {
    const passed = round === 0 ? context.passed : [...context.passed, group];
    const reaches = group.alternatives.map((alternative) =>
      restartsInSequence(alternative, previous, { windows: context.windows, passed }),
    );
    const mostRestarts = Math.max(...reaches.map((reach) => reach.restarts));
    const after = reaches.map((reach) => reach.previous).reduce(union);
    restarts += mostRestarts;
    previous = round >= group.min ? union(previous, after) : after;
  }
  return { previous, restarts };
}

function restartsInChars(item: Chars, previous: CharSet, context: RestartContext): number {
  const canStartAfter = (before: CharSet) =>
    context.windows.some(
      (window) => overlaps(before, window.before) && overlaps(item.set, window.first),
    );
  const atEntry = canStartAfter(previous) ? 1 : 0;
  if (item.max === 1 || !canStartAfter(item.set)) {
    return atEntry;
  }
  if (item.max !== Infinity) {
    return atEntry + item.max - 1;
  }
  // An attempt that begins inside this run must first match everything before the repeat. It
  // cannot when a required earlier item matches no character of the run, so it stops early.
  const isShielded = context.passed.some((earlier) => cannotMatchInside(earlier, item.set));
  if (!isShielded) {
    const guard = isWithin(item.set, WORD_CHARS) ? `\\b or (?<!${item.atom})` : `(?<!${item.atom})`;
    throw new PatternProblem(
      `"${item.text}" can repeat across text where the pattern could start again, which is slow on long text; start the pattern with ${guard}, or with a character that "${item.text}" cannot match`,
    );
  }
  return atEntry + 1;
}

function cannotMatchInside(item: Item, run: CharSet): boolean {
  if (item.kind === "chars") {
    return item.min > 0 && !overlaps(item.set, run);
  }
  if (item.kind === "group") {
    return (
      item.min > 0 &&
      item.alternatives.every((alternative) =>
        alternative.some((inner) => cannotMatchInside(inner, run)),
      )
    );
  }
  return false;
}

/** What follows a point in the pattern. */
interface Rest {
  /** Characters the rest can consume next. */
  first: CharSet;
  /** How many times one attempt can run the rest over the same text. */
  ways: number;
  /** The most characters the rest can consume. */
  maxLength: number;
  /** True when the rest can succeed without consuming a character. */
  canBeEmpty: boolean;
  /** A repeat without a limit whose text the unlimited rest can also take. */
  endless?: Chars;
}

const END_OF_PATTERN: Rest = { first: NO_CHARS, ways: 1, maxLength: 0, canBeEmpty: true };

function restOfPattern(sequence: Sequence, after: Rest): Rest {
  let rest = after;
  for (let index = sequence.length - 1; index >= 0; index -= 1) {
    const item = sequence[index];
    if (item.kind === "chars") {
      rest = charsThenRest(item, rest);
    }
    if (item.kind === "group") {
      rest = groupThenRest(item, rest);
    }
  }
  return rest;
}

function charsThenRest(item: Chars, rest: Rest): Rest {
  const first = item.min === 0 ? union(item.set, rest.first) : item.set;
  const maxLength = item.max + rest.maxLength;
  const canBeEmpty = item.min === 0 && rest.canBeEmpty;
  const after = { first, maxLength, canBeEmpty, endless: rest.endless };
  // The engine tries every count the repeat allows. When the rest cannot begin with a character
  // the repeat matches, all but one of those tries fail at once.
  const hasOneWay = item.min === item.max || !overlaps(item.set, rest.first);
  if (hasOneWay) {
    return { ...after, ways: rest.ways };
  }
  if (item.max !== Infinity) {
    return { ...after, ways: (item.max - item.min + 1) * rest.ways };
  }
  if (rest.maxLength === Infinity) {
    return { ...after, ways: rest.ways, endless: rest.endless ?? item };
  }
  return { ...after, ways: (1 + rest.maxLength) * rest.ways };
}

function groupThenRest(group: Group, after: Rest): Rest {
  let rest = after;
  for (let round = group.max - 1; round >= 0; round -= 1) {
    const branches = group.alternatives.map((alternative) => ({
      rest: restOfPattern(alternative, rest),
      opening: fixedOpening(alternative),
    }));
    // Past the required count the group may stop, which skips every later round too.
    if (round >= group.min) {
      branches.push({ rest: after, opening: [] });
    }
    rest = {
      first: branches.map((branch) => branch.rest.first).reduce(union),
      ways: mostWaysOverSameText(branches, 0),
      maxLength: Math.max(...branches.map((branch) => branch.rest.maxLength)),
      canBeEmpty: branches.some((branch) => branch.rest.canBeEmpty),
      endless: branches.find((branch) => branch.rest.endless)?.rest.endless,
    };
  }
  return rest;
}

interface Branch {
  rest: Rest;
  /** The characters the branch must begin with, one set per position. */
  opening: readonly CharSet[];
}

/**
 * Branches that can all match the same text all run on it; any other branch fails on its first
 * difference. Returns the most ways any such set of branches adds up to, on top of `chosen`.
 */
function mostWaysOverSameText(candidates: readonly Branch[], chosen: number): number {
  let most = chosen;
  for (let index = 0; index < candidates.length && most <= MAX_WORK; index += 1) {
    const branch = candidates[index];
    const compatible = candidates
      .slice(index + 1)
      .filter((other) => canMatchSameText(branch, other));
    most = Math.max(most, mostWaysOverSameText(compatible, chosen + branch.rest.ways));
  }
  return most;
}

function canMatchSameText(a: Branch, b: Branch): boolean {
  // Both succeed on no text at all, so whatever fails afterwards runs once for each.
  if (a.rest.canBeEmpty && b.rest.canBeEmpty) {
    return true;
  }
  if (!overlaps(a.rest.first, b.rest.first)) {
    return false;
  }
  const comparable = Math.min(a.opening.length, b.opening.length);
  for (let position = 0; position < comparable; position += 1) {
    if (!overlaps(a.opening[position], b.opening[position])) {
      return false;
    }
  }
  return true;
}

function fixedOpening(sequence: Sequence): CharSet[] {
  const opening: CharSet[] = [];
  for (const item of sequence) {
    if (item.kind === "group" || (item.kind === "chars" && item.min !== item.max)) {
      break;
    }
    if (item.kind === "chars") {
      for (let count = 0; count < item.min; count += 1) {
        opening.push(item.set);
      }
    }
  }
  return opening;
}
