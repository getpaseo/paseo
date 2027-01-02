/**
 * Ranked text matching shared by the app's pickers and the daemon's history
 * search. A match is a tier plus the offset it was found at; lower is better on
 * both, so callers sort ascending and never have to invent a scale.
 *
 * Typo tolerance is opt-in via `fuzzy`. The pickers leave it off — a combobox
 * over a known list wants exact narrowing — while history search turns it on
 * because the user is recalling a title from memory.
 */

export interface MatchScore {
  tier: number;
  offset: number;
  spread?: number;
}

export interface MatchOptions {
  /** Omit or pass null to match exactly. `fuzzyPolicyForToken` picks a policy. */
  fuzzy?: FuzzyPolicy | null;
  /**
   * Match characters in order within one whitespace-delimited word, so `pasbab`
   * finds `paseo-babysit`, but `labdes` cannot join "Label as Design". Defaults to on.
   */
  subsequence?: boolean;
}

/** Exact tiers, best to worst. The fuzzy tier always sorts after all of them. */
const TIER_EXACT = 0;
const TIER_WHOLE_WORD = 1;
const TIER_PREFIX = 2;
const TIER_WORD_START = 3;
const TIER_SUBSTRING = 4;
const TIER_SUBSEQUENCE = 5;
const TIER_FUZZY = 6;

const WHITESPACE_RE = /\s/u;

function isWordCharCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function isWhitespaceCharCode(code: number, text: string, index: number): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return WHITESPACE_RE.test(text[index]);
}

let matchedTier = 0;
let matchedOffset = 0;
let matchedSpread = -1;

function matchSubstring(query: string, text: string): boolean {
  let bestTier = TIER_SUBSEQUENCE;
  let bestOffset = -1;
  let pos = 0;
  const queryLen = query.length;
  const textLen = text.length;
  const maxPos = textLen - queryLen;
  while (pos <= maxPos) {
    const found = text.indexOf(query, pos);
    if (found === -1) break;
    const startsAtBoundary = found === 0 || !isWordCharCode(text.charCodeAt(found - 1));
    const endPos = found + queryLen;
    if (startsAtBoundary && (endPos === textLen || !isWordCharCode(text.charCodeAt(endPos)))) {
      // Later occurrences cannot beat the first whole-word match.
      matchedTier = TIER_WHOLE_WORD;
      matchedOffset = found;
      matchedSpread = -1;
      return true;
    }
    let tier = TIER_SUBSTRING;
    if (found === 0) tier = TIER_PREFIX;
    else if (startsAtBoundary) tier = TIER_WORD_START;
    if (tier < bestTier) {
      bestTier = tier;
      bestOffset = found;
    }
    pos = found + 1;
  }
  if (bestOffset === -1) return false;
  matchedTier = bestTier;
  matchedOffset = bestOffset;
  matchedSpread = -1;
  return true;
}

/** 0 = word-boundary substring, 1 = inside-word substring, 3 = no substring match. */
function substringMatchRank(query: string, text: string): number {
  let found = text.indexOf(query);
  if (found === -1) return 3;
  if (found === 0 || !isWordCharCode(text.charCodeAt(found - 1))) return 0;
  const maxPos = text.length - query.length;
  let pos = found + 1;
  while (pos <= maxPos) {
    found = text.indexOf(query, pos);
    if (found === -1) return 1;
    if (!isWordCharCode(text.charCodeAt(found - 1))) return 0;
    pos = found + 1;
  }
  return 1;
}

