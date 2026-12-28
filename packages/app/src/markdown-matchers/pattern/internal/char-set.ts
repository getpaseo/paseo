export type CharRange = readonly [first: number, last: number];

/** A set of UTF-16 code units, held as sorted ranges that neither overlap nor touch. */
export type CharSet = readonly CharRange[];

const LAST_CODE_UNIT = 0xffff;

export const NO_CHARS: CharSet = [];
export const ALL_CHARS: CharSet = [[0, LAST_CODE_UNIT]];
export const DIGITS: CharSet = charSet([[0x30, 0x39]]);
export const UPPERCASE: CharSet = charSet([[0x41, 0x5a]]);
export const LOWERCASE: CharSet = charSet([[0x61, 0x7a]]);
/** JavaScript's `\w` without the `u` flag. */
export const WORD_CHARS: CharSet = charSet([...DIGITS, ...UPPERCASE, [0x5f, 0x5f], ...LOWERCASE]);
export const NON_ASCII: CharSet = [[0x80, LAST_CODE_UNIT]];
export const SURROGATES: CharSet = [[0xd800, 0xdfff]];
export const HIGH_SURROGATES: CharSet = [[0xd800, 0xdbff]];
export const LOW_SURROGATES: CharSet = [[0xdc00, 0xdfff]];

export function charSet(ranges: readonly CharRange[]): CharSet {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [first, last] of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && first <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], last);
    } else {
      merged.push([first, last]);
    }
  }
  return merged;
}

export function singleChar(codeUnit: number): CharSet {
  return [[codeUnit, codeUnit]];
}

/** The one code unit in `set`, or null when it holds none or several. */
export function onlyChar(set: CharSet): number | null {
  if (set.length !== 1 || set[0][0] !== set[0][1]) {
    return null;
  }
  return set[0][0];
}

export function union(a: CharSet, b: CharSet): CharSet {
  return charSet([...a, ...b]);
}

export function intersection(a: CharSet, b: CharSet): CharSet {
  const shared: CharRange[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const first = Math.max(a[i][0], b[j][0]);
    const last = Math.min(a[i][1], b[j][1]);
    if (first <= last) {
      shared.push([first, last]);
    }
    if (a[i][1] < b[j][1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return shared;
}

export function complement(set: CharSet): CharSet {
  const outside: CharRange[] = [];
  let next = 0;
  for (const [first, last] of set) {
    if (first > next) {
      outside.push([next, first - 1]);
    }
    next = last + 1;
  }
  if (next <= LAST_CODE_UNIT) {
    outside.push([next, LAST_CODE_UNIT]);
  }
  return outside;
}

export function without(set: CharSet, removed: CharSet): CharSet {
  return intersection(set, complement(removed));
}

export function overlaps(a: CharSet, b: CharSet): boolean {
  return intersection(a, b).length > 0;
}

export function isWithin(set: CharSet, container: CharSet): boolean {
  return without(set, container).length === 0;
}

export function shifted(set: CharSet, offset: number): CharSet {
  return set.map(([first, last]) => [first + offset, last + offset] as const);
}
