import { tokenizeQuery } from "@getpaseo/protocol/search/text-match";

const TIER_EXACT = 0;
const TIER_WHOLE_WORD = 1;
const TIER_PREFIX = 2;
const TIER_WORD_START = 3;
const TIER_SUBSTRING = 4;
const TIER_SUBSEQUENCE = 5;

const UNICODE_WHITESPACE = /\s/u;

interface PreparedEntry<T> {
  item: T;
  fields: string[];
}

interface RankModelsCache<T> {
  length: number;
  entries: PreparedEntry<T>[];
  lastKey: string;
  lastMatches: PreparedEntry<T>[];
  lastRanked: T[];
}

interface ScoredItem<T> {
  item: T;
  tier: number;
  offset: number;
  spread: number;
}

const cacheByItems = new WeakMap<readonly unknown[], WeakMap<object, RankModelsCache<unknown>>>();

function getCache<T>(
  items: readonly T[],
  fields: (item: T) => readonly string[],
): RankModelsCache<T> | undefined {
  const byFields = cacheByItems.get(items);
  const cached = byFields?.get(fields) as RankModelsCache<T> | undefined;
  return cached && cached.length === items.length ? cached : undefined;
}

function setCache<T>(
  items: readonly T[],
  fields: (item: T) => readonly string[],
  cache: RankModelsCache<T>,
): void {
  let byFields = cacheByItems.get(items);
  if (!byFields) {
    byFields = new WeakMap();
    cacheByItems.set(items, byFields);
  }
  byFields.set(fields, cache as RankModelsCache<unknown>);
}

function lowercaseFields(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    out.push(raw[i].toLowerCase());
  }
  return out;
}

function isWordBoundaryCode(code: number): boolean {
  return !((code >= 97 && code <= 122) || (code >= 48 && code <= 57));
}

function isWhitespaceAt(text: string, index: number, code: number): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return UNICODE_WHITESPACE.test(text[index]);
}

// Reusable scratch slots for the current field/item score to avoid per-field MatchScore allocations.
let matchTier = 0;
let matchOffset = 0;
let matchSpread = 0;

function scoreSubstringInField(token: string, text: string, firstFound: number): boolean {
  const textLen = text.length;
  const tokenLen = token.length;
  const maxPos = textLen - tokenLen;
  let found = firstFound;
  let bestTier = TIER_SUBSEQUENCE;
  let bestOffset = -1;
  while (found !== -1) {
    const startsAtBoundary = found === 0 || isWordBoundaryCode(text.charCodeAt(found - 1));
    const endPos = found + tokenLen;
    if (startsAtBoundary && (endPos === textLen || isWordBoundaryCode(text.charCodeAt(endPos)))) {
      matchTier = TIER_WHOLE_WORD;
      matchOffset = found;
      matchSpread = tokenLen;
      return true;
    }
    let tier = TIER_SUBSTRING;
    if (found === 0) tier = TIER_PREFIX;
    else if (startsAtBoundary) tier = TIER_WORD_START;
    if (tier < bestTier) {
      bestTier = tier;
      bestOffset = found;
    }
    if (found >= maxPos) break;
    found = text.indexOf(token, found + 1);
  }
  matchTier = bestTier;
  matchOffset = bestOffset;
  matchSpread = tokenLen;
  return true;
}

function scoreSubsequenceInField(
  token: string,
  firstChar: string,
  lastChar: string,
  text: string,
): boolean {
  const tokenLen = token.length;
  if (tokenLen <= 1) return false;
  let start = text.indexOf(firstChar, 0);
  if (start === -1) return false;
  const end = text.lastIndexOf(lastChar);
  const latestStart = end - tokenLen + 1;
  if (start > latestStart) return false;

  while (start !== -1 && start <= latestStart) {
    let queryIndex = 1;
    let index = start + 1;
    let targetCode = token.charCodeAt(1);
    while (queryIndex < tokenLen && index <= end) {
      const code = text.charCodeAt(index);
      index += 1;
      if (isWhitespaceAt(text, index - 1, code)) break;
      if (code === targetCode) {
        queryIndex += 1;
        if (queryIndex < tokenLen) targetCode = token.charCodeAt(queryIndex);
      }
    }
    if (queryIndex === tokenLen) {
      matchTier = TIER_SUBSEQUENCE;
      matchOffset = start;
      matchSpread = index - start;
      return true;
    }
    start = text.indexOf(firstChar, index);
  }
  return false;
}

/**
 * Score a single pre-lowercased, non-empty, whitespace-free token against a pre-lowercased field.
 * Mirrors `scoreMatch(token, text)` with default options (`fuzzy: null`, `subsequence: true`).
 * Writes results into `matchTier`, `matchOffset`, `matchSpread` and returns true on match.
 */