function matchSubsequence(query: string, text: string): boolean {
  const queryLen = query.length;
  const first = query[0];
  let start = text.indexOf(first);
  if (start === -1) return false;
  const end = text.lastIndexOf(query[queryLen - 1]);
  // Even a contiguous match needs this many characters before the last possible end.
  const latestStart = end - queryLen + 1;
  if (start > latestStart || isWhitespaceCharCode(query.charCodeAt(0), query, 0)) return false;
  while (start !== -1 && start <= latestStart) {
    let queryIndex = 1;
    let index = start + 1;
    let expectedCode = query.charCodeAt(1);
    while (queryIndex < queryLen && index <= end) {
      const charCode = text.charCodeAt(index);
      index += 1;
      if (isWhitespaceCharCode(charCode, text, index - 1)) break;
      if (charCode === expectedCode) {
        queryIndex += 1;
        if (queryIndex < queryLen) expectedCode = query.charCodeAt(queryIndex);
      }
    }
    if (queryIndex === queryLen) {
      matchedTier = TIER_SUBSEQUENCE;
      matchedOffset = start;
      matchedSpread = index - start;
      return true;
    }
    start = text.indexOf(first, index);
  }
  return false;
}

function hasSubsequenceMatch(query: string, text: string): boolean {
  const queryLen = query.length;
  const first = query[0];
  let start = text.indexOf(first);
  if (start === -1) return false;
  const end = text.lastIndexOf(query[queryLen - 1]);
  const latestStart = end - queryLen + 1;
  if (start > latestStart || isWhitespaceCharCode(query.charCodeAt(0), query, 0)) return false;
  while (start !== -1 && start <= latestStart) {
    let queryIndex = 1;
    let index = start + 1;
    let expectedCode = query.charCodeAt(1);
    while (queryIndex < queryLen && index <= end) {
      const charCode = text.charCodeAt(index);
      index += 1;
      if (isWhitespaceCharCode(charCode, text, index - 1)) break;
      if (charCode === expectedCode) {
        queryIndex += 1;
        if (queryIndex < queryLen) expectedCode = query.charCodeAt(queryIndex);
      }
    }
    if (queryIndex === queryLen) return true;
    start = text.indexOf(first, index);
  }
  return false;
}

let editRowA = new Int32Array(64);
let editRowB = new Int32Array(64);
let editRowC = new Int32Array(64);

function ensureEditRowCapacity(needed: number): void {
  if (needed <= editRowA.length) return;
  let nextSize = editRowA.length;
  while (nextSize < needed) nextSize <<= 1;
  editRowA = new Int32Array(nextSize);
  editRowB = new Int32Array(nextSize);
  editRowC = new Int32Array(nextSize);
}

/**
 * Damerau-Levenshtein distance, abandoned as soon as every cell in a row is
 * over budget. Bounding it is what keeps the fuzzy tier affordable to run
 * against every word of every candidate.
 *
 * When `prefixLen < wordLen`, returns the minimum distance at `wordLen` and
 * `prefixLen` in a single DP pass (columns > `prefixLen` cannot affect
 * `previousRow[prefixLen]`).
 */
function boundedEditDistance(
  query: string,
  haystack: string,
  wordStart: number,
  wordLen: number,
  prefixLen: number,
  budget: number,
): number | null {
  const band = Math.floor(budget);
  const queryLen = query.length;
  if (!(Math.abs(queryLen - wordLen) <= band)) return null;

  ensureEditRowCapacity(wordLen + 2);
  const outside = band + 1;
  let twoRowsBack = editRowA;
  let previousRow = editRowB;
  let currentRow = editRowC;
  const initialEnd = Math.min(band, wordLen);
  for (let index = 0; index <= initialEnd; index += 1) previousRow[index] = index;
  previousRow[initialEnd + 1] = outside;

  const wordBase = wordStart - 1;
  let prevQueryCode = -1;
  for (let queryIndex = 1; queryIndex <= queryLen; queryIndex += 1) {
    const start = Math.max(1, queryIndex - band);
    const end = Math.min(wordLen, queryIndex + band);
    // Cells outside the band already need more insertions or deletions than allowed.
    currentRow[start - 1] = start === 1 ? queryIndex : outside;
    currentRow[end + 1] = outside;
    let rowBest = queryIndex;
    const queryCode = query.charCodeAt(queryIndex - 1);
    let prevWordCode = start > 1 ? haystack.charCodeAt(wordBase + start - 1) : -1;
    for (let wordIndex = start; wordIndex <= end; wordIndex += 1) {
      const wordCode = haystack.charCodeAt(wordBase + wordIndex);
      let cost = currentRow[wordIndex - 1] + 1;
      const delCost = previousRow[wordIndex] + 1;
      if (delCost < cost) cost = delCost;
      const subCost = previousRow[wordIndex - 1] + (queryCode === wordCode ? 0 : 1);
      if (subCost < cost) cost = subCost;
      if (queryCode === prevWordCode && prevQueryCode === wordCode) {
        const transCost = twoRowsBack[wordIndex - 2] + 1;
        if (transCost < cost) cost = transCost;
      }
      currentRow[wordIndex] = cost;
      if (cost < rowBest) rowBest = cost;
      prevWordCode = wordCode;
    }
    if (rowBest > band) return null;
    prevQueryCode = queryCode;
    const reusable = twoRowsBack;
    twoRowsBack = previousRow;
    previousRow = currentRow;
    currentRow = reusable;
  }

  const distance = Math.min(previousRow[wordLen], previousRow[prefixLen]);
  return distance <= band ? distance : null;
}

