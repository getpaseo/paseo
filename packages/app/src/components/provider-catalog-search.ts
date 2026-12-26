import { tokenizeQuery } from "@getpaseo/protocol/search/text-match";

export interface SearchableCatalogEntry {
  id: string;
  title: string;
}

const TIER_EXACT = 0;
const TIER_WHOLE_WORD = 1;
const TIER_PREFIX = 2;
const TIER_WORD_START = 3;
const TIER_SUBSTRING = 4;
const TIER_SUBSEQUENCE = 5;

const UNICODE_WHITESPACE = /\s/u;

const compareTitleStrings = new Intl.Collator(undefined, { sensitivity: "base" }).compare;

interface ScoredEntry<T> {
  entry: T;
  tier: number;
  offset: number;
  spread: number;
}

function compareTitles(a: SearchableCatalogEntry, b: SearchableCatalogEntry): number {
  const titleA = a.title;
  const titleB = b.title;
  return titleA === titleB ? 0 : compareTitleStrings(titleA, titleB);
}

function compareScoredEntries<T extends SearchableCatalogEntry>(
  a: ScoredEntry<T>,
  b: ScoredEntry<T>,
): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  if (a.spread !== b.spread) return a.spread - b.spread;
  return compareTitles(a.entry, b.entry);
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

// Reusable scratch slots to avoid per-field MatchScore allocations during ranking.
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

function scoreCatalogEntry(
  entry: SearchableCatalogEntry,
  tokens: readonly string[],
  firstChars: readonly string[],
  lastChars: readonly string[],
): boolean {
  const lowerTitle = entry.title.toLowerCase();
  let lowerId: string | undefined;
  let totalTier = TIER_EXACT;
  let totalOffset = 0;
  let totalSpread = 0;
  const tokenCount = tokens.length;

  for (let t = 0; t < tokenCount; t += 1) {
    const token = tokens[t];
    const firstChar = firstChars[t];
    const lastChar = lastChars[t];

    let bestTier = 7;
    let bestOffset = 0;
    let bestSpread = 0;
    let matched = false;

    if (scoreTokenInField(token, firstChar, lastChar, lowerTitle)) {
      if (matchTier === TIER_EXACT) {
        totalSpread += token.length;
        continue;
      }
      bestTier = matchTier;
      bestOffset = matchOffset;
      bestSpread = matchSpread;
      matched = true;
    }

    if (lowerId === undefined) lowerId = entry.id.toLowerCase();
    if (scoreTokenInField(token, firstChar, lastChar, lowerId)) {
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

/**
 * Orders the Add provider catalog. Without a query the list is alphabetical by
 * name. With a query it uses the pickers' ranked matcher over the fields the
 * tile shows (name and id), best match first, ties alphabetical.
 */
export function rankProviderCatalog<T extends SearchableCatalogEntry>(
  entries: readonly T[],
  query: string,
): T[] {
  if (entries.length === 0) return [];
  if (query.length === 0) {
    return entries.length === 1 ? [entries[0]] : entries.slice().sort(compareTitles);
  }
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) {
    return entries.length === 1 ? [entries[0]] : entries.slice().sort(compareTitles);
  }

  const firstChars: string[] = [];
  const lastChars: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    firstChars.push(token[0]);
    lastChars.push(token[token.length - 1]);
  }

  const scored: ScoredEntry<T>[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (scoreCatalogEntry(entry, tokens, firstChars, lastChars)) {
      scored.push({
        entry,
        tier: matchTier,
        offset: matchOffset,
        spread: matchSpread,
      });
    }
  }

  if (scored.length === 0) return [];
  if (scored.length === 1) return [scored[0].entry];

  scored.sort(compareScoredEntries);
  const ranked: T[] = [];
  for (let i = 0; i < scored.length; i += 1) {
    ranked.push(scored[i].entry);
  }
  return ranked;
}
