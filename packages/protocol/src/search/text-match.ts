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

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  return !/[a-z0-9]/.test(ch);
}

function scoreSubstringMatch(query: string, text: string): MatchScore | null {
  let best: MatchScore | null = null;
  let pos = 0;
  while (pos <= text.length - query.length) {
    const found = text.indexOf(query, pos);
    if (found === -1) break;
    const before = found > 0 ? text[found - 1] : undefined;
    const after = text[found + query.length];
    const startsAtBoundary = found === 0 || isWordBoundaryChar(before);
    const endsAtBoundary = after === undefined || isWordBoundaryChar(after);
    let tier: number;
    if (startsAtBoundary && endsAtBoundary) {
      tier = TIER_WHOLE_WORD;
    } else if (found === 0) {
      tier = TIER_PREFIX;
    } else if (startsAtBoundary) {
      tier = TIER_WORD_START;
    } else {
      tier = TIER_SUBSTRING;
    }
    if (!best || tier < best.tier || (tier === best.tier && found < best.offset)) {
      best = { tier, offset: found };
    }
    pos = found + 1;
  }
  return best;
}

function scoreSubsequenceMatch(query: string, text: string): MatchScore | null {
  let queryIndex = 0;
  let firstIndex = -1;
  let lastIndex = -1;
  for (let textIndex = 0; textIndex < text.length && queryIndex < query.length; textIndex += 1) {
    if (/\s/u.test(text[textIndex])) {
      queryIndex = 0;
      firstIndex = -1;
      lastIndex = -1;
      continue;
    }
    if (text[textIndex] !== query[queryIndex]) continue;
    if (firstIndex === -1) firstIndex = textIndex;
    lastIndex = textIndex;
    queryIndex += 1;
  }

  if (queryIndex !== query.length || firstIndex === -1) return null;
  return { tier: TIER_SUBSEQUENCE, offset: firstIndex, spread: lastIndex - firstIndex + 1 };
}

/**
 * Damerau-Levenshtein distance, abandoned as soon as every cell in a row is
 * over budget. Bounding it is what keeps the fuzzy tier affordable to run
 * against every word of every candidate.
 */
function boundedEditDistance(query: string, word: string, budget: number): number | null {
  if (Math.abs(query.length - word.length) > budget) return null;

  let twoRowsBack: number[] = [];
  let previousRow: number[] = Array.from({ length: word.length + 1 }, (_, index) => index);

  for (let queryIndex = 1; queryIndex <= query.length; queryIndex += 1) {
    const currentRow = [queryIndex];
    let rowBest = queryIndex;
    for (let wordIndex = 1; wordIndex <= word.length; wordIndex += 1) {
      const substitutionCost = query[queryIndex - 1] === word[wordIndex - 1] ? 0 : 1;
      let cost = Math.min(
        currentRow[wordIndex - 1] + 1,
        previousRow[wordIndex] + 1,
        previousRow[wordIndex - 1] + substitutionCost,
      );
      const isTransposition =
        queryIndex > 1 &&
        wordIndex > 1 &&
        query[queryIndex - 1] === word[wordIndex - 2] &&
        query[queryIndex - 2] === word[wordIndex - 1];
      if (isTransposition) {
        cost = Math.min(cost, twoRowsBack[wordIndex - 2] + 1);
      }
      currentRow.push(cost);
      rowBest = Math.min(rowBest, cost);
    }
    if (rowBest > budget) return null;
    twoRowsBack = previousRow;
    previousRow = currentRow;
  }

  const distance = previousRow[word.length];
  return distance <= budget ? distance : null;
}

function transpositionDistance(query: string, word: string): number | null {
  return isAdjacentTransposition(query, word) ? 1 : null;
}

