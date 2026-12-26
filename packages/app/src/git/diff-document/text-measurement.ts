import type { TextMeasurer } from "./types";

export interface PrimaryTextFace {
  glyphIds(text: string): number[];
  measure(text: string): number;
}

export interface CachedAsciiTextMetrics {
  /** Whole-line width after checking glyph coverage and excluding shaping. */
  measure(text: string): number;
  hasEveryGlyph(text: string): boolean;
  measureAdvances(graphemes: readonly string[]): number[];
  measureWidth(graphemes: readonly string[]): number;
}

const ASCII_LUT_SIZE = 128;

const CLEAN_SPLIT_ASCII = new Uint8Array(ASCII_LUT_SIZE);
/**
 * Per-ASCII-code classification for `requiresShaping`:
 * - 0: requires shaping (control chars other than tab, and DEL)
 * - 1: safe printable ASCII or tab, never the second char of a ligature
 * - 2: printable ASCII that can complete a two-char ligature (`+`, `-`, `:`, `=`, `>`)
 */
const SHAPING_ASCII_CLASS = new Uint8Array(ASCII_LUT_SIZE);
SHAPING_ASCII_CLASS[0x09] = 1;
for (let code = 0x20; code <= 0x7e; code += 1) {
  CLEAN_SPLIT_ASCII[code] = 1;
  SHAPING_ASCII_CLASS[code] = 1;
}
/** Characters that code fonts fuse into ligature glyphs. */
for (const ch of "=!<>+-:&|*/~^?.") {
  CLEAN_SPLIT_ASCII[ch.charCodeAt(0)] = 0;
}
for (const ch of "+-:=>") {
  SHAPING_ASCII_CLASS[ch.charCodeAt(0)] = 2;
}

function isLigaturePair(prev: number, code: number): boolean {
  return (
    (code === 0x3d && (prev === 0x3d || prev === 0x21 || prev === 0x3c || prev === 0x3e)) ||
    (code === 0x3e && (prev === 0x3d || prev === 0x2d)) ||
    (code === 0x2d && prev === 0x2d) ||
    (code === 0x3a && prev === 0x3a) ||
    (code === 0x2b && prev === 0x2b)
  );
}

export function requiresShaping(text: string): boolean {
  const len = text.length;
  let prev = 0;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= ASCII_LUT_SIZE) return true;
    const cls = SHAPING_ASCII_CLASS[code]!;
    if (cls !== 1 && (cls === 0 || isLigaturePair(prev, code))) return true;
    prev = code;
  }
  return false;
}

function chunkRequiresShaping(graphemes: readonly string[], start: number, end: number): boolean {
  let prev = 0;
  for (let i = start; i < end; i += 1) {
    const g = graphemes[i]!;
    const gLen = g.length;
    if (gLen === 1) {
      const code = g.charCodeAt(0);
      if (code >= ASCII_LUT_SIZE) return true;
      const cls = SHAPING_ASCII_CLASS[code]!;
      if (cls !== 1 && (cls === 0 || isLigaturePair(prev, code))) return true;
      prev = code;
    } else {
      for (let j = 0; j < gLen; j += 1) {
        const code = g.charCodeAt(j);
        if (code >= ASCII_LUT_SIZE) return true;
        const cls = SHAPING_ASCII_CLASS[code]!;
        if (cls !== 1 && (cls === 0 || isLigaturePair(prev, code))) return true;
        prev = code;
      }
    }
  }
  return false;
}

/**
 * Longest run handed to a shaper in one piece.
 *
 * Every backend that can only measure a whole string costs O(run length) per
 * cumulative advance, so measuring a run of n graphemes shapes n^2/2 characters.
 * A diff line is not bounded by anything -- a minified bundle checked into the
 * repo produces single lines over a megabyte long, which shapes for hours. Runs
 * are therefore capped, which trades a bounded seam error at chunk boundaries
 * for linear cost.
 */
const SHAPED_RUN_LIMIT = 64;

/** How far a chunk boundary may slide back to land where shaping cannot join. */
const BOUNDARY_SEARCH_LIMIT = 16;

export interface ShapedAdvances {
  /** True when `text` needs a real shaper: per-grapheme advances are not additive. */
  requiresShaping(text: string): boolean;
  /** Cumulative advances summed from per-grapheme widths. */
  measureAdditive(graphemes: readonly string[]): number[];
  /** Cumulative advances for the whole run, measured in one shaping context. */
  measureShaped(graphemes: readonly string[]): number[];
}

function allocNumbers(len: number): number[] {
  const result: number[] = [];
  result.length = len;
  return result;
}