/** True when the two differ only by one swap of neighbouring characters. */
function isAdjacentTransposition(
  query: string,
  haystack: string,
  wordStart: number,
  wordLen: number,
): boolean {
  const queryLen = query.length;
  if (queryLen !== wordLen) return false;
  let index = 0;
  while (index < queryLen && query.charCodeAt(index) === haystack.charCodeAt(wordStart + index)) {
    index += 1;
  }
  if (index >= queryLen - 1) return false;
  if (
    query.charCodeAt(index) !== haystack.charCodeAt(wordStart + index + 1) ||
    query.charCodeAt(index + 1) !== haystack.charCodeAt(wordStart + index)
  ) {
    return false;
  }
  for (let rest = index + 2; rest < queryLen; rest += 1) {
    if (query.charCodeAt(rest) !== haystack.charCodeAt(wordStart + rest)) return false;
  }
  return true;
}

/**
 * How much a typo in one query token is forgiven. Short tokens get
 * transpositions and nothing else: at four characters a free substitution turns
 * "main" into "mail", "maid", and "rain", while a swap can only ever reach the
 * word the user meant. Null means the token is matched exactly.
 */
export interface FuzzyPolicy {
  maxEdits: number;
  transpositionsOnly: boolean;
}

const FUZZY_TRANSPOSITION_ONLY: FuzzyPolicy = { maxEdits: 1, transpositionsOnly: true };
const FUZZY_ONE_EDIT: FuzzyPolicy = { maxEdits: 1, transpositionsOnly: false };
const FUZZY_TWO_EDITS: FuzzyPolicy = { maxEdits: 2, transpositionsOnly: false };

export function fuzzyPolicyForToken(token: string): FuzzyPolicy | null {
  if (token.length <= 3) return null;
  if (token.length === 4) return FUZZY_TRANSPOSITION_ONLY;
  if (token.length <= 7) return FUZZY_ONE_EDIT;
  return FUZZY_TWO_EDITS;
}

/**
 * Words are what people mistype, so the fuzzy tier compares the query against
 * each word rather than against the whole string — otherwise a long title's
 * length difference alone would blow the budget.
 */
function matchFuzzy(query: string, text: string, policy: FuzzyPolicy): boolean {
  const maxEdits = policy.maxEdits;
  const queryLen = query.length;
  if (maxEdits <= 0 || queryLen <= maxEdits) return false;

  const textLen = text.length;
  const transpositionsOnly = policy.transpositionsOnly;
  const band = Math.floor(maxEdits);
  const minWordLen = transpositionsOnly ? queryLen : queryLen - band;
  const maxPrefixLen = queryLen + band;
  let pos = 0;

  while (pos < textLen) {
    while (pos < textLen && !isWordCharCode(text.charCodeAt(pos))) pos += 1;
    if (pos >= textLen) break;
    const wordStart = pos;
    pos += 1;
    while (pos < textLen && isWordCharCode(text.charCodeAt(pos))) pos += 1;
    const wordLen = pos - wordStart;
    if (wordLen < minWordLen) continue;

    const prefixLen = wordLen < queryLen ? wordLen : queryLen;
    if (transpositionsOnly) {
      if (isAdjacentTransposition(query, text, wordStart, prefixLen)) {
        matchedTier = TIER_FUZZY;
        matchedOffset = wordStart;
        matchedSpread = 1;
        return true;
      }
      continue;
    }

    // A longer word can only match through one of these prefixes.
    const longestLen = wordLen < maxPrefixLen ? wordLen : maxPrefixLen;
    const distance = boundedEditDistance(query, text, wordStart, longestLen, prefixLen, band);
    // Offset outranks edit distance, so later words cannot improve this score.
    if (distance !== null) {
      matchedTier = TIER_FUZZY;
      matchedOffset = wordStart;
      matchedSpread = distance;
      return true;
    }
  }
  return false;
}