/** True when the two differ only by one swap of neighbouring characters. */
function isAdjacentTransposition(query: string, word: string): boolean {
  if (query.length !== word.length) return false;
  let index = 0;
  while (index < query.length && query[index] === word[index]) index += 1;
  if (index >= query.length - 1) return false;
  if (query[index] !== word[index + 1] || query[index + 1] !== word[index]) return false;
  return query.slice(index + 2) === word.slice(index + 2);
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

export function fuzzyPolicyForToken(token: string): FuzzyPolicy | null {
  if (token.length <= 3) return null;
  if (token.length === 4) return { maxEdits: 1, transpositionsOnly: true };
  if (token.length <= 7) return { maxEdits: 1, transpositionsOnly: false };
  return { maxEdits: 2, transpositionsOnly: false };
}

/**
 * Words are what people mistype, so the fuzzy tier compares the query against
 * each word rather than against the whole string — otherwise a long title's
 * length difference alone would blow the budget.
 */
function scoreFuzzyMatch(query: string, text: string, policy: FuzzyPolicy): MatchScore | null {
  if (policy.maxEdits <= 0 || query.length <= policy.maxEdits) return null;

  let best: MatchScore | null = null;
  const wordPattern = /[a-z0-9]+/g;
  let word = wordPattern.exec(text);
  while (word !== null) {
    // Compare against the whole word and against its leading slices, so a typo
    // in a prefix ("confug" for "configuration") still lands — the length gap
    // to the full word would otherwise blow the budget on its own.
    const candidates = new Set([
      word[0],
      word[0].slice(0, query.length),
      word[0].slice(0, query.length + policy.maxEdits),
    ]);
    for (const candidate of candidates) {
      const distance = policy.transpositionsOnly
        ? transpositionDistance(query, candidate)
        : boundedEditDistance(query, candidate, policy.maxEdits);
      if (distance === null) continue;
      const score: MatchScore = { tier: TIER_FUZZY, offset: word.index, spread: distance };
      if (!best || compareMatchScores(score, best) < 0) {
        best = score;
      }
    }
    word = wordPattern.exec(text);
  }
  return best;
}

export function scoreMatch(
  query: string,
  text: string,
  options: MatchOptions = {},
): MatchScore | null {
  if (!query) return { tier: TIER_EXACT, offset: 0 };
  return scoreMatchLower(query.toLowerCase(), text.toLowerCase(), options);
}

/** `scoreMatch` for callers that already hold lowercased strings. */
function scoreMatchLower(q: string, t: string, options: MatchOptions): MatchScore | null {
  if (t === q) return { tier: TIER_EXACT, offset: 0 };

  const substring = scoreSubstringMatch(q, t);
  const exact = substring ?? (options.subsequence === false ? null : scoreSubsequenceMatch(q, t));
  if (exact) return exact;

  const fuzzy = options.fuzzy;
  return fuzzy ? scoreFuzzyMatch(q, t, fuzzy) : null;
}

interface CompactText {
  value: string;
  offsets: number[];
}

const UNICODE_LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;

/**
 * Reduce text to its letters and digits for a separator-insensitive match.
 * ASCII-only keeps the historical `[a-z0-9]` behavior, where a non-Latin
 * letter acts as a separator; the Unicode form keeps those letters.
 */
function compactText(value: string, asciiOnly: boolean): CompactText {
  let compact = "";
  const offsets: number[] = [];
  let index = 0;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      const isWord =
        (code >= 0x30 && code <= 0x39) ||
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x61 && code <= 0x7a);
      if (isWord) {
        const lowered = value[index].toLowerCase();
        compact += lowered;
        for (let unit = 0; unit < lowered.length; unit += 1) offsets.push(index);
      }
      index += 1;
      continue;
    }
    if (asciiOnly) {
      index += 1;
      continue;
    }
    const character = String.fromCodePoint(value.codePointAt(index) ?? 0);
    if (UNICODE_LETTER_OR_NUMBER.test(character)) {
      const lowered = character.toLowerCase();
      compact += lowered;
      // A few letters lowercase to more than one code unit (U+0130 -> i + combining dot);
      // every produced unit maps back to the same source offset.
      for (let unit = 0; unit < lowered.length; unit += 1) offsets.push(index);
    }
    index += character.length;
  }
  return { value: compact, offsets };
}

interface ScriptSegment {
  script: string;
  text: string;
}

interface MixedScriptSegment extends ScriptSegment {
  lower: string;
  compact: string;
}