function measureAdditiveChunk(
  graphemes: readonly string[],
  start: number,
  end: number,
  base: number,
  ascii: Float64Array,
  fallbackWidths: Map<string, number>,
  measure: (text: string) => number,
  result: number[],
): void {
  let chunkAdvance = 0;
  for (let j = start; j < end; j += 1) {
    const g = graphemes[j]!;
    let width: number;
    if (g.length === 1) {
      const code = g.charCodeAt(0);
      width = ascii[code]!;
      if (width !== width) {
        width = measure(g);
        ascii[code] = width;
      }
    } else {
      let cached = fallbackWidths.get(g);
      if (cached === undefined) {
        cached = measure(g);
        fallbackWidths.set(g, cached);
      }
      width = cached;
    }
    chunkAdvance += width;
    result[j] = base + chunkAdvance;
  }
}

export function createChunkedAdvanceMeasurer(
  advances: ShapedAdvances,
): (graphemes: readonly string[]) => number[] {
  const usesDefaultShaping = advances.requiresShaping === requiresShaping;
  return (graphemes) => {
    const len = graphemes.length;
    if (len === 0) return [];
    if (len <= SHAPED_RUN_LIMIT) {
      const needsShaping = usesDefaultShaping
        ? chunkRequiresShaping(graphemes, 0, len)
        : advances.requiresShaping(graphemes.join(""));
      return needsShaping ? advances.measureShaped(graphemes) : advances.measureAdditive(graphemes);
    }
    const result = allocNumbers(len);
    let base = 0;
    let start = 0;
    while (start < len) {
      const end = len - start <= SHAPED_RUN_LIMIT ? len : chunkEnd(graphemes, start);
      const chunk = graphemes.slice(start, end);
      const needsShaping = usesDefaultShaping
        ? chunkRequiresShaping(graphemes, start, end)
        : advances.requiresShaping(chunk.join(""));
      const measured = needsShaping
        ? advances.measureShaped(chunk)
        : advances.measureAdditive(chunk);
      const chunkLen = chunk.length;
      for (let index = 0; index < chunkLen; index += 1) {
        result[start + index] = base + (measured[index] ?? 0);
      }
      base = result[end - 1] ?? base;
      start = end;
    }
    return result;
  };
}

/** Preserve advance chunk boundaries when only the final width is needed. */
export function createChunkedWidthMeasurer(
  measure: (graphemes: readonly string[]) => number,
): (graphemes: readonly string[]) => number {
  return (graphemes) => {
    const len = graphemes.length;
    if (len === 0) return 0;
    if (len <= SHAPED_RUN_LIMIT) return measure(graphemes);
    let width = 0;
    let start = 0;
    while (start < len) {
      const end = len - start <= SHAPED_RUN_LIMIT ? len : chunkEnd(graphemes, start);
      width += measure(graphemes.slice(start, end));
      start = end;
    }
    return width;
  };
}

export interface UnshapedAsciiAdvanceCache {
  ascii: Float64Array;
  fallbackWidths: Map<string, number>;
  measure: (text: string) => number;
}

const unshapedAsciiAdvanceCaches = new WeakMap<
  (graphemes: readonly string[]) => number[],
  UnshapedAsciiAdvanceCache
>();

/** Internal fast-path cache for functions returned by `createMeasuredAdvances`. */
export function getUnshapedAsciiAdvanceCache(
  measureAdvances: (graphemes: readonly string[]) => number[],
): UnshapedAsciiAdvanceCache | undefined {
  return unshapedAsciiAdvanceCaches.get(measureAdvances);
}

/**
 * Matches `chunkEnd` for an unshaped ASCII string where `requiresShaping(text)`
 * is already `false`. Tabs expand to ASCII spaces, which always split cleanly.
 */
export function asciiChunkEnd(text: string, start: number): number {
  const len = text.length;
  const limit = start + SHAPED_RUN_LIMIT;
  if (limit >= len) return len;
  const floor = Math.max(start + 1, limit - BOUNDARY_SEARCH_LIMIT);
  for (let end = limit; end > floor; end -= 1) {
    const prevCode = text.charCodeAt(end - 1);
    const nextCode = text.charCodeAt(end);
    if (
      (prevCode === 0x09 || CLEAN_SPLIT_ASCII[prevCode] === 1) &&
      (nextCode === 0x09 || CLEAN_SPLIT_ASCII[nextCode] === 1)
    ) {
      return end;
    }
  }
  return limit;
}

/**
 * Advance measurement for a backend that can only measure a whole string, which
 * is every backend except a native paragraph shaper.
 */