function hasFuzzyMatch(query: string, text: string, policy: FuzzyPolicy): boolean {
  const maxEdits = policy.maxEdits;
  const queryLen = query.length;
  if (maxEdits <= 0 || queryLen <= maxEdits) return false;

  const textLen = text.length;
  const transpositionsOnly = policy.transpositionsOnly;
  const band = Math.floor(maxEdits);
  const minWordLen = transpositionsOnly ? queryLen : queryLen - band;
  const maxPrefixLen = queryLen + band;
  let pos = 0;

  while (pos < textLen) {
    while (pos < textLen && !isWordCharCode(text.charCodeAt(pos))) pos += 1;
    if (pos >= textLen) break;
    const wordStart = pos;
    pos += 1;
    while (pos < textLen && isWordCharCode(text.charCodeAt(pos))) pos += 1;
    const wordLen = pos - wordStart;
    if (wordLen < minWordLen) continue;

    const prefixLen = wordLen < queryLen ? wordLen : queryLen;
    if (transpositionsOnly) {
      if (isAdjacentTransposition(query, text, wordStart, prefixLen)) return true;
      continue;
    }

    const longestLen = wordLen < maxPrefixLen ? wordLen : maxPrefixLen;
    if (boundedEditDistance(query, text, wordStart, longestLen, prefixLen, band) !== null) {
      return true;
    }
  }
  return false;
}

function matchLower(
  q: string,
  t: string,
  fuzzy: FuzzyPolicy | null,
  allowSubsequence: boolean,
  maxTier: number = TIER_FUZZY,
): boolean {
  if (t === q) {
    matchedTier = TIER_EXACT;
    matchedOffset = 0;
    matchedSpread = -1;
    return true;
  }

  if (matchSubstring(q, t)) return true;

  if (maxTier >= TIER_SUBSEQUENCE && allowSubsequence) {
    if (matchSubsequence(q, t)) return true;
  }

  if (maxTier >= TIER_FUZZY && fuzzy) {
    return matchFuzzy(q, t, fuzzy);
  }
  return false;
}

export function scoreMatch(
  query: string,
  text: string,
  options: MatchOptions = {},
): MatchScore | null {
  if (!query) return { tier: TIER_EXACT, offset: 0 };
  if (
    !matchLower(
      query.toLowerCase(),
      text.toLowerCase(),
      options.fuzzy ?? null,
      options.subsequence !== false,
    )
  ) {
    return null;
  }
  return matchedSpread === -1
    ? { tier: matchedTier, offset: matchedOffset }
    : { tier: matchedTier, offset: matchedOffset, spread: matchedSpread };
}

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 65 && code <= 90);
}

function compactString(value: string): string {
  const len = value.length;
  let compact = "";
  let segmentStart = -1;
  for (let index = 0; index < len; index += 1) {
    const code = value.charCodeAt(index);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (segmentStart === -1) segmentStart = index;
      continue;
    }
    if (segmentStart !== -1) {
      compact += value.slice(segmentStart, index);
      segmentStart = -1;
    }
    if (code >= 65 && code <= 90) {
      compact += String.fromCharCode(code + 32);
    }
  }
  if (segmentStart !== -1) {
    return compact === "" && segmentStart === 0 ? value : compact + value.slice(segmentStart);
  }
  return compact;
}