const UNICODE_MARK = /\p{M}/u;
const UNICODE_NUMBER = /\p{N}/u;
const UNICODE_LETTER = /\p{L}/u;
const COMMON_SCRIPT = /\p{Script=Common}/u;

const SCRIPT_PATTERNS: readonly { script: string; pattern: RegExp }[] = [
  { script: "latin", pattern: /\p{Script=Latin}/u },
  { script: "han", pattern: /\p{Script=Han}/u },
  { script: "hiragana", pattern: /\p{Script=Hiragana}/u },
  { script: "katakana", pattern: /\p{Script=Katakana}/u },
  { script: "hangul", pattern: /\p{Script=Hangul}/u },
  { script: "cyrillic", pattern: /\p{Script=Cyrillic}/u },
  { script: "greek", pattern: /\p{Script=Greek}/u },
  { script: "arabic", pattern: /\p{Script=Arabic}/u },
  { script: "hebrew", pattern: /\p{Script=Hebrew}/u },
  { script: "devanagari", pattern: /\p{Script=Devanagari}/u },
  { script: "thai", pattern: /\p{Script=Thai}/u },
];

const scriptByCharacter = new Map<string, string | null>();
const MAX_CACHED_SCRIPT_CHARACTERS = 4096;

function scriptOf(character: string): string | null {
  const cached = scriptByCharacter.get(character);
  if (cached !== undefined) return cached;
  let script: string | null = null;
  if (!UNICODE_NUMBER.test(character) && !UNICODE_MARK.test(character)) {
    for (const candidate of SCRIPT_PATTERNS) {
      if (candidate.pattern.test(character)) {
        script = candidate.script;
        break;
      }
    }
    if (script === null && UNICODE_LETTER.test(character)) {
      // Common-script letters such as the katakana length mark stay with the
      // run they extend; any other letter still separates from Latin and CJK.
      script = COMMON_SCRIPT.test(character) ? "common" : "other";
    }
  }
  if (scriptByCharacter.size >= MAX_CACHED_SCRIPT_CHARACTERS) scriptByCharacter.clear();
  scriptByCharacter.set(character, script);
  return script;
}

function trailingDigitStart(text: string): number {
  const characters = Array.from(text);
  let start = characters.length;
  while (start > 0 && UNICODE_NUMBER.test(characters[start - 1] ?? "")) start -= 1;
  if (start === characters.length) return text.length;
  return characters.slice(0, start).join("").length;
}

/**
 * Digits that trail a non-Latin run (`价格2024`) are a separate term, so they
 * can match on the other side of the other run. Latin tokens keep their digits
 * (`v2`), because they read as one word.
 */
function splitTrailingDigits(segments: ScriptSegment[]): ScriptSegment[] {
  const split: ScriptSegment[] = [];
  for (const segment of segments) {
    if (segment.script === "number" || segment.script === "latin") {
      split.push(segment);
      continue;
    }
    const digitStart = trailingDigitStart(segment.text);
    if (digitStart === 0 || digitStart === segment.text.length) {
      split.push(segment);
      continue;
    }
    split.push({ script: segment.script, text: segment.text.slice(0, digitStart) });
    split.push({ script: "number", text: segment.text.slice(digitStart) });
  }
  return split;
}

function segmentQueryByScript(query: string): ScriptSegment[] {
  const segments: ScriptSegment[] = [];
  let current: ScriptSegment | null = null;
  for (const character of query) {
    if (UNICODE_MARK.test(character)) {
      if (current) current.text += character;
      continue;
    }
    const script = scriptOf(character);
    if (script === null) {
      if (UNICODE_NUMBER.test(character)) {
        if (current) {
          current.text += character;
        } else {
          current = { script: "number", text: character };
          segments.push(current);
        }
      }
      continue;
    }
    if (script === "common") {
      if (current) current.text += character;
      continue;
    }
    if (current && current.script === script) {
      current.text += character;
      continue;
    }
    current = { script, text: character };
    segments.push(current);
  }
  return splitTrailingDigits(segments);
}