export function createMeasuredAdvances(
  measure: (text: string) => number,
): (graphemes: readonly string[]) => number[] {
  const ascii = new Float64Array(ASCII_LUT_SIZE);
  ascii.fill(Number.NaN);
  const fallbackWidths = new Map<string, number>();

  const measureAdvances = (graphemes: readonly string[]): number[] => {
    const len = graphemes.length;
    if (len === 0) return [];
    const result = allocNumbers(len);
    let base = 0;
    let start = 0;
    while (start < len) {
      const end = len - start <= SHAPED_RUN_LIMIT ? len : chunkEnd(graphemes, start);
      // Fast single-pass path for warm ASCII additive chunks (no side effects if we bail out).
      let chunkAdvance = 0;
      let prev = 0;
      let i = start;
      for (; i < end; i += 1) {
        const g = graphemes[i]!;
        if (g.length !== 1) break;
        const code = g.charCodeAt(0);
        if (code >= ASCII_LUT_SIZE) break;
        const cls = SHAPING_ASCII_CLASS[code]!;
        if (cls !== 1 && (cls === 0 || isLigaturePair(prev, code))) break;
        const width = ascii[code]!;
        if (width !== width) break;
        prev = code;
        chunkAdvance += width;
        result[i] = base + chunkAdvance;
      }
      if (i < end) {
        if (chunkRequiresShaping(graphemes, start, end)) {
          let prefix = "";
          for (let j = start; j < end; j += 1) {
            prefix += graphemes[j]!;
            result[j] = base + measure(prefix);
          }
        } else {
          measureAdditiveChunk(graphemes, start, end, base, ascii, fallbackWidths, measure, result);
        }
      }
      base = result[end - 1] ?? base;
      start = end;
    }
    return result;
  };
  unshapedAsciiAdvanceCaches.set(measureAdvances, { ascii, fallbackWidths, measure });
  return measureAdvances;
}

const measurerAdvances = new WeakMap<TextMeasurer, (graphemes: readonly string[]) => number[]>();

/** Advance measurement for `measurer`, defaulting backends that supply none. */
export function advancesFor(measurer: TextMeasurer): (graphemes: readonly string[]) => number[] {
  const existing = measurerAdvances.get(measurer);
  if (existing) return existing;
  const resolved = measurer.measureAdvances
    ? measurer.measureAdvances.bind(measurer)
    : createMeasuredAdvances((text) => measurer.measure(text));
  measurerAdvances.set(measurer, resolved);
  return resolved;
}

/** Cumulative advances summed from per-grapheme widths, each measured once. */
export function createAdditiveAdvances(
  measure: (text: string) => number,
): (graphemes: readonly string[]) => number[] {
  return additiveAdvances(cachedWidths(measure));
}

function cachedWidths(measure: (text: string) => number): (text: string) => number {
  const ascii = new Float64Array(ASCII_LUT_SIZE);
  ascii.fill(Number.NaN);
  const widths = new Map<string, number>();
  return (text) => {
    if (text.length === 1) {
      const code = text.charCodeAt(0);
      if (code < ASCII_LUT_SIZE) {
        let width = ascii[code]!;
        if (width === width) return width;
        width = measure(text);
        ascii[code] = width;
        return width;
      }
    }
    let width = widths.get(text);
    if (width === undefined) {
      width = measure(text);
      widths.set(text, width);
    }
    return width;
  };
}

function additiveAdvances(
  measure: (text: string) => number,
): (graphemes: readonly string[]) => number[] {
  return (graphemes) => {
    const len = graphemes.length;
    if (len === 0) return [];
    const result = allocNumbers(len);
    let advance = 0;
    for (let i = 0; i < len; i += 1) {
      advance += measure(graphemes[i]!);
      result[i] = advance;
    }
    return result;
  };
}