function compactOffsetToOriginal(value: string, targetCompactIndex: number): number {
  let compactIndex = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (!isAsciiAlphaNum(value.charCodeAt(index))) continue;
    if (compactIndex === targetCompactIndex) return index;
    compactIndex += 1;
  }
  return targetCompactIndex;
}

function matchCompactPath(
  compactQuery: string,
  compactFirst: string,
  compactLast: string,
  lowerPath: string,
  path: string,
): boolean {
  const compactLen = compactQuery.length;
  if (compactLen === 0 || path.length < compactLen) return false;
  if (lowerPath.indexOf(compactFirst) === -1) return false;
  if (compactLen > 1 && lowerPath.lastIndexOf(compactLast) === -1) return false;
  const compactPath = compactString(path);
  return compactPath.length >= compactLen && matchLower(compactQuery, compactPath, null, true);
}

function currentMatchScore(): MatchScore {
  return matchedSpread === -1
    ? { tier: matchedTier, offset: matchedOffset }
    : { tier: matchedTier, offset: matchedOffset, spread: matchedSpread };
}

/** Match a query against a complete displayed path, including its separators. */
export function scorePathMatch(query: string, path: string): MatchScore | null {
  if (!query) return { tier: TIER_EXACT, offset: 0 };
  const lowerPath = path.toLowerCase();
  if (matchLower(query.toLowerCase(), lowerPath, null, true)) {
    return currentMatchScore();
  }

  const compactQuery = compactString(query);
  if (!compactQuery) return null;
  const compactFirst = compactQuery[0];
  const compactLast = compactQuery[compactQuery.length - 1];
  if (!matchCompactPath(compactQuery, compactFirst, compactLast, lowerPath, path)) return null;

  const offset = compactOffsetToOriginal(path, matchedOffset);
  return matchedSpread === -1
    ? { tier: matchedTier, offset }
    : { tier: matchedTier, offset, spread: matchedSpread };
}

/** Prepare the query once when scoring many paths against a single query. */
export function preparePathScorer(query: string): (path: string) => MatchScore | null {
  if (!query) return () => ({ tier: TIER_EXACT, offset: 0 });
  const lowerQuery = query.toLowerCase();
  const compactQuery = compactString(query);
  if (!compactQuery) {
    return (path) => {
      if (!matchLower(lowerQuery, path.toLowerCase(), null, true)) return null;
      return currentMatchScore();
    };
  }
  const compactFirst = compactQuery[0];
  const compactLast = compactQuery[compactQuery.length - 1];
  return (path) => {
    const lowerPath = path.toLowerCase();
    if (matchLower(lowerQuery, lowerPath, null, true)) {
      return currentMatchScore();
    }
    if (!matchCompactPath(compactQuery, compactFirst, compactLast, lowerPath, path)) return null;
    const offset = compactOffsetToOriginal(path, matchedOffset);
    return matchedSpread === -1
      ? { tier: matchedTier, offset }
      : { tier: matchedTier, offset, spread: matchedSpread };
  };
}

/** Prepare the query once when filtering many paths without ranking them. */
export function preparePathMatcher(query: string): (path: string) => boolean {
  if (!query) return () => true;
  const lowerQuery = query.toLowerCase();
  const compactQuery = compactString(query);
  if (!compactQuery) {
    return (path) => matchLower(lowerQuery, path.toLowerCase(), null, true);
  }
  const compactFirst = compactQuery[0];
  const compactLast = compactQuery[compactQuery.length - 1];
  return (path) => {
    const lowerPath = path.toLowerCase();
    if (matchLower(lowerQuery, lowerPath, null, true)) return true;
    return matchCompactPath(compactQuery, compactFirst, compactLast, lowerPath, path);
  };
}

export interface MatchRange {
  start: number;
  length: number;
}

function wordRangeAt(text: string, offset: number): MatchRange {
  let end = offset;
  while (end < text.length && isWordCharCode(text.charCodeAt(end))) end += 1;
  return { start: offset, length: Math.max(end - offset, 1) };
}