function scoreMixedSegment(
  segment: MixedScriptSegment,
  lowerPath: string,
  compactPath: CompactText,
): MatchScore | null {
  const direct = scoreMatchLower(segment.lower, lowerPath, {});
  if (direct && direct.tier <= TIER_SUBSTRING) return direct;

  if (!segment.compact || !compactPath.value) return null;
  const compactScore = scoreMatchLower(segment.compact, compactPath.value, {});
  if (!compactScore || compactScore.tier > TIER_SUBSTRING) return null;
  return {
    ...compactScore,
    offset: compactPath.offsets[compactScore.offset] ?? compactScore.offset,
  };
}

const NON_ASCII = /[^\p{ASCII}]/u;
const mixedSegmentsByQuery = new Map<string, MixedScriptSegment[]>();
const MAX_CACHED_MIXED_QUERIES = 64;

/**
 * The script runs of a query that combines at least two writing systems, or an
 * empty list otherwise. A non-Latin run next to digits stays single-script:
 * `价格2024` keeps the historical behavior instead of becoming an unordered
 * pair of terms.
 */
function queryMixedSegments(query: string): MixedScriptSegment[] {
  const cached = mixedSegmentsByQuery.get(query);
  if (cached) return cached;
  let segments: MixedScriptSegment[] = [];
  if (NON_ASCII.test(query) && !query.includes("/") && !query.includes("\\")) {
    const split = segmentQueryByScript(query);
    const letterScripts = new Set(
      split.filter((segment) => segment.script !== "number").map((segment) => segment.script),
    );
    if (split.length >= 2 && letterScripts.size >= 2) {
      for (const segment of split) {
        segments.push({
          script: segment.script,
          text: segment.text,
          lower: segment.text.toLowerCase(),
          compact: compactText(segment.text, false).value,
        });
      }
    }
  }
  if (mixedSegmentsByQuery.size >= MAX_CACHED_MIXED_QUERIES) mixedSegmentsByQuery.clear();
  mixedSegmentsByQuery.set(query, segments);
  return segments;
}

/**
 * A query that switches writing system (`claude价格`) is two terms typed
 * without a separator. Each run must appear in the path on its own (a literal
 * substring, not a scattered subsequence), in either order.
 */
function scoreMixedScriptPath(
  segments: MixedScriptSegment[],
  path: string,
  compactPath: CompactText,
): MatchScore | null {
  const lowerPath = path.toLowerCase();
  let worstTier = TIER_EXACT;
  let earliestOffset = Number.POSITIVE_INFINITY;
  for (const segment of segments) {
    const score = scoreMixedSegment(segment, lowerPath, compactPath);
    if (!score) return null;
    worstTier = Math.max(worstTier, score.tier);
    earliestOffset = Math.min(earliestOffset, score.offset);
  }
  return { tier: worstTier, offset: earliestOffset };
}

function scoreCompactPath(query: string, path: string, asciiOnly: boolean): MatchScore | null {
  const compactQuery = compactText(query, asciiOnly);
  if (!compactQuery.value) return null;
  const compactPath = compactText(path, asciiOnly);
  if (!compactPath.value) return null;
  const score = scoreMatchLower(compactQuery.value, compactPath.value, {});
  if (!score) return null;
  return {
    ...score,
    offset: compactPath.offsets[score.offset] ?? score.offset,
  };
}

/** Match a query against a complete displayed path, including its separators. */
export function scorePathMatch(query: string, path: string): MatchScore | null {
  const direct = scoreMatch(query, path);
  const mixedSegments = queryMixedSegments(query);
  if (mixedSegments.length === 0) {
    return direct ?? scoreCompactPath(query, path, true);
  }

  const compactPath = compactText(path, false);
  let best = direct ?? null;
  if (compactPath.value) {
    const compactQuery = compactText(query, false);
    if (compactQuery.value) {
      const compactMatch = scoreMatchLower(compactQuery.value, compactPath.value, {});
      if (compactMatch) {
        const compactScore = {
          ...compactMatch,
          offset: compactPath.offsets[compactMatch.offset] ?? compactMatch.offset,
        };
        if (!best || compareMatchScores(compactScore, best) < 0) best = compactScore;
      }
    }
  }
  const mixed = scoreMixedScriptPath(mixedSegments, path, compactPath);
  if (mixed && (!best || compareMatchScores(mixed, best) < 0)) best = mixed;
  return best;
}