function scoreTokenInField(
  token: string,
  firstChar: string,
  lastChar: string,
  text: string,
): boolean {
  const textLen = text.length;
  const tokenLen = token.length;
  if (textLen < tokenLen) return false;
  if (textLen === tokenLen) {
    if (text === token) {
      matchTier = TIER_EXACT;
      matchOffset = 0;
      matchSpread = tokenLen;
      return true;
    }
    return false;
  }

  const found = text.indexOf(token, 0);
  if (found !== -1) {
    return scoreSubstringInField(token, text, found);
  }
  return scoreSubsequenceInField(token, firstChar, lastChar, text);
}

function scorePreparedFields(
  tokens: readonly string[],
  firstChars: readonly string[],
  lastChars: readonly string[],
  fields: readonly string[],
): boolean {
  let totalTier = TIER_EXACT;
  let totalOffset = 0;
  let totalSpread = 0;
  const tokenCount = tokens.length;
  const fieldCount = fields.length;

  for (let t = 0; t < tokenCount; t += 1) {
    const token = tokens[t];
    const firstChar = firstChars[t];
    const lastChar = lastChars[t];
    let bestTier = 7;
    let bestOffset = 0;
    let bestSpread = 0;
    let matched = false;

    for (let f = 0; f < fieldCount; f += 1) {
      if (!scoreTokenInField(token, firstChar, lastChar, fields[f])) continue;
      if (matchTier === TIER_EXACT) {
        bestTier = TIER_EXACT;
        bestOffset = 0;
        bestSpread = token.length;
        matched = true;
        break;
      }
      if (
        !matched ||
        matchTier < bestTier ||
        (matchTier === bestTier &&
          (matchOffset < bestOffset || (matchOffset === bestOffset && matchSpread < bestSpread)))
      ) {
        bestTier = matchTier;
        bestOffset = matchOffset;
        bestSpread = matchSpread;
        matched = true;
      }
    }

    if (!matched) return false;
    totalTier += bestTier;
    totalOffset += bestOffset;
    totalSpread += bestSpread;
  }

  matchTier = totalTier;
  matchOffset = totalOffset;
  matchSpread = totalSpread;
  return true;
}

function compareScoredItems<T>(a: ScoredItem<T>, b: ScoredItem<T>): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  return a.spread - b.spread;
}

/**
 * Filter and rank `items` against `query` using the shared text-match scoring tiers.
 * Preserves input order for equal scores and returns `items` unchanged for empty/whitespace queries.
 */
export function rankModels<T>(items: T[], query: string, fields: (item: T) => string[]): T[] {
  if (!query || items.length === 0) return items;
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return items;

  const key = tokens.join(" ");
  const existing = getCache(items, fields);
  if (existing && existing.lastKey === key) {
    return existing.lastRanked;
  }

  const firstChars: string[] = [];
  const lastChars: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    firstChars.push(token[0]);
    lastChars.push(token[token.length - 1]);
  }

  const scored: ScoredItem<T>[] = [];
  const matches: PreparedEntry<T>[] = [];
  let entries: PreparedEntry<T>[];

  if (existing) {
    entries = existing.entries;
    const source =
      existing.lastKey.length > 0 && key.startsWith(existing.lastKey)
        ? existing.lastMatches
        : entries;
    for (let i = 0; i < source.length; i += 1) {
      const entry = source[i];
      if (scorePreparedFields(tokens, firstChars, lastChars, entry.fields)) {
        scored.push({
          item: entry.item,
          tier: matchTier,
          offset: matchOffset,
          spread: matchSpread,
        });
        matches.push(entry);
      }
    }
  } else {
    entries = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const preparedFields = lowercaseFields(fields(item));
      const entry: PreparedEntry<T> = { item, fields: preparedFields };
      entries.push(entry);
      if (scorePreparedFields(tokens, firstChars, lastChars, preparedFields)) {
        scored.push({
          item,
          tier: matchTier,
          offset: matchOffset,
          spread: matchSpread,
        });
        matches.push(entry);
      }
    }
  }

  let ranked: T[];
  if (scored.length === 0) {
    ranked = [];
  } else if (scored.length === 1) {
    ranked = [scored[0].item];
  } else {
    scored.sort(compareScoredItems);
    ranked = [];
    for (let i = 0; i < scored.length; i += 1) {
      ranked.push(scored[i].item);
    }
  }

  if (existing) {
    existing.lastKey = key;
    existing.lastMatches = matches;
    existing.lastRanked = ranked;
  } else {
    setCache(items, fields, {
      length: items.length,
      entries,
      lastKey: key,
      lastMatches: matches,
      lastRanked: ranked,
    });
  }

  return ranked;
}