/**
 * Where a score's match actually landed, so a caller can mark it. Derived from
 * a score rather than produced alongside one: ranking touches every candidate
 * and needs no ranges, while only the handful of rows that get rendered do.
 *
 * The tier decides the shape. A substring hit is one span; a subsequence hit is
 * the scattered characters it walked; a typo hit marks the whole word, because
 * the characters the user got wrong are not in the text to point at.
 */
export function matchRanges(query: string, text: string, score: MatchScore): MatchRange[] {
  if (!query) return [];
  if (score.tier === TIER_EXACT) return [{ start: 0, length: text.length }];
  if (score.tier === TIER_FUZZY) return [wordRangeAt(text.toLowerCase(), score.offset)];
  const q = query.toLowerCase();
  if (score.tier === TIER_SUBSEQUENCE) {
    const t = text.toLowerCase();
    const ranges: MatchRange[] = [];
    let last: MatchRange | null = null;
    let queryIndex = 0;
    const tLen = t.length;
    const qLen = q.length;
    for (let textIndex = score.offset; textIndex < tLen && queryIndex < qLen; textIndex += 1) {
      if (t.charCodeAt(textIndex) !== q.charCodeAt(queryIndex)) continue;
      if (last !== null && last.start + last.length === textIndex) {
        last.length += 1;
      } else {
        last = { start: textIndex, length: 1 };
        ranges.push(last);
      }
      queryIndex += 1;
    }
    return ranges;
  }
  return [{ start: score.offset, length: q.length }];
}

export function compareMatchScores(a: MatchScore, b: MatchScore): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  return (a.spread ?? 0) - (b.spread ?? 0);
}

export function tokenizeQuery(query: string): string[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  const lower = trimmed.toLowerCase();
  const len = lower.length;
  let tokens: string[] | null = null;
  let start = 0;
  for (let i = 0; i < len; i += 1) {
    if (isWhitespaceCharCode(lower.charCodeAt(i), lower, i)) {
      if (i > start) {
        if (tokens === null) tokens = [lower.slice(start, i)];
        else tokens.push(lower.slice(start, i));
      }
      start = i + 1;
    }
  }
  if (tokens === null) return [lower];
  if (start < len) tokens.push(lower.slice(start));
  return tokens;
}

export interface TextFieldsOptions {
  /**
   * Forgive typos. The budget is per token rather than per query, because a
   * query mixes long words that can absorb an edit with short ones that cannot.
   */
  typoTolerant?: boolean;
  /**
   * See `MatchOptions.subsequence`. Applied per token, so turning it off means
   * every token has to appear as a run of adjacent characters in some field —
   * `lab des` still matches "Label as Design", `labdes` no longer does.
   */
  subsequence?: boolean;
}

function tokenMatchOptions(token: string, options: TextFieldsOptions): MatchOptions {
  return {
    fuzzy: options.typoTolerant ? fuzzyPolicyForToken(token) : null,
    subsequence: options.subsequence,
  };
}

/** Prepare once when filtering many rows without ranking them. */
export function prepareTextFieldsMatcher(query: string, options: TextFieldsOptions = {}) {
  const tokens = tokenizeQuery(query).map((token) => ({
    token,
    matchOptions: tokenMatchOptions(token, options),
  }));
  return (fields: string[]): boolean =>
    tokens.every(({ token, matchOptions }) =>
      fields.some((field) => scoreMatch(token, field, matchOptions) !== null),
    );
}

const lowerFieldsScratch: string[] = [];

function isBetterMatchedScore(bestTier: number, bestOffset: number, bestSpread: number): boolean {
  if (bestTier === 7 || matchedTier < bestTier) return true;
  if (matchedTier !== bestTier) return false;
  if (matchedOffset !== bestOffset) return matchedOffset < bestOffset;
  return (matchedSpread === -1 ? 0 : matchedSpread) < (bestSpread === -1 ? 0 : bestSpread);
}