export function createCachedAsciiTextMetrics(primary: PrimaryTextFace): CachedAsciiTextMetrics {
  const asciiGlyphCoverage = new Uint8Array(ASCII_LUT_SIZE);
  const glyphCoverage = new Map<string, boolean>();
  const asciiWidths = new Float64Array(ASCII_LUT_SIZE);
  asciiWidths.fill(Number.NaN);
  const nonAsciiWidths = new Map<string, number>();

  function measureGrapheme(text: string): number {
    if (text.length === 1) {
      const code = text.charCodeAt(0);
      if (code < ASCII_LUT_SIZE) {
        let width = asciiWidths[code]!;
        if (width === width) return width;
        width = primary.measure(text);
        asciiWidths[code] = width;
        return width;
      }
    }
    let width = nonAsciiWidths.get(text);
    if (width === undefined) {
      width = primary.measure(text);
      nonAsciiWidths.set(text, width);
    }
    return width;
  }

  return {
    measure(text) {
      const len = text.length;
      let width = 0;
      for (let i = 0; i < len; i += 1) {
        const code = text.charCodeAt(i);
        if (code < ASCII_LUT_SIZE) {
          let charWidth = asciiWidths[code]!;
          if (charWidth !== charWidth) {
            charWidth = primary.measure(text[i]!);
            asciiWidths[code] = charWidth;
          }
          width += charWidth;
        } else {
          let character: string;
          if (
            code >= 0xd800 &&
            code <= 0xdbff &&
            i + 1 < len &&
            text.charCodeAt(i + 1) >= 0xdc00 &&
            text.charCodeAt(i + 1) <= 0xdfff
          ) {
            character = text.slice(i, i + 2);
            i += 1;
          } else {
            character = text[i]!;
          }
          let charWidth = nonAsciiWidths.get(character);
          if (charWidth === undefined) {
            charWidth = primary.measure(character);
            nonAsciiWidths.set(character, charWidth);
          }
          width += charWidth;
        }
      }
      return width;
    },
    hasEveryGlyph(text) {
      const len = text.length;
      for (let i = 0; i < len; i += 1) {
        const code = text.charCodeAt(i);
        if (code < ASCII_LUT_SIZE) {
          let state = asciiGlyphCoverage[code]!;
          if (state === 0) {
            const hasGlyph = primary.glyphIds(text[i]!).every((glyph) => glyph !== 0);
            state = hasGlyph ? 2 : 1;
            asciiGlyphCoverage[code] = state;
          }
          if (state === 1) return false;
        } else {
          let character: string;
          if (
            code >= 0xd800 &&
            code <= 0xdbff &&
            i + 1 < len &&
            text.charCodeAt(i + 1) >= 0xdc00 &&
            text.charCodeAt(i + 1) <= 0xdfff
          ) {
            character = text.slice(i, i + 2);
            i += 1;
          } else {
            character = text[i]!;
          }
          let hasGlyph = glyphCoverage.get(character);
          if (hasGlyph === undefined) {
            hasGlyph = primary.glyphIds(character).every((glyph) => glyph !== 0);
            glyphCoverage.set(character, hasGlyph);
          }
          if (!hasGlyph) return false;
        }
      }
      return true;
    },
    measureAdvances: additiveAdvances(measureGrapheme),
    measureWidth(graphemes) {
      const len = graphemes.length;
      let width = 0;
      for (let i = 0; i < len; i += 1) {
        const g = graphemes[i]!;
        if (g.length === 1) {
          const code = g.charCodeAt(0);
          if (code < ASCII_LUT_SIZE) {
            let charWidth = asciiWidths[code]!;
            if (charWidth !== charWidth) {
              charWidth = primary.measure(g);
              asciiWidths[code] = charWidth;
            }
            width += charWidth;
            continue;
          }
        }
        width += measureGrapheme(g);
      }
      return width;
    },
  };
}

export function createFallbackAwareTextMeasurer(input: {
  primary: PrimaryTextFace;
  measureWithSystemFallback: (text: string) => number;
}): TextMeasurer {
  return {
    measure(text) {
      if (text.length === 0) return 0;
      const hasEveryGlyph = input.primary.glyphIds(text).every((glyph) => glyph !== 0);
      return hasEveryGlyph ? input.primary.measure(text) : input.measureWithSystemFallback(text);
    },
  };
}

function chunkEnd(graphemes: readonly string[], start: number): number {
  const limit = start + SHAPED_RUN_LIMIT;
  if (limit >= graphemes.length) return graphemes.length;
  const floor = Math.max(start + 1, limit - BOUNDARY_SEARCH_LIMIT);
  for (let end = limit; end > floor; end -= 1) {
    if (splitsCleanly(graphemes[end - 1]) && splitsCleanly(graphemes[end])) return end;
  }
  return limit;
}

/**
 * Whether a boundary next to `grapheme` is one no shaper reaches across. Ligature
 * glyphs are fused from ASCII punctuation and complex scripts join within a word,
 * so a printable-ASCII grapheme carrying no ligature punctuation is a safe seam.
 */
function splitsCleanly(grapheme: string | undefined): boolean {
  if (grapheme === undefined) return true;
  const len = grapheme.length;
  if (len === 0) return false;
  if (len === 1) {
    const code = grapheme.charCodeAt(0);
    return code < ASCII_LUT_SIZE && CLEAN_SPLIT_ASCII[code] === 1;
  }
  for (let i = 0; i < len; i += 1) {
    const code = grapheme.charCodeAt(i);
    if (code >= ASCII_LUT_SIZE || CLEAN_SPLIT_ASCII[code] !== 1) return false;
  }
  return true;
}