export interface MatchRange {
  start: number;
  length: number;
}

function mergeAdjacentRanges(indices: readonly number[]): MatchRange[] {
  const ranges: MatchRange[] = [];
  for (const index of indices) {
    const last = ranges.at(-1);
    if (last && last.start + last.length === index) {
      last.length += 1;
      continue;
    }
    ranges.push({ start: index, length: 1 });
  }
  return ranges;
}

function wordRangeAt(text: string, offset: number): MatchRange {
  let end = offset;
  while (end < text.length && /[a-z0-9]/.test(text[end])) end += 1;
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
  const q = query.toLowerCase();
  const t = text.toLowerCase();

  if (score.tier === TIER_EXACT) return [{ start: 0, length: text.length }];
  if (score.tier === TIER_FUZZY) return [wordRangeAt(t, score.offset)];
  if (score.tier === TIER_SUBSEQUENCE) {
    const indices: number[] = [];
    let queryIndex = 0;
    for (
      let textIndex = score.offset;
      textIndex < t.length && queryIndex < q.length;
      textIndex += 1
    ) {
      if (t[textIndex] !== q[queryIndex]) continue;
      indices.push(textIndex);
      queryIndex += 1;
    }
    return mergeAdjacentRanges(indices);
  }
  return [{ start: score.offset, length: q.length }];
}

export function compareMatchScores(a: MatchScore, b: MatchScore): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  return (a.spread ?? 0) - (b.spread ?? 0);
}

export function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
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

/** Each token's best score across the fields, or null when some token matches none. */
function scoreTokens(
  query: string,
  fields: string[],
  options: TextFieldsOptions,
): { token: string; score: MatchScore }[] | null {
  const scores: { token: string; score: MatchScore }[] = [];
  for (const token of tokenizeQuery(query)) {
    const matchOptions = tokenMatchOptions(token, options);
    let best: MatchScore | null = null;
    for (const field of fields) {
      const score = scoreMatch(token, field, matchOptions);
      if (score && (!best || compareMatchScores(score, best) < 0)) {
        best = score;
      }
    }
    if (!best) return null;
    scores.push({ token, score: best });
  }
  return scores;
}

export function scoreTextFields(
  query: string,
  fields: string[],
  options: TextFieldsOptions = {},
): MatchScore | null {
  const scores = scoreTokens(query, fields, options);
  if (!scores) return null;
  const aggregate: MatchScore = { tier: TIER_EXACT, offset: 0, spread: 0 };
  for (const { token, score } of scores) {
    aggregate.tier += score.tier;
    aggregate.offset += score.offset;
    aggregate.spread = (aggregate.spread ?? 0) + (score.spread ?? token.length);
  }
  return aggregate;
}

/**
 * How closely a query matched, coarser than a tier: every token at a word boundary, some token
 * inside a word, or some token only scattered across a word or misspelled. Positional tier
 * differences ("lo" at a title's start versus a branch's middle word) stay within one class.
 */
export type MatchClass = "word" | "inside-word" | "scattered";

const MATCH_CLASS_ORDER: readonly MatchClass[] = ["word", "inside-word", "scattered"];

function matchClassOfTier(tier: number): MatchClass {
  if (tier <= TIER_WORD_START) return "word";
  if (tier === TIER_SUBSTRING) return "inside-word";
  return "scattered";
}

/** Closer classes first. */
export function compareMatchClasses(a: MatchClass, b: MatchClass): number {
  return MATCH_CLASS_ORDER.indexOf(a) - MATCH_CLASS_ORDER.indexOf(b);
}

/** The class of the query's loosest token, or null when some token matches no field. */
export function textFieldsMatchClass(
  query: string,
  fields: string[],
  options: TextFieldsOptions = {},
): MatchClass | null {
  const scores = scoreTokens(query, fields, options);
  if (!scores) return null;
  let loosest: MatchClass = "word";
  for (const { score } of scores) {
    const tokenClass = matchClassOfTier(score.tier);
    if (compareMatchClasses(tokenClass, loosest) > 0) loosest = tokenClass;
  }
  return loosest;
}