function scoreSingleTokenFields(
  token: string,
  fuzzy: FuzzyPolicy | null,
  allowSubsequence: boolean,
  fields: string[],
): MatchScore | null {
  let bestTier = 7;
  let bestOffset = 0;
  let bestSpread = -1;
  let maxTier = TIER_FUZZY;
  for (let j = 0; j < fields.length; j += 1) {
    if (!matchLower(token, fields[j].toLowerCase(), fuzzy, allowSubsequence, maxTier)) continue;
    if (matchedTier === TIER_EXACT) {
      return {
        tier: TIER_EXACT,
        offset: matchedOffset,
        spread: matchedSpread === -1 ? token.length : matchedSpread,
      };
    }
    if (isBetterMatchedScore(bestTier, bestOffset, bestSpread)) {
      bestTier = matchedTier;
      bestOffset = matchedOffset;
      bestSpread = matchedSpread;
      maxTier = matchedTier;
    }
  }
  if (bestTier === 7) return null;
  return {
    tier: bestTier,
    offset: bestOffset,
    spread: bestSpread === -1 ? token.length : bestSpread,
  };
}

function scoreTextFieldsForTokens(
  tokens: readonly string[],
  typoTolerant: boolean,
  allowSubsequence: boolean,
  fields: string[],
): MatchScore | null {
  const tokenCount = tokens.length;
  if (tokenCount === 0) return { tier: TIER_EXACT, offset: 0, spread: 0 };
  const fieldCount = fields.length;
  if (fieldCount === 0) return null;

  if (tokenCount === 1) {
    const token = tokens[0];
    return scoreSingleTokenFields(
      token,
      typoTolerant ? fuzzyPolicyForToken(token) : null,
      allowSubsequence,
      fields,
    );
  }

  let loweredCount = 0;
  let tier = TIER_EXACT;
  let offset = 0;
  let spread = 0;
  for (let i = 0; i < tokenCount; i += 1) {
    const token = tokens[i];
    const fuzzy = typoTolerant ? fuzzyPolicyForToken(token) : null;
    let bestTier = 7;
    let bestOffset = 0;
    let bestSpread = -1;
    let maxTier = TIER_FUZZY;
    for (let j = 0; j < fieldCount; j += 1) {
      let lowerField: string;
      if (j < loweredCount) {
        lowerField = lowerFieldsScratch[j];
      } else {
        lowerField = fields[j].toLowerCase();
        lowerFieldsScratch[j] = lowerField;
        loweredCount = j + 1;
      }
      if (!matchLower(token, lowerField, fuzzy, allowSubsequence, maxTier)) continue;
      if (matchedTier === TIER_EXACT) {
        bestTier = TIER_EXACT;
        bestOffset = matchedOffset;
        bestSpread = matchedSpread;
        break;
      }
      if (isBetterMatchedScore(bestTier, bestOffset, bestSpread)) {
        bestTier = matchedTier;
        bestOffset = matchedOffset;
        bestSpread = matchedSpread;
        maxTier = matchedTier;
      }
    }
    if (bestTier === 7) return null;
    tier += bestTier;
    offset += bestOffset;
    spread += bestSpread === -1 ? token.length : bestSpread;
  }
  return { tier, offset, spread };
}

export function scoreTextFields(
  query: string,
  fields: string[],
  options: TextFieldsOptions = {},
): MatchScore | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return { tier: TIER_EXACT, offset: 0, spread: 0 };
  const allowSubsequence = options.subsequence !== false;
  const typoTolerant = options.typoTolerant === true;
  return scoreTextFieldsForTokens(tokens, typoTolerant, allowSubsequence, fields);
}

/** Prepare the tokens once when scoring many rows against a single query. */
export function prepareTextFieldsScorer(
  query: string,
  options: TextFieldsOptions = {},
): (fields: string[]) => MatchScore | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return () => ({ tier: TIER_EXACT, offset: 0, spread: 0 });
  const allowSubsequence = options.subsequence !== false;
  const typoTolerant = options.typoTolerant === true;
  return (fields) => scoreTextFieldsForTokens(tokens, typoTolerant, allowSubsequence, fields);
}

/**
 * How closely a query matched, coarser than a tier: every token at a word boundary, some token
 * inside a word, or some token only scattered across a word or misspelled. Positional tier
 * differences ("lo" at a title's start versus a branch's middle word) stay within one class.
 */
export type MatchClass = "word" | "inside-word" | "scattered";

const MATCH_CLASS_ORDER: readonly MatchClass[] = ["word", "inside-word", "scattered"];

const MATCH_CLASS_RANK: Record<MatchClass, number> = {
  word: 0,
  "inside-word": 1,
  scattered: 2,
};

/** Closer classes first. */
export function compareMatchClasses(a: MatchClass, b: MatchClass): number {
  return MATCH_CLASS_RANK[a] - MATCH_CLASS_RANK[b];
}

function matchFieldRank(
  lowerToken: string,
  lowerField: string,
  fuzzy: FuzzyPolicy | null,
  allowSubsequence: boolean,
  bestRank: number,
): number {
  if (lowerField === lowerToken) return 0;

  const subRank = substringMatchRank(lowerToken, lowerField);
  if (subRank !== 3) return subRank;

  if (bestRank > 2) {
    if (allowSubsequence && hasSubsequenceMatch(lowerToken, lowerField)) return 2;
    if (fuzzy && hasFuzzyMatch(lowerToken, lowerField, fuzzy)) return 2;
  }
  return 3;
}

function textFieldsMatchClassForTokens(
  tokens: readonly string[],
  typoTolerant: boolean,
  allowSubsequence: boolean,
  fields: string[],
): MatchClass | null {
  const tokenCount = tokens.length;
  if (tokenCount === 0) return "word";
  const fieldCount = fields.length;
  if (fieldCount === 0) return null;

  if (tokenCount === 1) {
    const token = tokens[0];
    const fuzzy = typoTolerant ? fuzzyPolicyForToken(token) : null;
    let bestRank = 3;
    for (let j = 0; j < fieldCount; j += 1) {
      const rank = matchFieldRank(
        token,
        fields[j].toLowerCase(),
        fuzzy,
        allowSubsequence,
        bestRank,
      );
      if (rank < bestRank) {
        bestRank = rank;
        if (bestRank === 0) return "word";
      }
    }
    return bestRank === 3 ? null : MATCH_CLASS_ORDER[bestRank];
  }

  let loweredCount = 0;
  let loosestRank = 0;
  for (let i = 0; i < tokenCount; i += 1) {
    const token = tokens[i];
    const fuzzy = typoTolerant ? fuzzyPolicyForToken(token) : null;
    let bestRank = 3;
    for (let j = 0; j < fieldCount; j += 1) {
      let lowerField: string;
      if (j < loweredCount) {
        lowerField = lowerFieldsScratch[j];
      } else {
        lowerField = fields[j].toLowerCase();
        lowerFieldsScratch[j] = lowerField;
        loweredCount = j + 1;
      }
      const rank = matchFieldRank(token, lowerField, fuzzy, allowSubsequence, bestRank);
      if (rank < bestRank) {
        bestRank = rank;
        if (bestRank <= loosestRank) break;
      }
    }
    if (bestRank === 3) return null;
    if (bestRank > loosestRank) loosestRank = bestRank;
  }
  return MATCH_CLASS_ORDER[loosestRank];
}

/** Prepare the tokens once when classifying many rows against a single query. */
export function prepareTextFieldsMatchClass(
  query: string,
  options: TextFieldsOptions = {},
): (fields: string[]) => MatchClass | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return () => "word";
  const allowSubsequence = options.subsequence !== false;
  const typoTolerant = options.typoTolerant === true;
  return (fields) => textFieldsMatchClassForTokens(tokens, typoTolerant, allowSubsequence, fields);
}

/** The class of the query's loosest token, or null when some token matches no field. */
export function textFieldsMatchClass(
  query: string,
  fields: string[],
  options: TextFieldsOptions = {},
): MatchClass | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return "word";
  const allowSubsequence = options.subsequence !== false;
  const typoTolerant = options.typoTolerant === true;
  return textFieldsMatchClassForTokens(tokens, typoTolerant, allowSubsequence, fields);
}
