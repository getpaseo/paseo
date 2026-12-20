import { pluginOverviewUrl } from "@getpaseo/protocol/plugin-overview";
import { classifyAssistantFileLink } from "@/assistant-file-links/parse";
import { ASSISTANT_FILE_EXTENSIONS } from "@/assistant-file-links/extensions";
import { CELL_LINE_BREAK, normalizeMarkdownHtml } from "./html";
import { adaptMarkdownMath, isOffsetInRanges, type MathRange } from "./math";
import {
  checkFenceContainerExit,
  classifyBlockLine,
  createBlockScanState,
  findLineEnd,
  isAsciiPunctuation,
  isBlankRange,
  isClosingFenceAt,
  isThematicBreakRange,
  matchListMarkerAt,
  measureIndentAt,
  stripBlockquotesAt,
} from "./block-scan";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { AssistantFileLinkSource } from "@/assistant-file-links/resolver";
import { decodeString } from "micromark-util-decode-string";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Link, Nodes, Paragraph, PhrasingContent, Root } from "mdast";

// CJK, fullwidth and typographic punctuation (、。，：（）【】「」“”…) ends bare URLs and prose
// paths; CJK letters do not.
const PUNCTUATION_BOUNDARY_RANGES: readonly (readonly [number, number])[] = [
  [0x2018, 0x2019],
  [0x201c, 0x201d],
  [0x2026, 0x2026],
  [0x3000, 0x3003],
  [0x3008, 0x3011],
  [0x3014, 0x301f],
  [0xff01, 0xff0f],
  [0xff1a, 0xff20],
  [0xff3b, 0xff40],
  [0xff5b, 0xff65],
];

function formatCharacterRanges(ranges: readonly (readonly [number, number])[]): string {
  const escape = (codePoint: number) =>
    `\\u${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
  return ranges
    .map(([start, end]) => (start === end ? escape(start) : `${escape(start)}-${escape(end)}`))
    .join("");
}

/** The parts of `from`..`to` that no excluded range covers. */
function subtractCharacterRanges(
  from: number,
  to: number,
  excluded: readonly (readonly [number, number])[],
): [number, number][] {
  const kept: [number, number][] = [];
  let next = from;
  for (const [start, end] of excluded) {
    if (start > next) kept.push([next, start - 1]);
    next = end + 1;
  }
  if (next <= to) kept.push([next, to]);
  return kept;
}

const URL_BOUNDARY = formatCharacterRanges(PUNCTUATION_BOUNDARY_RANGES);
// Non-ASCII characters a path can contain: everything from U+0080 except boundary punctuation.
const PATH_NON_ASCII = formatCharacterRanges(
  subtractCharacterRanges(0x80, 0xffff, PUNCTUATION_BOUNDARY_RANGES),
);

// Keep this regex in the syntax shared by JavaScript, ICU and java.util.regex.
// The Unicode flag makes Metro expand it to escapes rejected by native engines.
const PATH_CHARACTER = String.raw`[a-zA-Z0-9${PATH_NON_ASCII}_@.%+-]`;
const PATH_LETTER = String.raw`[a-zA-Z]`;
const PATH_SEGMENT = String.raw`${PATH_CHARACTER}*[a-zA-Z0-9${PATH_NON_ASCII}_@%+-]`;
const LINE_SUFFIX = String.raw`(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?)?`;
const FILE_EXTENSIONS = [...ASSISTANT_FILE_EXTENSIONS]
  .map((extension) => extension.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`))
  .join("|");
const PATH_PREFIX = String.raw`(?:[A-Za-z]:[\\/]|\.{0,2}\/|~\/)`;
const HAS_PATH_LETTER = String.raw`(?=${PATH_CHARACTER}*(?:[\\/]${PATH_CHARACTER}*)*${PATH_LETTER})`;
const SEPARATED_PATH = String.raw`${PATH_SEGMENT}(?:[\\/]${PATH_SEGMENT})+`;
const FILE_NAME = String.raw`${PATH_SEGMENT}\.(?:${FILE_EXTENSIONS})`;
// Bare prose paths need a known extension, a line suffix, or at least two separators.
const PROSE_PATH = String.raw`(?:${PATH_PREFIX}${HAS_PATH_LETTER}${SEPARATED_PATH}|${HAS_PATH_LETTER}(?:${PATH_SEGMENT}(?:[\\/]${PATH_SEGMENT})*[\\/]${FILE_NAME}|${PATH_SEGMENT}(?:[\\/]${PATH_SEGMENT}){2,}|${SEPARATED_PATH}(?=:)))`;

const PATH_END = String.raw`(?![a-zA-Z0-9${PATH_NON_ASCII}_@%+:/\\-]|\.${PATH_CHARACTER})`;
// Korean particles attach without whitespace. Prefer a known filename before a
// complete particle, even where the broader absolute-path rule could consume it.
// Particles stack (에는, 에서도, 와의) and a copula can follow (입니다, 이다).
const KOREAN_PARTICLE =
  "(?:에서|에게|한테|으로|부터|까지|처럼|보다|이나|은|는|이|가|을|를|에|로|와|과|의|도|만)";
const KOREAN_ENDING = String.raw`(?:${KOREAN_PARTICLE}{1,3}(?:입니다|이다)?|입니다|이다)`;
const FILE_BEFORE_PARTICLE = String.raw`${PATH_PREFIX}?(?:${PATH_SEGMENT}[\\/])*${FILE_NAME}${LINE_SUFFIX}(?=${KOREAN_ENDING}${PATH_END})`;

function createTextPattern(path: string, forgeReferencePattern?: string): RegExp {
  // Forge references come before paths so `group/project#12` is not read as a path.
  const forgeReference = forgeReferencePattern ? `|${forgeReferencePattern}` : "";
  // The native adapter mistakes a literal + in lookbehind for a quantifier; use its hex escape.
  return new RegExp(
    String.raw`(?:${BARE_URL}${forgeReference}|(?<![a-zA-Z0-9${PATH_NON_ASCII}_@.%\x2b~:/\\-])(?:${FILE_BEFORE_PARTICLE}|(?:${path}|${FILE_NAME})${LINE_SUFFIX}${PATH_END}))`,
    "g",
  );
}

// Matches bare URLs that MD4C does not autolink, like single-label or bracketed hosts.
// Quotes and unbalanced closing parentheses end the URL. Trailing sentence punctuation stays outside.
const URL_CHARACTER = String.raw`[^\s<>()"'\x60${URL_BOUNDARY}]`;
const URL_GROUP = String.raw`\(${URL_CHARACTER}*\)`;
const BARE_URL = String.raw`https?://(?:${URL_CHARACTER}|${URL_GROUP})*(?:[^\s<>()"'\x60.,;:!?${URL_BOUNDARY}]|${URL_GROUP})`;

const TEXT_PATTERN = createTextPattern(PROSE_PATH);
const FORGE_REFERENCE_PATTERN_CACHE_MAX = 128;
// One entry per distinct workspace forge remote; reuse keeps the engine's regex identity stable.
const textPatternsByForgeReference = new Map<string, RegExp>();
function textPattern(forgeReferencePattern?: string): RegExp {
  if (!forgeReferencePattern) return TEXT_PATTERN;
  let pattern = textPatternsByForgeReference.get(forgeReferencePattern);
  if (!pattern) {
    pattern = createTextPattern(PROSE_PATH, forgeReferencePattern);
    if (textPatternsByForgeReference.size >= FORGE_REFERENCE_PATTERN_CACHE_MAX) {
      textPatternsByForgeReference.clear();
    }
    textPatternsByForgeReference.set(forgeReferencePattern, pattern);
  }
  return pattern;
}

// External/https-only Markdown links only what its author wrote as an https URL,
// plus optional forge shorthand when the caller enables it.
const HTTPS_BARE_URL = BARE_URL.replace("https?", "https");
const HTTPS_TEXT_PATTERN = new RegExp(HTTPS_BARE_URL, "g");
const HTTPS_INLINE_CODE_PATTERN = /^https:\/\/[^\s<>]+$/;
const httpsTextPatternsByForgeReference = new Map<string, RegExp>();

function httpsTextPattern(forgeReferencePattern?: string): RegExp {
  if (!forgeReferencePattern) return HTTPS_TEXT_PATTERN;
  let pattern = httpsTextPatternsByForgeReference.get(forgeReferencePattern);
  if (!pattern) {
    pattern = new RegExp(String.raw`(?:${HTTPS_BARE_URL}|${forgeReferencePattern})`, "g");
    if (httpsTextPatternsByForgeReference.size >= FORGE_REFERENCE_PATTERN_CACHE_MAX) {
      httpsTextPatternsByForgeReference.clear();
    }
    httpsTextPatternsByForgeReference.set(forgeReferencePattern, pattern);
  }
  return pattern;
}

export type MarkdownDestinations = "host" | "https";

const INLINE_CODE_PATTERN_CACHE_MAX = 128;
const inlineCodePatterns = new Map<string, RegExp>();
const inlineCodePatternKeys = new WeakMap<ReadonlySet<string>, { size: number; key: string }>();
const EMPTY_INLINE_CODE_PATTERN = /^(?:https?:\/\/[^\s<>]+)$/;

function inlineCodePattern(inlineCodePaths: ReadonlySet<string>): RegExp {
  if (inlineCodePaths.size === 0) return EMPTY_INLINE_CODE_PATTERN;
  // Sorted join: same path set from a growing streaming source hits one entry.
  const cachedKey = inlineCodePatternKeys.get(inlineCodePaths);
  let key: string;
  let sortedPaths: string[] | undefined;
  if (cachedKey && cachedKey.size === inlineCodePaths.size) {
    key = cachedKey.key;
  } else {
    sortedPaths = [...inlineCodePaths].sort();
    key = sortedPaths.join("\u0000");
    inlineCodePatternKeys.set(inlineCodePaths, { size: inlineCodePaths.size, key });
  }
  let pattern = inlineCodePatterns.get(key);
  if (pattern) {
    // Refresh insertion order for O(1) LRU eviction.
    inlineCodePatterns.delete(key);
    inlineCodePatterns.set(key, pattern);
    return pattern;
  }
  const paths = sortedPaths ?? key.split("\u0000");
  const alternatives = paths.map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  pattern = new RegExp(String.raw`^(?:https?://[^\s<>]+|${alternatives.join("|")})$`);
  if (inlineCodePatterns.size >= INLINE_CODE_PATTERN_CACHE_MAX) {
    const oldestKey = inlineCodePatterns.keys().next().value;
    if (oldestKey !== undefined) inlineCodePatterns.delete(oldestKey);
  }
  inlineCodePatterns.set(key, pattern);
  return pattern;
}

function linkMetadata(inlineCodePaths: ReadonlySet<string>, forgeReferencePattern?: string) {
  // The engine accepts regexes on both platforms. Classify complete code spans
  // first, then pass literal matches rather than maintaining a second path grammar.
  return {
    linkRecognition: {
      text: textPattern(forgeReferencePattern),
      inlineCode: inlineCodePattern(inlineCodePaths),
    },
    linkSource: markdownLinkSource,
  };
}

const EMPTY_INLINE_CODE_PATHS: ReadonlySet<string> = new Set();
const INLINE_CODE_LINE_ENDING_RE = /\r\n?|\n/g;
const TABLE_HEADER_GAP_RE =
  /^[\t >]*[^\t >\r\n][^\r\n]*(?:\r\n|\r|\n)[^\r\n]+(?:\r\n|\r|\n)(?=[\t >:|-]*\|)[\t >|]*:?-[-\t :|]*$/m;
const HTTPS_UNSAFE_AUTOLINK_RE = /<[a-z]+:/i;

interface BacktickFenceOpener {
  afterOpenLine: number;
  quoteDepth: number;
  inList: boolean;
}

function findLineEndFast(
  source: string,
  from: number,
  hasCR: boolean,
): { contentEnd: number; nextLineStart: number } {
  const lf = source.indexOf("\n", from);
  if (!hasCR) {
    return lf === -1
      ? { contentEnd: source.length, nextLineStart: source.length }
      : { contentEnd: lf, nextLineStart: lf + 1 };
  }
  const limit = lf === -1 ? source.length : lf;
  const cr = source.indexOf("\r", from);
  if (cr !== -1 && cr < limit) {
    return {
      contentEnd: cr,
      nextLineStart: cr + 1 === lf ? lf + 1 : cr + 1,
    };
  }
  return lf === -1
    ? { contentEnd: source.length, nextLineStart: source.length }
    : { contentEnd: lf, nextLineStart: lf + 1 };
}

function peelBlockquoteMarkers(
  source: string,
  from: number,
  limit: number,
  maxQuotes: number,
): { cursor: number; quotes: number } {
  let cursor = from;
  let quotes = 0;
  while (quotes < maxQuotes && cursor < limit) {
    let spaces = 0;
    let scan = cursor;
    while (scan < limit && source.charCodeAt(scan) === 32 && spaces < 3) {
      scan++;
      spaces++;
    }
    if (scan >= limit || source.charCodeAt(scan) !== 62) break;
    quotes++;
    scan++;
    if (scan < limit && (source.charCodeAt(scan) === 32 || source.charCodeAt(scan) === 9)) {
      scan++;
    }
    cursor = scan;
  }
  return { cursor, quotes };
}

function matchOrderedListMarkerEnd(source: string, scan: number, limit: number): number {
  let d = scan;
  while (d < limit && d - scan < 9) {
    const dc = source.charCodeAt(d);
    if (dc < 48 || dc > 57) break;
    d++;
  }
  if (d < limit && (source.charCodeAt(d) === 46 || source.charCodeAt(d) === 41)) {
    return d + 1;
  }
  return -1;
}

function matchListMarkerEnd(source: string, from: number, limit: number): number {
  let spaces = 0;
  let scan = from;
  while (scan < limit && source.charCodeAt(scan) === 32 && spaces < 3) {
    scan++;
    spaces++;
  }
  if (scan >= limit) return -1;
  const ch = source.charCodeAt(scan);
  let afterMarker = -1;
  if (ch === 45 || ch === 42 || ch === 43) {
    afterMarker = scan + 1;
  } else if (ch >= 48 && ch <= 57) {
    afterMarker = matchOrderedListMarkerEnd(source, scan, limit);
  }
  if (afterMarker === -1 || afterMarker >= limit) return -1;
  const sep = source.charCodeAt(afterMarker);
  if (sep !== 32 && sep !== 9) return -1;
  let cursor = afterMarker + 1;
  while (cursor < limit && (source.charCodeAt(cursor) === 32 || source.charCodeAt(cursor) === 9)) {
    cursor++;
  }
  return cursor;
}

function parseBacktickFenceOpener(
  source: string,
  tickPos: number,
  runEnd: number,
  hasCR: boolean,
): BacktickFenceOpener | null {
  let quoteDepth = 0;
  let inList = false;

  if (tickPos > 0) {
    const prev = source.charCodeAt(tickPos - 1);
    if (prev !== 10 && prev !== 13) {
      let lineStart = source.lastIndexOf("\n", tickPos - 1);
      if (hasCR) {
        const cr = source.lastIndexOf("\r", tickPos - 1);
        if (cr > lineStart) lineStart = cr;
      }
      const bq = peelBlockquoteMarkers(source, lineStart + 1, tickPos, Number.MAX_SAFE_INTEGER);
      quoteDepth = bq.quotes;

      let cursor = bq.cursor;
      let nextListCursor = matchListMarkerEnd(source, cursor, tickPos);
      while (nextListCursor !== -1) {
        inList = true;
        cursor = nextListCursor;
        nextListCursor = matchListMarkerEnd(source, cursor, tickPos);
      }

      if (tickPos - cursor > 3) return null;
      while (cursor < tickPos) {
        if (source.charCodeAt(cursor) !== 32) return null;
        cursor++;
      }
    }
  }

  // CommonMark: backtick fence info strings cannot contain backticks.
  const { contentEnd, nextLineStart } = findLineEndFast(source, runEnd, hasCR);
  const infoTick = source.indexOf("`", runEnd);
  if (infoTick !== -1 && infoTick < contentEnd) return null;

  return { afterOpenLine: nextLineStart, quoteDepth, inList };
}

function isValidTopLevelFenceStart(source: string, hit: number): boolean {
  if (hit === 0) return true;
  const prev = source.charCodeAt(hit - 1);
  if (prev === 10 || prev === 13) return true;
  if (prev !== 32) return false;
  let p = hit - 1;
  let spaces = 0;
  while (p >= 0 && source.charCodeAt(p) === 32 && spaces < 3) {
    p--;
    spaces++;
  }
  return p < 0 || source.charCodeAt(p) === 10 || source.charCodeAt(p) === 13;
}

function findClosingFenceLineEnd(source: string, closeEnd: number): number {
  const len = source.length;
  let tail = closeEnd;
  while (tail < len) {
    const c = source.charCodeAt(tail);
    if (c === 32 || c === 9) {
      tail++;
      continue;
    }
    if (c === 10) return tail + 1;
    if (c === 13) {
      return tail + 1 < len && source.charCodeAt(tail + 1) === 10 ? tail + 2 : tail + 1;
    }
    return -1;
  }
  return len;
}

function skipTopLevelBacktickFence(
  source: string,
  afterOpenLine: number,
  fenceLen: number,
): number {
  const len = source.length;
  const needle = fenceLen === 3 ? "```" : "`".repeat(fenceLen);
  let searchPos = afterOpenLine;
  while (searchPos < len) {
    const hit = source.indexOf(needle, searchPos);
    if (hit === -1) return len;
    let closeEnd = hit + fenceLen;
    while (closeEnd < len && source.charCodeAt(closeEnd) === 96) {
      closeEnd++;
    }
    if (isValidTopLevelFenceStart(source, hit)) {
      const nextLineStart = findClosingFenceLineEnd(source, closeEnd);
      if (nextLineStart !== -1) return nextLineStart;
    }
    searchPos = closeEnd;
  }
  return len;
}

function isClosingFenceContent(
  source: string,
  firstNonWs: number,
  contentEnd: number,
  fenceLen: number,
): boolean {
  if (firstNonWs >= contentEnd || source.charCodeAt(firstNonWs) !== 96) return false;
  let ticksEnd = firstNonWs;
  while (ticksEnd < contentEnd && source.charCodeAt(ticksEnd) === 96) {
    ticksEnd++;
  }
  if (ticksEnd - firstNonWs < fenceLen) return false;
  let tail = ticksEnd;
  while (tail < contentEnd) {
    const c = source.charCodeAt(tail);
    if (c !== 32 && c !== 9) return false;
    tail++;
  }
  return true;
}

function skipBacktickFence(
  source: string,
  afterOpenLine: number,
  fenceLen: number,
  quoteDepth: number,
  inList: boolean,
  hasCR: boolean,
): number {
  const len = source.length;
  if (afterOpenLine >= len) return len;
  if (quoteDepth === 0 && !inList) {
    return skipTopLevelBacktickFence(source, afterOpenLine, fenceLen);
  }

  let lineStart = afterOpenLine;
  while (lineStart < len) {
    const { contentEnd, nextLineStart } = findLineEndFast(source, lineStart, hasCR);
    const bq = peelBlockquoteMarkers(source, lineStart, contentEnd, quoteDepth);
    if (bq.quotes < quoteDepth) return lineStart;

    let firstNonWs = bq.cursor;
    while (
      firstNonWs < contentEnd &&
      (source.charCodeAt(firstNonWs) === 32 || source.charCodeAt(firstNonWs) === 9)
    ) {
      firstNonWs++;
    }
    if (inList && firstNonWs < contentEnd && firstNonWs === bq.cursor) {
      return lineStart;
    }
    if (isClosingFenceContent(source, firstNonWs, contentEnd, fenceLen)) {
      return nextLineStart;
    }
    lineStart = nextLineStart;
  }
  return len;
}

function hasBlankLineBetween(source: string, from: number, to: number, hasCR: boolean): boolean {
  let i = from;
  while (i < to) {
    const lf = source.indexOf("\n", i);
    let nl: number;
    if (!hasCR) {
      if (lf === -1 || lf >= to) return false;
      nl = lf;
    } else {
      const cr = source.indexOf("\r", i);
      if (lf !== -1 && lf < to) {
        nl = cr !== -1 && cr < lf ? cr : lf;
      } else if (cr !== -1 && cr < to) {
        nl = cr;
      } else {
        return false;
      }
    }
    let next = nl + 1;
    if (hasCR && source.charCodeAt(nl) === 13 && next < to && source.charCodeAt(next) === 10) {
      next++;
    }
    while (next < to) {
      const code = source.charCodeAt(next);
      if (code === 32 || code === 9) {
        next++;
        continue;
      }
      if (code === 10 || code === 13) return true;
      break;
    }
    i = next;
  }
  return false;
}

function isEscapedBacktick(source: string, pos: number): boolean {
  if (pos === 0 || source.charCodeAt(pos - 1) !== 92) return false;
  let backslashes = 1;
  let p = pos - 2;
  while (p >= 0 && source.charCodeAt(p) === 92) {
    backslashes++;
    p--;
  }
  return (backslashes & 1) === 1;
}

function findClosingBacktickRun(
  source: string,
  runEnd: number,
  runLen: number,
  hasCR: boolean,
): number {
  const len = source.length;
  let searchPos = runEnd;
  let lastChecked = runEnd;
  while (searchPos < len) {
    const candPos = source.indexOf("`", searchPos);
    if (candPos === -1) return -1;
    if (hasBlankLineBetween(source, lastChecked, candPos, hasCR)) return -1;
    let candEnd = candPos + 1;
    while (candEnd < len && source.charCodeAt(candEnd) === 96) {
      candEnd++;
    }
    const candLen = candEnd - candPos;
    if (candLen >= 3 && parseBacktickFenceOpener(source, candPos, candEnd, hasCR) !== null) {
      return -1;
    }
    if (candLen === runLen) return candPos;
    lastChecked = candEnd;
    searchPos = candEnd;
  }
  return -1;
}

function normalizeInlineCodeValue(raw: string, hasCR: boolean): string {
  let value = raw;
  if (value.includes("\n") || (hasCR && value.includes("\r"))) {
    value = value.replace(INLINE_CODE_LINE_ENDING_RE, " ");
  }
  // CommonMark code spans replace line endings and strip one surrounding space.
  if (
    value.length >= 3 &&
    value.charCodeAt(0) === 32 &&
    value.charCodeAt(value.length - 1) === 32
  ) {
    for (let i = 1, end = value.length - 1; i < end; i++) {
      if (value.charCodeAt(i) !== 32) {
        return value.slice(1, -1);
      }
    }
  }
  return value;
}

function isInlineCodePath(
  value: string,
  workspaceRoot?: string,
  commandNames?: ReadonlySet<string>,
): boolean {
  const classification = classifyAssistantFileLink(value, { workspaceRoot });
  return (
    (classification !== null && classification.kind !== "external") ||
    (value.charCodeAt(0) === 47 && Boolean(commandNames?.has(value.slice(1))))
  );
}

export function collectInlineCodePaths(
  source: string,
  workspaceRoot?: string,
  commandNames?: ReadonlySet<string>,
): ReadonlySet<string> {
  let pos = source.indexOf("`");
  if (pos === -1) return EMPTY_INLINE_CODE_PATHS;

  const len = source.length;
  const hasCR = source.includes("\r");
  let paths: Set<string> | null = null;

  // Scan CommonMark inline code spans with an indexOf cursor while skipping fenced
  // code blocks, avoiding an AST parse and avoiding slicing multi-KB code fences.
  while (pos !== -1 && pos < len) {
    let runEnd = pos + 1;
    while (runEnd < len && source.charCodeAt(runEnd) === 96) {
      runEnd++;
    }
    const runLen = runEnd - pos;

    if (runLen >= 3) {
      const fence = parseBacktickFenceOpener(source, pos, runEnd, hasCR);
      if (fence) {
        const afterFence = skipBacktickFence(
          source,
          fence.afterOpenLine,
          runLen,
          fence.quoteDepth,
          fence.inList,
          hasCR,
        );
        pos = afterFence < len ? source.indexOf("`", afterFence) : -1;
        continue;
      }
    }

    if (isEscapedBacktick(source, pos)) {
      pos = pos + 1 < len ? source.indexOf("`", pos + 1) : -1;
      continue;
    }

    const closePos = findClosingBacktickRun(source, runEnd, runLen, hasCR);
    if (closePos === -1) {
      pos = runEnd < len ? source.indexOf("`", runEnd) : -1;
      continue;
    }

    const value = normalizeInlineCodeValue(source.slice(runEnd, closePos), hasCR);
    if (!paths?.has(value) && isInlineCodePath(value, workspaceRoot, commandNames)) {
      (paths ??= new Set()).add(value);
    }

    const closeEnd = closePos + runLen;
    pos = closeEnd < len ? source.indexOf("`", closeEnd) : -1;
  }

  return paths ?? EMPTY_INLINE_CODE_PATHS;
}

type LinkSourceType = "markdown" | "text" | "inline-code";

export function markdownLinkSource(
  url: string,
  sourceType?: LinkSourceType,
): AssistantFileLinkSource {
  if (sourceType === "inline-code") return { href: url, text: url, sourceType };
  if (sourceType === "text") return { href: url, text: url, markup: "linkify" };
  return { href: url, text: url };
}

/**
 * Link recognition classifies matches as `text` or `inline-code`. The renderer
 * classifies parser autolinks such as `www.example.com` as `markdown`.
 */
export function isRecognizedLink(link: { sourceType?: LinkSourceType }): boolean {
  return link.sourceType === "text" || link.sourceType === "inline-code";
}

// Generated by scripts/generate-markdown-image-placeholder.mjs; reserves the image box.
export const PENDING_MARKDOWN_IMAGE =
  "data:image/png;base64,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";

export interface MarkdownImage {
  source: string;
  alt: string;
  title: string | null;
  start: number;
  end: number;
}

function workspaceHoverTitle(link: Link, markup: string, workspaceRoot?: string): string | null {
  if (link.title !== null || !workspaceRoot || !link.url.startsWith(`${workspaceRoot}/`))
    return null;
  // mdast represents both missing titles and authored empty titles as null.
  if (/\s(?:""|''|\(\))\s*\)$/.test(markup)) return null;
  return link.url.slice(workspaceRoot.length + 1);
}

// Only a link into the workspace gets an edit, its hover title. A link's URL differs from its
// source text only by backslash escapes and character references, and `&` already takes the parse.
function mayLinkIntoWorkspace(source: string, workspaceRoot?: string): boolean {
  if (!workspaceRoot || !source.includes("](")) return false;
  return source.includes(`${workspaceRoot}/`) || source.includes("\\");
}

const ESCAPE_MD_PUNCT_RE = /[!-/:-@[-`{-~]/g;
const SVG_IMAGE_URL_RE = /(?:\.svg(?:[?#]|$)|^data:image\/svg\+xml)/i;
const EMAIL_AUTOLINK_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const INLINE_HTML_CLOSE_TAG_RE = /^<\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*>/;
const INLINE_HTML_OPEN_TAG_RE =
  /^<[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?>/;

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiHexCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isAsciiAlnumCode(code: number): boolean {
  return isAsciiDigitCode(code) || isAsciiLetterCode(code);
}

function isInlineWsCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function decodeMarkdownString(source: string, start: number, end: number): string {
  const raw = source.slice(start, end);
  if (!raw.includes("\\") && !raw.includes("&")) return raw;
  return decodeString(raw);
}

function matchEntityRunEnd(
  source: string,
  start: number,
  limit: number,
  predicate: (code: number) => boolean,
): number {
  let p = start;
  while (p < limit && predicate(source.charCodeAt(p))) p++;
  if (p === start || p >= limit || source.charCodeAt(p) !== 59 /* ; */) return -1;
  return p + 1;
}

/** Match `&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);` at `start`, returning end offset or -1. */
function matchEntityEnd(source: string, start: number, limit: number): number {
  let p = start + 1;
  if (p >= limit) return -1;
  const first = source.charCodeAt(p);
  if (first === 35 /* # */) {
    p++;
    if (p >= limit) return -1;
    const second = source.charCodeAt(p);
    if (second === 120 /* x */ || second === 88 /* X */) {
      return matchEntityRunEnd(source, p + 1, limit, isAsciiHexCode);
    }
    return matchEntityRunEnd(source, p, limit, isAsciiDigitCode);
  }
  if (!isAsciiLetterCode(first)) return -1;
  return matchEntityRunEnd(source, p + 1, limit, isAsciiAlnumCode);
}

function isPotentialHtmlBlockStart(source: string, from: number, limit: number): boolean {
  if (from + 1 >= limit || source.charCodeAt(from) !== 60 /* < */) return false;
  const next = source.charCodeAt(from + 1);
  if (next === 33 /* ! */ || next === 63 /* ? */ || next === 47 /* / */) return true;
  if (!isAsciiLetterCode(next)) return false;
  // Distinguish autolinks (`<https://...>`, `<a@b.com>`) from HTML tags (`<div>`, `<p>`).
  let p = from + 2;
  while (p < limit) {
    const c = source.charCodeAt(p);
    if (c === 58 /* : */ || c === 64 /* @ */) return false;
    if (c === 32 || c === 9 || c === 62 /* > */ || c === 47 /* / */) return true;
    p++;
  }
  return false;
}

function isUriSchemeChar(code: number): boolean {
  return (
    isAsciiAlnumCode(code) || code === 43 /* + */ || code === 45 /* - */ || code === 46 /* . */
  );
}

function matchAutolinkEnd(source: string, ltPos: number, limit: number): number {
  const next = source.charCodeAt(ltPos + 1);
  if (!isAsciiAlnumCode(next)) return -1;

  let gt = ltPos + 1;
  let hasUriScheme = false;
  let atPos = -1;
  let validUriScheme = isAsciiLetterCode(next);
  while (gt < limit) {
    const c = source.charCodeAt(gt);
    if (c === 62 /* > */) {
      if (hasUriScheme) return gt + 1;
      if (atPos !== -1 && EMAIL_AUTOLINK_RE.test(source.slice(ltPos + 1, gt))) return gt + 1;
      return -1;
    }
    if (c <= 32 || c === 60 /* < */) return -1;
    if (!hasUriScheme && validUriScheme) {
      if (c === 58 /* : */) {
        const schemeLen = gt - (ltPos + 1);
        hasUriScheme = schemeLen >= 2 && schemeLen <= 32;
        validUriScheme = false;
      } else if (!isUriSchemeChar(c)) {
        validUriScheme = false;
      }
    }
    if (c === 64 /* @ */ && atPos === -1) atPos = gt;
    gt++;
  }
  return -1;
}

function matchHtmlBangEnd(source: string, ltPos: number, limit: number): number {
  if (source.startsWith("<!--", ltPos)) {
    const close = source.indexOf("-->", ltPos + 4);
    return close !== -1 && close + 3 <= limit ? close + 3 : -1;
  }
  if (source.startsWith("<![CDATA[", ltPos)) {
    const close = source.indexOf("]]>", ltPos + 9);
    return close !== -1 && close + 3 <= limit ? close + 3 : -1;
  }
  if (ltPos + 2 < limit && isAsciiLetterCode(source.charCodeAt(ltPos + 2))) {
    const close = source.indexOf(">", ltPos + 3);
    return close !== -1 && close + 1 <= limit ? close + 1 : -1;
  }
  return -1;
}

function matchAutolinkOrHtml(
  source: string,
  ltPos: number,
  limit: number,
): { kind: "autolink" | "html"; end: number } | null {
  if (ltPos + 2 >= limit) return null;

  // Check autolink first: `<scheme:uri>` or `<email@domain>` (no whitespace or `<`).
  const autolinkEnd = matchAutolinkEnd(source, ltPos, limit);
  if (autolinkEnd !== -1) return { kind: "autolink", end: autolinkEnd };

  // Inline HTML comment, declaration, CDATA, processing instruction, or open/close tag.
  const next = source.charCodeAt(ltPos + 1);
  if (next === 33 /* ! */) {
    const end = matchHtmlBangEnd(source, ltPos, limit);
    return end !== -1 ? { kind: "html", end } : null;
  }
  if (next === 63 /* ? */) {
    const close = source.indexOf("?>", ltPos + 2);
    return close !== -1 && close + 2 <= limit ? { kind: "html", end: close + 2 } : null;
  }
  if (next === 47 /* / */) {
    const m = INLINE_HTML_CLOSE_TAG_RE.exec(source.slice(ltPos, limit));
    return m ? { kind: "html", end: ltPos + m[0].length } : null;
  }
  if (isAsciiLetterCode(next)) {
    const m = INLINE_HTML_OPEN_TAG_RE.exec(source.slice(ltPos, limit));
    if (m) return { kind: "html", end: ltPos + m[0].length };
  }
  return null;
}

interface ParsedInlineDestination {
  destStart: number;
  destEnd: number;
  title: string | null;
  hasEmptyTitle: boolean;
  end: number;
}

function parseBracketedDestination(
  source: string,
  start: number,
  limit: number,
): { destStart: number; destEnd: number; nextPos: number } | null {
  let p = start + 1;
  const destStart = p;
  while (p < limit) {
    const c = source.charCodeAt(p);
    if (c === 62 /* > */) return { destStart, destEnd: p, nextPos: p + 1 };
    if (c === 10 || c === 13 || c === 60 /* < */) return null;
    if (c === 92 /* \ */ && p + 1 < limit && isAsciiPunctuation(source[p + 1])) {
      p += 2;
      continue;
    }
    p++;
  }
  return null;
}

function parseBareDestination(
  source: string,
  start: number,
  limit: number,
): { destStart: number; destEnd: number; nextPos: number } | null {
  let p = start;
  let parenDepth = 0;
  while (p < limit) {
    const c = source.charCodeAt(p);
    if (c <= 32 || c === 127) break;
    if (c === 92 /* \ */ && p + 1 < limit && isAsciiPunctuation(source[p + 1])) {
      p += 2;
      continue;
    }
    if (c === 40 /* ( */) {
      parenDepth++;
    } else if (c === 41 /* ) */) {
      if (parenDepth === 0) break;
      parenDepth--;
    }
    p++;
  }
  if (parenDepth !== 0) return null;
  return { destStart: start, destEnd: p, nextPos: p };
}

function parseInlineTitle(
  source: string,
  start: number,
  limit: number,
): { title: string | null; hasEmptyTitle: boolean; nextPos: number } | null {
  const quote = source.charCodeAt(start);
  if (quote !== 34 /* " */ && quote !== 39 /* ' */ && quote !== 40 /* ( */) return null;
  const closeQuote = quote === 40 ? 41 : quote;
  const titleStart = start + 1;
  let p = titleStart;
  while (p < limit) {
    const c = source.charCodeAt(p);
    if (c === closeQuote) {
      return {
        title: p === titleStart ? null : decodeMarkdownString(source, titleStart, p),
        hasEmptyTitle: p === titleStart,
        nextPos: p + 1,
      };
    }
    if (quote === 40 && c === 40) return null;
    if (c === 92 /* \ */ && p + 1 < limit && isAsciiPunctuation(source[p + 1])) {
      p += 2;
      continue;
    }
    p++;
  }
  return null;
}

function parseInlineDestinationAndTitle(
  source: string,
  openParenPos: number,
  limit: number,
): ParsedInlineDestination | null {
  let p = openParenPos + 1;
  while (p < limit && isInlineWsCode(source.charCodeAt(p))) p++;
  if (p >= limit) return null;
  if (source.charCodeAt(p) === 41 /* ) */) {
    return { destStart: p, destEnd: p, title: null, hasEmptyTitle: false, end: p + 1 };
  }

  const dest =
    source.charCodeAt(p) === 60 /* < */
      ? parseBracketedDestination(source, p, limit)
      : parseBareDestination(source, p, limit);
  if (!dest) return null;

  p = dest.nextPos;
  const wsStart = p;
  while (p < limit && isInlineWsCode(source.charCodeAt(p))) p++;
  if (p >= limit) return null;
  if (source.charCodeAt(p) === 41 /* ) */) {
    return {
      destStart: dest.destStart,
      destEnd: dest.destEnd,
      title: null,
      hasEmptyTitle: false,
      end: p + 1,
    };
  }
  if (p === wsStart) return null;

  const parsedTitle = parseInlineTitle(source, p, limit);
  if (!parsedTitle) return null;
  p = parsedTitle.nextPos;
  while (p < limit && isInlineWsCode(source.charCodeAt(p))) p++;
  if (p >= limit || source.charCodeAt(p) !== 41 /* ) */) return null;

  return {
    destStart: dest.destStart,
    destEnd: dest.destEnd,
    title: parsedTitle.title,
    hasEmptyTitle: parsedTitle.hasEmptyTitle,
    end: p + 1,
  };
}

function skipHorizontalWs(source: string, from: number, end: number): number {
  let p = from;
  while (p < end && (source.charCodeAt(p) === 32 || source.charCodeAt(p) === 9)) p++;
  return p;
}

function trimTrailingHorizontalWs(source: string, from: number, limit: number): number {
  let end = limit;
  while (end > from && (source.charCodeAt(end - 1) === 32 || source.charCodeAt(end - 1) === 9)) {
    end--;
  }
  return end;
}

function consumeGfmDelimiterCell(source: string, from: number, end: number): number {
  let cursor = skipHorizontalWs(source, from, end);
  if (cursor < end && source.charCodeAt(cursor) === 58 /* : */) cursor++;
  const dashStart = cursor;
  while (cursor < end && source.charCodeAt(cursor) === 45 /* - */) cursor++;
  if (cursor === dashStart) return -1;
  if (cursor < end && source.charCodeAt(cursor) === 58 /* : */) cursor++;
  return skipHorizontalWs(source, cursor, end);
}

/** Count cells in a GFM table delimiter row (returns 0 if invalid or missing `|`). */
function countGfmDelimiterCells(source: string, from: number, limit: number): number {
  let end = trimTrailingHorizontalWs(source, from, limit);
  if (from >= end) return 0;

  let p = from;
  let sawPipe = false;
  if (source.charCodeAt(p) === 124 /* | */) {
    sawPipe = true;
    p++;
  }
  if (end > p && source.charCodeAt(end - 1) === 124 /* | */) {
    sawPipe = true;
    end--;
  }

  let cells = 0;
  let cursor = p;
  while (cursor <= end) {
    cursor = consumeGfmDelimiterCell(source, cursor, end);
    if (cursor === -1) return 0;
    cells++;
    if (cursor === end) break;
    if (source.charCodeAt(cursor) !== 124 /* | */) return 0;
    sawPipe = true;
    cursor++;
    if (cursor === end) return 0;
  }
  return sawPipe ? cells : 0;
}

/** Count cells in a GFM table header row. Returns -1 on ambiguous `\\|` to trigger fallback. */
function countGfmHeaderCells(source: string, from: number, limit: number): number {
  let end = limit;
  while (end > from && (source.charCodeAt(end - 1) === 32 || source.charCodeAt(end - 1) === 9)) {
    end--;
  }
  if (from >= end) return 0;

  let p = from;
  const hasLeadingPipe = source.charCodeAt(p) === 124 /* | */;
  if (hasLeadingPipe) p++;
  if (p === end) return 0;

  if (end > p && source.charCodeAt(end - 1) === 124 /* | */) {
    let bs = 0;
    let k = end - 2;
    while (k >= from && source.charCodeAt(k) === 92) {
      bs++;
      k--;
    }
    if (bs >= 2) return -1;
    if (bs === 0) end--;
  }

  let pipes = 0;
  for (let i = p; i < end; i++) {
    const c = source.charCodeAt(i);
    if (c === 92 /* \ */ && i + 1 < end) {
      if (source.charCodeAt(i + 1) === 92 && i + 2 < end && source.charCodeAt(i + 2) === 124) {
        return -1;
      }
      i++;
      continue;
    }
    if (c === 124 /* | */) pipes++;
  }
  return pipes + 1;
}

function findInlineCodeClose(
  source: string,
  runEnd: number,
  runLen: number,
  limit: number,
): number {
  let search = runEnd;
  while (search < limit) {
    const cand = source.indexOf("`", search);
    if (cand === -1 || cand >= limit) return -1;
    let candEnd = cand + 1;
    while (candEnd < limit && source.charCodeAt(candEnd) === 96) candEnd++;
    if (candEnd - cand === runLen) return cand;
    search = candEnd;
  }
  return -1;
}

function hasBlockTrigger(
  source: string,
  from: number,
  limit: number,
  hasAmp: boolean,
  hasDoublePipe: boolean,
  hasImage: boolean,
  hasWorkspaceLinkHint: boolean,
  inTableCell: boolean,
): boolean {
  if (hasAmp) {
    const idx = source.indexOf("&", from);
    if (idx !== -1 && idx < limit) return true;
  }
  if (hasDoublePipe && !inTableCell) {
    const idx = source.indexOf("||", from);
    if (idx !== -1 && idx + 1 < limit) return true;
  }
  if (hasImage) {
    const idx = source.indexOf("![", from);
    if (idx !== -1 && idx + 1 < limit) return true;
  }
  if (hasWorkspaceLinkHint) {
    const idx = source.indexOf("](", from);
    if (idx !== -1 && idx + 1 < limit) return true;
  }
  return false;
}

function getAtxHeadingContentStart(source: string, from: number, limit: number): number {
  let p = from;
  while (p < limit && source.charCodeAt(p) === 35 /* # */) p++;
  const hashes = p - from;
  if (hashes < 1 || hashes > 6) return -1;
  if (p === limit) return limit;
  const next = source.charCodeAt(p);
  if (next !== 32 && next !== 9) return -1;
  while (p < limit && (source.charCodeAt(p) === 32 || source.charCodeAt(p) === 9)) p++;
  return p;
}

interface FastScanContext {
  source: string;
  len: number;
  hasCR: boolean;
  hasImage: boolean;
  hasDoublePipe: boolean;
  hasAmp: boolean;
  hasTableHint: boolean;
  hasRefDefHint: boolean;
  hasLt: boolean;
  workspacePrefix: string;
  hasWorkspaceLinkHint: boolean;
  supportsSvg: boolean | undefined;
  mathRanges: readonly MathRange[];
  mathCursor: number;
  images: MarkdownImage[];
  edits: MarkdownSourceEdit[];
}

interface FastFenceState {
  active: boolean;
  char: "`" | "~";
  len: number;
  quoteDepth: number;
  listMinIndent: number;
  maxCloseIndent: number;
}

interface FastParagraphState {
  start: number;
  end: number;
  lineCount: number;
  quoteDepth: number;
  listDepth: number;
  quotedLines: { start: number; end: number }[];
}

function isInFastScanMath(ctx: FastScanContext, offset: number): boolean {
  const { mathRanges } = ctx;
  if (mathRanges.length === 0) return false;
  if (ctx.mathCursor < mathRanges.length) {
    const range = mathRanges[ctx.mathCursor];
    if (offset >= range.start) {
      if (offset < range.end) return true;
      while (ctx.mathCursor < mathRanges.length && offset >= mathRanges[ctx.mathCursor].end) {
        ctx.mathCursor++;
      }
      return ctx.mathCursor < mathRanges.length && offset >= mathRanges[ctx.mathCursor].start;
    }
    if (ctx.mathCursor === 0 || offset >= mathRanges[ctx.mathCursor - 1].end) {
      return false;
    }
  } else if (offset >= mathRanges[mathRanges.length - 1].end) {
    return false;
  }
  return isOffsetInRanges(offset, mathRanges);
}

function emitTableRowDoublePipes(ctx: FastScanContext, start: number, end: number): void {
  if (!ctx.hasDoublePipe) return;
  const { source } = ctx;
  let search = start;
  while (search + 1 < end) {
    const hit = source.indexOf("||", search);
    if (hit === -1 || hit + 1 >= end) break;
    if ((hit === start || source.charCodeAt(hit - 1) !== 92) && !isInFastScanMath(ctx, hit)) {
      ctx.edits.push({ start: hit + 1, end: hit + 1, text: " " });
    }
    search = hit + 1;
  }
}

function skipInlineCodeSpan(source: string, pos: number, blockEnd: number): number {
  let runEnd = pos + 1;
  while (runEnd < blockEnd && source.charCodeAt(runEnd) === 96) runEnd++;
  const runLen = runEnd - pos;
  const closePos = findInlineCodeClose(source, runEnd, runLen, blockEnd);
  return closePos === -1 ? runEnd : closePos + runLen;
}

function emitDecodedEntityEdit(ctx: FastScanContext, start: number, end: number): void {
  if (isInFastScanMath(ctx, start)) return;
  ctx.edits.push({
    start,
    end,
    text: decodeString(ctx.source.slice(start, end)).replace(ESCAPE_MD_PUNCT_RE, "\\$&"),
  });
}

function scanAutolinkInner(
  ctx: FastScanContext,
  innerStart: number,
  innerEnd: number,
  inTableCell: boolean,
): void {
  const { source, hasAmp } = ctx;
  const checkDoublePipe = ctx.hasDoublePipe && !inTableCell;
  if (!hasAmp && !checkDoublePipe) return;

  let q = innerStart;
  while (q < innerEnd) {
    const ic = source.charCodeAt(q);
    const unescaped = q === innerStart || source.charCodeAt(q - 1) !== 92;
    if (hasAmp && ic === 38 && unescaped) {
      const entEnd = matchEntityEnd(source, q, innerEnd);
      if (entEnd !== -1) {
        emitDecodedEntityEdit(ctx, q, entEnd);
        q = entEnd;
        continue;
      }
    } else if (
      checkDoublePipe &&
      ic === 124 &&
      unescaped &&
      q + 1 < innerEnd &&
      source.charCodeAt(q + 1) === 124
    ) {
      if (!isInFastScanMath(ctx, q)) {
        ctx.edits.push({ start: q, end: q + 2, text: "\\|\\|" });
      }
      q += 2;
      continue;
    }
    q++;
  }
}

function scanInlineLt(
  ctx: FastScanContext,
  pos: number,
  blockEnd: number,
  inTableCell: boolean,
): number {
  const tag = matchAutolinkOrHtml(ctx.source, pos, blockEnd);
  if (!tag) return pos + 1;
  if (tag.kind === "autolink") {
    // In mdast, autolinks contain a `text` child spanning inside `<...>`.
    scanAutolinkInner(ctx, pos + 1, tag.end - 1, inTableCell);
  }
  return tag.end;
}

function isComplexImageAltChar(code: number): boolean {
  return (
    code === 91 /* [ */ ||
    code === 92 /* \ */ ||
    code === 96 /* ` */ ||
    code === 42 /* * */ ||
    code === 95 /* _ */ ||
    code === 60 /* < */ ||
    code === 38 /* & */
  );
}

function findSimpleImageAltEnd(source: string, start: number, limit: number): number {
  let altEnd = start;
  while (altEnd < limit) {
    const ac = source.charCodeAt(altEnd);
    if (ac === 93 /* ] */) return altEnd;
    if (isComplexImageAltChar(ac)) return -1;
    altEnd++;
  }
  return limit;
}

function scanInlineImage(
  ctx: FastScanContext,
  pos: number,
  blockEnd: number,
  isMultiLineParagraph: boolean,
): number {
  const { source } = ctx;
  if (pos + 1 >= blockEnd || source.charCodeAt(pos + 1) !== 91 /* [ */) return pos + 1;
  // Standalone images in multi-line paragraphs trigger splitStandaloneImages (and potential
  // overlap semantics); delegate those rare cases to fromMarkdown.
  if (isMultiLineParagraph) return -1;

  const altEnd = findSimpleImageAltEnd(source, pos + 2, blockEnd);
  if (altEnd === -1) return -1;
  if (altEnd >= blockEnd) return pos + 2;

  const afterBracket = altEnd + 1;
  if (afterBracket >= blockEnd || source.charCodeAt(afterBracket) !== 40 /* ( */) {
    // Potential imageReference (`![alt][id]` or `![alt]`) when definitions may exist.
    return ctx.hasRefDefHint ? -1 : pos + 2;
  }

  const parsed = parseInlineDestinationAndTitle(source, afterBracket, blockEnd);
  if (!parsed) return pos + 2;

  if (!isInFastScanMath(ctx, pos)) {
    const url = decodeMarkdownString(source, parsed.destStart, parsed.destEnd);
    const alt = source.slice(pos + 2, altEnd);
    if (ctx.supportsSvg === false && SVG_IMAGE_URL_RE.test(url)) {
      ctx.edits.push({ start: pos, end: parsed.end, text: escapeMarkdownText(alt) });
    } else {
      ctx.images.push({
        source: url,
        alt,
        title: parsed.title,
        start: pos,
        end: parsed.end,
      });
    }
  }
  return parsed.end;
}

function findLinkLabelEnd(
  source: string,
  openBracketPos: number,
  blockEnd: number,
): { closePos: number; hasNestedNonImageBracket: boolean } | null {
  let scan = openBracketPos + 1;
  let bracketDepth = 1;
  let hasNestedNonImageBracket = false;
  while (scan < blockEnd && bracketDepth > 0) {
    const sc = source.charCodeAt(scan);
    if (sc === 92 /* \ */) {
      scan += scan + 1 < blockEnd && isAsciiPunctuation(source[scan + 1]) ? 2 : 1;
      continue;
    }
    if (sc === 96 /* ` */) {
      scan = skipInlineCodeSpan(source, scan, blockEnd);
      continue;
    }
    if (sc === 60 /* < */) {
      const tag = matchAutolinkOrHtml(source, scan, blockEnd);
      if (tag) {
        scan = tag.end;
        continue;
      }
    }
    if (sc === 91 /* [ */) {
      if (scan === openBracketPos + 1 || source.charCodeAt(scan - 1) !== 33 /* ! */) {
        hasNestedNonImageBracket = true;
      }
      bracketDepth++;
    } else if (sc === 93 /* ] */) {
      bracketDepth--;
      if (bracketDepth === 0) return { closePos: scan, hasNestedNonImageBracket };
    }
    scan++;
  }
  return null;
}

function scanInlineLink(
  ctx: FastScanContext,
  pos: number,
  blockEnd: number,
  inTableCell: boolean,
  isMultiLineParagraph: boolean,
): number {
  const { source } = ctx;
  const label = findLinkLabelEnd(source, pos, blockEnd);
  if (!label || label.closePos + 1 >= blockEnd || source.charCodeAt(label.closePos + 1) !== 40) {
    return pos + 1;
  }
  if (label.hasNestedNonImageBracket) return -1;

  const parsed = parseInlineDestinationAndTitle(source, label.closePos + 1, blockEnd);
  if (!parsed) return pos + 1;

  const linkInMath = isInFastScanMath(ctx, pos);
  if (!scanInlineRange(ctx, pos + 1, label.closePos, inTableCell, isMultiLineParagraph)) {
    return -1;
  }
  if (ctx.hasWorkspaceLinkHint && !linkInMath && parsed.title === null && !parsed.hasEmptyTitle) {
    const url = decodeMarkdownString(source, parsed.destStart, parsed.destEnd);
    if (url.startsWith(ctx.workspacePrefix)) {
      const hover = url.slice(ctx.workspacePrefix.length);
      ctx.edits.push({
        start: parsed.end - 1,
        end: parsed.end - 1,
        text: ` ${JSON.stringify(hover)}`,
      });
    }
  }
  return parsed.end;
}

function scanInlineEntity(
  ctx: FastScanContext,
  pos: number,
  blockStart: number,
  blockEnd: number,
): number {
  if (pos !== blockStart && ctx.source.charCodeAt(pos - 1) === 92) return pos + 1;
  const entEnd = matchEntityEnd(ctx.source, pos, blockEnd);
  if (entEnd === -1) return pos + 1;
  emitDecodedEntityEdit(ctx, pos, entEnd);
  return entEnd;
}

function scanInlineDoublePipe(
  ctx: FastScanContext,
  pos: number,
  blockStart: number,
  blockEnd: number,
): number {
  if (pos + 1 >= blockEnd || ctx.source.charCodeAt(pos + 1) !== 124) return pos + 1;
  if (pos !== blockStart && ctx.source.charCodeAt(pos - 1) === 92) return pos + 1;
  if (!isInFastScanMath(ctx, pos)) {
    ctx.edits.push({ start: pos, end: pos + 2, text: "\\|\\|" });
  }
  return pos + 2;
}

function scanInlineRange(
  ctx: FastScanContext,
  blockStart: number,
  blockEnd: number,
  inTableCell: boolean,
  isMultiLineParagraph: boolean,
): boolean {
  const { source } = ctx;
  if (
    !hasBlockTrigger(
      source,
      blockStart,
      blockEnd,
      ctx.hasAmp,
      ctx.hasDoublePipe,
      ctx.hasImage,
      ctx.hasWorkspaceLinkHint,
      inTableCell,
    )
  ) {
    return true;
  }

  let pos = blockStart;
  while (pos < blockEnd) {
    const code = source.charCodeAt(pos);
    // Backslash escape: skip `\` + ASCII punctuation.
    if (code === 92 /* \ */) {
      pos += pos + 1 < blockEnd && isAsciiPunctuation(source[pos + 1]) ? 2 : 1;
      continue;
    }
    // Inline code span: skip completely so entities/spoilers/links/images inside are untouched.
    if (code === 96 /* ` */) {
      pos = skipInlineCodeSpan(source, pos, blockEnd);
      continue;
    }
    // Autolink or inline HTML.
    if (code === 60 /* < */) {
      pos = scanInlineLt(ctx, pos, blockEnd, inTableCell);
      continue;
    }
    // Inline image `![alt](dest "title")`.
    if (code === 33 /* ! */ && ctx.hasImage) {
      pos = scanInlineImage(ctx, pos, blockEnd, isMultiLineParagraph);
      if (pos === -1) return false;
      continue;
    }
    // Inline link `[label](dest "title")`.
    // Always parsed when `[` is seen in a triggered block so `&` / `||` in destinations are skipped.
    if (code === 91 /* [ */) {
      pos = scanInlineLink(ctx, pos, blockEnd, inTableCell, isMultiLineParagraph);
      if (pos === -1) return false;
      continue;
    }
    // HTML character entity `&...;` in text.
    if (code === 38 /* & */ && ctx.hasAmp) {
      pos = scanInlineEntity(ctx, pos, blockStart, blockEnd);
      continue;
    }
    // Spoiler delimiter `||` in non-table text.
    if (code === 124 /* | */ && ctx.hasDoublePipe && !inTableCell) {
      pos = scanInlineDoublePipe(ctx, pos, blockStart, blockEnd);
      continue;
    }
    pos++;
  }
  return true;
}

function trimTableRowBounds(
  source: string,
  rowStart: number,
  rowEnd: number,
): { start: number; end: number } | null {
  let end = trimTrailingHorizontalWs(source, rowStart, rowEnd);
  let start = rowStart;
  if (start < end && source.charCodeAt(start) === 124 /* | */) start++;
  if (end > start && source.charCodeAt(end - 1) === 124 /* | */) {
    let bs = 0;
    let k = end - 2;
    while (k >= rowStart && source.charCodeAt(k) === 92) {
      bs++;
      k--;
    }
    if (bs >= 2) return null;
    if (bs === 0) end--;
  }
  return { start, end };
}

function scanTableRowCells(ctx: FastScanContext, rowStart: number, rowEnd: number): boolean {
  emitTableRowDoublePipes(ctx, rowStart, rowEnd);
  if (!ctx.hasAmp && !ctx.hasImage && !ctx.hasWorkspaceLinkHint) return true;

  const bounds = trimTableRowBounds(ctx.source, rowStart, rowEnd);
  if (!bounds) return false;

  const { source } = ctx;
  let cellStart = bounds.start;
  for (let i = bounds.start; i < bounds.end; i++) {
    const c = source.charCodeAt(i);
    if (c === 92 /* \ */ && i + 1 < bounds.end) {
      if (
        source.charCodeAt(i + 1) === 92 &&
        i + 2 < bounds.end &&
        source.charCodeAt(i + 2) === 124
      ) {
        return false;
      }
      i++;
      continue;
    }
    if (c === 124 /* | */) {
      if (!scanInlineRange(ctx, cellStart, i, true, false)) return false;
      cellStart = i + 1;
    }
  }
  return !(cellStart < bounds.end && !scanInlineRange(ctx, cellStart, bounds.end, true, false));
}

function hasCrossLineInlineStarter(source: string, start: number, end: number): boolean {
  const tick = source.indexOf("`", start);
  if (tick !== -1 && tick < end) return true;
  const bracket = source.indexOf("[", start);
  if (bracket !== -1 && bracket < end) return true;
  const lt = source.indexOf("<", start);
  return lt !== -1 && lt < end;
}

function scanQuotedParagraphLines(ctx: FastScanContext, para: FastParagraphState): boolean {
  const { quotedLines } = para;
  if (quotedLines.length === 1) {
    return scanInlineRange(ctx, quotedLines[0].start, quotedLines[0].end, false, false);
  }
  // Multi-line blockquote paragraph: bail out if any line could have a cross-line inline span
  // or a standalone image; otherwise scan each line's content directly.
  for (let i = 0; i < quotedLines.length; i++) {
    const line = quotedLines[i];
    if (
      !hasBlockTrigger(
        ctx.source,
        line.start,
        line.end,
        ctx.hasAmp,
        ctx.hasDoublePipe,
        ctx.hasImage,
        ctx.hasWorkspaceLinkHint,
        false,
      )
    ) {
      continue;
    }
    if (hasCrossLineInlineStarter(ctx.source, line.start, line.end)) return false;
    if (!scanInlineRange(ctx, line.start, line.end, false, true)) return false;
  }
  return true;
}

function flushParagraphState(ctx: FastScanContext, para: FastParagraphState): boolean {
  if (para.start === -1) return true;
  const ok =
    para.quoteDepth === 0
      ? scanInlineRange(ctx, para.start, para.end, false, para.lineCount > 1)
      : scanQuotedParagraphLines(ctx, para);
  para.start = -1;
  para.end = -1;
  para.lineCount = 0;
  para.quotedLines.length = 0;
  return ok;
}

function stepFenceLine(
  source: string,
  lineStart: number,
  contentEnd: number,
  fence: FastFenceState,
): boolean {
  const exit = checkFenceContainerExit(
    source,
    lineStart,
    contentEnd,
    fence.quoteDepth,
    fence.listMinIndent,
  );
  if (exit.exited) {
    fence.active = false;
    return false;
  }
  if (
    exit.quoteDepth === fence.quoteDepth &&
    isClosingFenceAt(
      source,
      exit.afterQuotes,
      contentEnd,
      fence.maxCloseIndent,
      fence.char,
      fence.len,
    )
  ) {
    fence.active = false;
  }
  return true;
}

function peelLineListMarkers(
  source: string,
  afterQuotes: number,
  contentEnd: number,
  containerIndent: number,
  wasInParagraph: boolean,
): { trimmedOffset: number; peeledList: boolean } {
  let cursor = afterQuotes;
  let peeledList = false;
  const firstNonWs = measureIndentAt(source, cursor, contentEnd);
  if (firstNonWs.offset < contentEnd) {
    const fc = source.charCodeAt(firstNonWs.offset);
    if (fc === 45 || fc === 42 || fc === 43 || (fc >= 48 && fc <= 57)) {
      let m = matchListMarkerAt(source, cursor, contentEnd, containerIndent + 3, {
        allowEmpty: !wasInParagraph,
        disallowOrderedNonOne: wasInParagraph,
      });
      while (m) {
        peeledList = true;
        cursor = m.markerEnd;
        m = matchListMarkerAt(source, cursor, contentEnd, 3, { allowEmpty: true });
      }
    }
  }
  const { offset: trimmedOffset } = measureIndentAt(source, cursor, contentEnd);
  return { trimmedOffset, peeledList };
}

function isUnsupportedTextLine(
  ctx: FastScanContext,
  trimmedOffset: number,
  contentEnd: number,
  peeledList: boolean,
  listDepth: number,
  wasInParagraph: boolean,
): boolean {
  if (trimmedOffset >= contentEnd) return false;
  const firstCode = ctx.source.charCodeAt(trimmedOffset);
  // Bail out on blockquotes nested inside list items (e.g. `- > ...`), HTML blocks, or link reference definitions.
  if ((peeledList || listDepth > 0) && firstCode === 62 /* > */) return true;
  if (ctx.hasLt && isPotentialHtmlBlockStart(ctx.source, trimmedOffset, contentEnd)) return true;
  if (ctx.hasRefDefHint && (!wasInParagraph || peeledList) && firstCode === 91 /* [ */) return true;
  return false;
}

function isTableBodyInterrupted(
  source: string,
  bodyBqOffset: number,
  bodyIndentOffset: number,
  contentEnd: number,
  containerIndent: number,
): boolean {
  const firstCode = source.charCodeAt(bodyIndentOffset);
  if (
    firstCode === 35 /* # */ &&
    getAtxHeadingContentStart(source, bodyIndentOffset, contentEnd) !== -1
  ) {
    return true;
  }
  if (
    (firstCode === 45 || firstCode === 42 || firstCode === 95) &&
    isThematicBreakRange(source, bodyIndentOffset, contentEnd)
  ) {
    return true;
  }
  if (firstCode === 96 || firstCode === 126) {
    let fEnd = bodyIndentOffset;
    while (fEnd < contentEnd && source.charCodeAt(fEnd) === firstCode) fEnd++;
    if (fEnd - bodyIndentOffset >= 3) return true;
  }
  if (firstCode === 60 /* < */ && isPotentialHtmlBlockStart(source, bodyIndentOffset, contentEnd)) {
    return true;
  }
  if (
    (firstCode === 45 ||
      firstCode === 42 ||
      firstCode === 43 ||
      (firstCode >= 48 && firstCode <= 57)) &&
    matchListMarkerAt(source, bodyBqOffset, contentEnd, containerIndent + 3, {
      allowEmpty: false,
      disallowOrderedNonOne: true,
    }) !== null
  ) {
    return true;
  }
  return false;
}

function scanGfmTableBody(
  ctx: FastScanContext,
  bodyStart: number,
  quoteDepth: number,
  containerIndent: number,
): number {
  const { source, len, hasCR } = ctx;
  let bodyLineStart = bodyStart;
  while (bodyLineStart < len) {
    const bodyEndInfo = findLineEnd(source, bodyLineStart, hasCR);
    const bodyBq = stripBlockquotesAt(source, bodyLineStart, bodyEndInfo.contentEnd);
    if (bodyBq.quoteDepth !== quoteDepth) break;
    if (isBlankRange(source, bodyBq.offset, bodyEndInfo.contentEnd)) break;

    const bodyIndent = measureIndentAt(source, bodyBq.offset, bodyEndInfo.contentEnd);
    const bodyRel = bodyIndent.spaces - containerIndent;
    if (bodyRel < 0 || bodyRel >= 4) break;
    if (
      isTableBodyInterrupted(
        source,
        bodyBq.offset,
        bodyIndent.offset,
        bodyEndInfo.contentEnd,
        containerIndent,
      )
    ) {
      break;
    }
    if (!scanTableRowCells(ctx, bodyIndent.offset, bodyEndInfo.contentEnd)) return -1;
    bodyLineStart = bodyEndInfo.nextLineStart;
  }
  return bodyLineStart;
}

function tryScanGfmTable(
  ctx: FastScanContext,
  para: FastParagraphState,
  listDepth: number,
  lineStart: number,
  trimmedOffset: number,
  contentEnd: number,
  nextLineStart: number,
  quoteDepth: number,
  containerIndent: number,
  peeledList: boolean,
): { matched: false } | { matched: true; nextLineStart: number } | { matched: true; bail: true } {
  const { source, hasCR } = ctx;
  const nextEndInfo = findLineEnd(source, nextLineStart, hasCR);
  const nextBq = stripBlockquotesAt(source, nextLineStart, nextEndInfo.contentEnd);
  if (nextBq.quoteDepth !== quoteDepth) return { matched: false };

  const nextIndent = measureIndentAt(source, nextBq.offset, nextEndInfo.contentEnd);
  const relIndent = nextIndent.spaces - containerIndent;
  if (nextIndent.offset >= nextEndInfo.contentEnd || relIndent < 0 || relIndent > 3) {
    return { matched: false };
  }

  const delimCells = countGfmDelimiterCells(source, nextIndent.offset, nextEndInfo.contentEnd);
  if (delimCells <= 0) return { matched: false };

  const headerCells = countGfmHeaderCells(source, trimmedOffset, contentEnd);
  if (headerCells === -1) return { matched: true, bail: true };
  if (headerCells !== delimCells) return { matched: false };

  // Confirmed GFM table! Flush any preceding paragraph first.
  const hadSameContainerPara =
    para.start !== -1 &&
    !peeledList &&
    para.quoteDepth === quoteDepth &&
    para.listDepth === listDepth;
  if (!flushParagraphState(ctx, para)) return { matched: true, bail: true };

  if (hadSameContainerPara) {
    const newline = source.slice(lineStart - 2, lineStart).replace(/[^\r\n]/g, "");
    const blank = source.slice(lineStart, trimmedOffset).replace(/[^>]/g, " ").trimEnd();
    const boundary = lineStart - newline.length;
    ctx.edits.push({ start: boundary, end: lineStart, text: `${newline}${blank}${newline}` });
  }

  // Scan header row, then advance past delimiter row and scan body rows.
  if (!scanTableRowCells(ctx, trimmedOffset, contentEnd)) return { matched: true, bail: true };
  const afterTable = scanGfmTableBody(ctx, nextEndInfo.nextLineStart, quoteDepth, containerIndent);
  if (afterTable === -1) return { matched: true, bail: true };
  return { matched: true, nextLineStart: afterTable };
}

function appendParagraphLine(
  ctx: FastScanContext,
  para: FastParagraphState,
  trimmedOffset: number,
  contentEnd: number,
  quoteDepth: number,
  listDepth: number,
  sameParagraph: boolean,
): boolean {
  if (!sameParagraph) {
    if (!flushParagraphState(ctx, para)) return false;
    para.start = trimmedOffset;
    para.end = contentEnd;
    para.lineCount = 1;
    para.quoteDepth = quoteDepth;
    para.listDepth = listDepth;
    if (quoteDepth > 0) para.quotedLines.push({ start: trimmedOffset, end: contentEnd });
    return true;
  }
  para.end = contentEnd;
  para.lineCount++;
  if (para.quoteDepth > 0) para.quotedLines.push({ start: trimmedOffset, end: contentEnd });
  return true;
}

function createFastScanContext(
  source: string,
  mathRanges: readonly MathRange[],
  workspaceRoot: string | undefined,
  supportsSvg: boolean | undefined,
): FastScanContext {
  const hasAmp = source.includes("&");
  const workspacePrefix = workspaceRoot ? `${workspaceRoot}/` : "";
  return {
    source,
    len: source.length,
    hasCR: source.includes("\r"),
    hasImage: source.includes("!["),
    hasDoublePipe: source.includes("||"),
    hasAmp,
    hasTableHint: source.includes("|") && source.includes("-"),
    hasRefDefHint: source.includes("]:"),
    hasLt: source.includes("<"),
    workspacePrefix,
    hasWorkspaceLinkHint:
      Boolean(workspacePrefix) &&
      source.includes("](") &&
      (source.includes(workspacePrefix) || source.includes("\\") || hasAmp),
    supportsSvg,
    mathRanges,
    mathCursor: 0,
    images: [],
    edits: [],
  };
}

function scanNonParagraphTextLine(
  ctx: FastScanContext,
  para: FastParagraphState,
  trimmedOffset: number,
  contentEnd: number,
): boolean {
  if (!flushParagraphState(ctx, para)) return false;
  if (trimmedOffset < contentEnd && ctx.source.charCodeAt(trimmedOffset) === 35 /* # */) {
    const headingStart = getAtxHeadingContentStart(ctx.source, trimmedOffset, contentEnd);
    if (
      headingStart !== -1 &&
      headingStart < contentEnd &&
      !scanInlineRange(ctx, headingStart, contentEnd, false, false)
    ) {
      return false;
    }
  }
  return true;
}

function processFastTextLine(
  ctx: FastScanContext,
  para: FastParagraphState,
  blockState: ReturnType<typeof createBlockScanState>,
  line: { afterQuotes: number; quoteDepth: number; containerIndent: number },
  lineStart: number,
  contentEnd: number,
  nextLineStart: number,
  wasInParagraph: boolean,
  prevQuoteDepth: number,
  prevListDepth: number,
): number {
  const { trimmedOffset, peeledList } = peelLineListMarkers(
    ctx.source,
    line.afterQuotes,
    contentEnd,
    line.containerIndent,
    wasInParagraph,
  );
  const listDepth = blockState.listIndents.length;
  if (
    isUnsupportedTextLine(ctx, trimmedOffset, contentEnd, peeledList, listDepth, wasInParagraph)
  ) {
    return -1;
  }

  // Check for ATX heading / thematic break / setext underline (`!blockState.inParagraph`).
  if (!blockState.inParagraph) {
    return scanNonParagraphTextLine(ctx, para, trimmedOffset, contentEnd) ? nextLineStart : -1;
  }

  // Check for GFM table starting on this line (peek at next line for delimiter row).
  if (ctx.hasTableHint && nextLineStart < ctx.len) {
    const table = tryScanGfmTable(
      ctx,
      para,
      listDepth,
      lineStart,
      trimmedOffset,
      contentEnd,
      nextLineStart,
      line.quoteDepth,
      line.containerIndent,
      peeledList,
    );
    if (table.matched) {
      if ("bail" in table) return -1;
      blockState.inParagraph = false;
      return table.nextLineStart;
    }
  }

  // Normal paragraph line: start a new paragraph if container changed or a list marker was peeled.
  const sameParagraph =
    para.start !== -1 &&
    !peeledList &&
    line.quoteDepth === prevQuoteDepth &&
    listDepth === prevListDepth;
  const ok = appendParagraphLine(
    ctx,
    para,
    trimmedOffset,
    contentEnd,
    line.quoteDepth,
    listDepth,
    sameParagraph,
  );
  return ok ? nextLineStart : -1;
}

/**
 * Fast O(N) linear scanner for `prepareMarkdownSource` (non-`httpsOnly` mode).
 * Eliminates `fromMarkdown` on the common path (workspace links, `&` entities, `||` spoilers,
 * inline images, GFM tables, headings, lists, blockquotes, code fences, and math).
 * Returns `null` on exotic CommonMark constructs so the caller falls back to `fromMarkdown`.
 */
function scanMarkdownSourceFast(
  source: string,
  mathRanges: readonly MathRange[],
  workspaceRoot: string | undefined,
  supportsSvg: boolean | undefined,
): { images: MarkdownImage[]; edits: MarkdownSourceEdit[] } | null {
  const ctx = createFastScanContext(source, mathRanges, workspaceRoot, supportsSvg);
  const blockState = createBlockScanState();
  const fence: FastFenceState = {
    active: false,
    char: "`",
    len: 0,
    quoteDepth: 0,
    listMinIndent: 0,
    maxCloseIndent: 3,
  };
  const para: FastParagraphState = {
    start: -1,
    end: -1,
    lineCount: 0,
    quoteDepth: 0,
    listDepth: 0,
    quotedLines: [],
  };

  let lineStart = 0;
  while (lineStart < ctx.len) {
    const { contentEnd, nextLineStart } = findLineEnd(source, lineStart, ctx.hasCR);

    if (fence.active && stepFenceLine(source, lineStart, contentEnd, fence)) {
      lineStart = nextLineStart;
      continue;
    }

    const wasInParagraph = blockState.inParagraph;
    const prevQuoteDepth = blockState.prevQuoteDepth;
    const prevListDepth = blockState.listIndents.length;
    const line = classifyBlockLine(blockState, source, lineStart, contentEnd);

    if (line.kind === "blank" || line.kind === "indented-code") {
      if (!flushParagraphState(ctx, para)) return null;
      lineStart = nextLineStart;
      continue;
    }

    if (line.kind === "fence") {
      if (!flushParagraphState(ctx, para)) return null;
      fence.active = true;
      fence.char = line.char;
      fence.len = line.length;
      fence.quoteDepth = line.quoteDepth;
      fence.listMinIndent = line.listMinIndent;
      fence.maxCloseIndent = line.maxCloseIndent;
      lineStart = nextLineStart;
      continue;
    }

    lineStart = processFastTextLine(
      ctx,
      para,
      blockState,
      line,
      lineStart,
      contentEnd,
      nextLineStart,
      wasInParagraph,
      prevQuoteDepth,
      prevListDepth,
    );
    if (lineStart === -1) return null;
  }

  if (!flushParagraphState(ctx, para)) return null;
  return { images: ctx.images, edits: ctx.edits };
}

function buildPreparedMarkdownResult<T extends object>(
  source: string,
  images: MarkdownImage[],
  edits: MarkdownSourceEdit[],
  metadata: T,
) {
  return {
    images,
    ...metadata,
    render(
      urls: ReadonlyMap<string, string> = new Map(),
      unavailableImages: ReadonlySet<string> = new Set(),
      pendingImages: ReadonlySet<string> = new Set(),
    ) {
      let replacements: MarkdownSourceEdit[] | null = null;
      for (const image of images) {
        const unavailable = unavailableImages.has(image.source);
        const pending = pendingImages.has(image.source);
        if (!unavailable && !pending && /^(https?:|data:|blob:)/i.test(image.source)) continue;
        let url = unavailable ? undefined : urls.get(image.source);
        if (pending && !unavailable) url = PENDING_MARKDOWN_IMAGE;
        replacements ??= edits.slice();
        replacements.push({
          start: image.start,
          end: image.end,
          text: url
            ? `![${image.alt.replace(/[[\]\\]/g, "\\$&")}](<${url}>${image.title ? ` ${JSON.stringify(image.title)}` : ""})`
            : escapeMarkdownText(image.alt),
        });
      }
      return applyMarkdownEdits(source, replacements ?? edits);
    },
  };
}

/** Preserve source spelling; adapt workspace images, spoiler delimiters, and entity text. */
export function prepareMarkdownSource(
  source: string,
  workspaceRoot?: string,
  options: {
    supportsSvg?: boolean;
    commandNames?: ReadonlySet<string>;
    /** Regex source for forge references such as `#12`; see `@/git/forge-shorthand`. */
    forgeReferencePattern?: string;
    /**
     * Allowed link and image destinations:
     * - `"host"` (default): host/workspace file links, host images, and web URLs.
     * - `"https"`: absolute `https://` links and images only (the registry overview contract);
     *   nothing is recognized as a local file path.
     */
    destinations?: MarkdownDestinations;
  } = {},
) {
  source = normalizeMarkdownHtml(source);
  const { source: adaptedSource, mathRanges } = adaptMarkdownMath(source);
  source = adaptedSource;
  const images: MarkdownImage[] = [];
  const httpsOnly = options.destinations === "https";
  const metadata = httpsOnly
    ? {
        linkRecognition: {
          text: httpsTextPattern(options.forgeReferencePattern),
          inlineCode: HTTPS_INLINE_CODE_PATTERN,
        },
        linkSource: markdownLinkSource,
      }
    : linkMetadata(
        collectInlineCodePaths(source, workspaceRoot, options.commandNames),
        options.forgeReferencePattern,
      );
  if (
    !source.includes("![") &&
    !source.includes("||") &&
    !source.includes("&") &&
    // Match content, header, and delimiter lines; quote-only lines count as blank.
    !(source.includes("|") && source.includes("-") && TABLE_HEADER_GAP_RE.test(source)) &&
    !(!httpsOnly && mayLinkIntoWorkspace(source, workspaceRoot)) &&
    !(
      httpsOnly &&
      (source.includes("]") || (source.includes("<") && HTTPS_UNSAFE_AUTOLINK_RE.test(source)))
    )
  ) {
    return { images, ...metadata, render: () => source };
  }

  if (!httpsOnly) {
    // Let the tree-based path group adjacent CR/LF entities and identify table cells.
    const hasEncodedLineBreak = /&(?:#0*(?:10|13)|#[xX]0*[aAdD]|NewLine);/.test(source);
    const fast = hasEncodedLineBreak
      ? null
      : scanMarkdownSourceFast(source, mathRanges, workspaceRoot, options.supportsSvg);
    if (fast !== null) {
      return buildPreparedMarkdownResult(source, fast.images, fast.edits, metadata);
    }
  }

  let tree: Root | undefined;
  const getTree = () =>
    (tree ??= fromMarkdown(source, {
      extensions: [gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    }));
  const edits: MarkdownSourceEdit[] = [];

  let mathCursor = 0;
  function isInMath(offset: number): boolean {
    if (mathRanges.length === 0) return false;
    if (mathCursor < mathRanges.length) {
      const range = mathRanges[mathCursor];
      if (offset >= range.start) {
        if (offset < range.end) return true;
        while (mathCursor < mathRanges.length && offset >= mathRanges[mathCursor].end) {
          mathCursor++;
        }
        return mathCursor < mathRanges.length && offset >= mathRanges[mathCursor].start;
      }
      if (mathCursor === 0 || offset >= mathRanges[mathCursor - 1].end) {
        return false;
      }
    } else if (offset >= mathRanges[mathRanges.length - 1].end) {
      return false;
    }
    return isOffsetInRanges(offset, mathRanges);
  }

  const definitions = new Map<string, { url: string; title?: string | null }>();
  function definitionsIn(node: Nodes) {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node);
    if ("children" in node) node.children.forEach(definitionsIn);
  }
  definitionsIn(getTree());
  function collectImage(
    node: Extract<Nodes, { type: "image" | "imageReference" }>,
    start: number,
    end: number,
  ) {
    const target = node.type === "image" ? node : definitions.get(node.identifier);
    if (
      (httpsOnly && !pluginOverviewUrl(target?.url)) ||
      (target &&
        options.supportsSvg === false &&
        /(?:\.svg(?:[?#]|$)|^data:image\/svg\+xml)/i.test(target.url))
    ) {
      edits.push({ start, end, text: escapeMarkdownText(node.alt ?? "") });
      return;
    }
    if (target)
      images.push({
        source: target.url,
        alt: node.alt ?? "",
        title: target.title ?? null,
        start,
        end,
      });
  }
  // Line boundaries already turned into paragraph breaks, by offset of their newline.
  const splitBoundaries = new Set<number>();
  function isImageLike(node: PhrasingContent): boolean {
    if (node.type === "image" || node.type === "imageReference") return true;
    return (
      (node.type === "link" || node.type === "linkReference") &&
      node.children.length === 1 &&
      isImageLike(node.children[0])
    );
  }
  // An image alone on its line becomes its own paragraph, so every platform renders
  // it as a block. The library only treats sole-child paragraph images as blocks;
  // with hardSoftBreaks every newline is a break node, which made these inline.
  function splitStandaloneImages(paragraph: Paragraph, start: number, end: number) {
    for (const child of paragraph.children) {
      const childStart = child.position?.start.offset;
      const childEnd = child.position?.end.offset;
      if (childStart === undefined || childEnd === undefined || !isImageLike(child)) continue;
      const lineStart = source.lastIndexOf("\n", childStart - 1) + 1;
      const newline = source.indexOf("\n", childEnd);
      const lineEnd = newline === -1 ? source.length : newline;
      const prefix = source.slice(lineStart, childStart);
      const suffix = source.slice(childEnd, lineEnd);
      const aloneBefore = childStart === start || /^[\s>]*$/.test(prefix);
      const aloneAfter = /^\s*\\?$/.test(suffix);
      if (!aloneBefore || !aloneAfter) continue;
      // Continuation lines inside quotes and lists keep their quote markers on the blank line.
      const blank = prefix.replace(/[^>]/g, " ").trimEnd();
      const split = (boundary: number) => {
        if (splitBoundaries.has(boundary)) return;
        splitBoundaries.add(boundary);
        // A trailing backslash was a hard break; at a paragraph end it would render literally.
        const cut = source[boundary - 1] === "\\" ? boundary - 1 : boundary;
        edits.push({ start: cut, end: boundary + 1, text: `\n${blank}\n` });
      };
      if (lineStart > start) split(lineStart - 1);
      if (lineEnd < end) split(lineEnd);
    }
  }
  // An external link to anything but an https URL keeps its label and loses the brackets and
  // destination around it, so edits inside the label still apply.
  function dropUnsafeDestination(node: Nodes, start: number, end: number) {
    if (node.type !== "link" && node.type !== "linkReference") return;
    const target = node.type === "link" ? node : definitions.get(node.identifier);
    if (pluginOverviewUrl(target?.url)) return;
    const labelStart = node.children[0]?.position?.start.offset;
    const labelEnd = node.children.at(-1)?.position?.end.offset;
    if (labelStart === undefined || labelEnd === undefined) {
      edits.push({ start, end, text: "" });
      return;
    }
    edits.push({ start, end: labelStart, text: "" });
    edits.push({ start: labelEnd, end, text: "" });
  }
  function adaptTableHeaderGap(start: number, previous?: Nodes, line?: number) {
    if (previous?.type !== "paragraph" || previous.position?.end.line !== (line ?? -1) - 1) return;
    // MD4C only recognizes a table header on the first line of a paragraph.
    const lineStart =
      Math.max(source.lastIndexOf("\n", start - 1), source.lastIndexOf("\r", start - 1)) + 1;
    const newline = source.slice(lineStart - 2, lineStart).replace(/[^\r\n]/g, "");
    const blank = source.slice(lineStart, start).replace(/[^>]/g, " ").trimEnd();
    const boundary = lineStart - newline.length;
    edits.push({ start: boundary, end: lineStart, text: `${newline}${blank}${newline}` });
  }
  function adaptTableRow(start: number, end: number) {
    // MD4C's always-enabled spoiler extension otherwise consumes adjacent cell
    // delimiters. Spaces keep empty GFM cells empty without producing spoilers.
    const row = source.slice(start, end);
    if (!row.includes("||")) return;
    for (const match of row.matchAll(/(?<!\\)\|(?=\|)/g)) {
      if (isInMath(start + match.index)) continue;
      edits.push({ start: start + match.index + 1, end: start + match.index + 1, text: " " });
    }
  }
  function adaptTextNode(start: number, end: number, inTableCell: boolean) {
    const slice = source.slice(start, end);
    if (!slice.includes("&") && !slice.includes("||")) return;
    const text = slice.replace(
      /(?<!\\)(?:((?:&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);)+)|\|\|)/g,
      (match, entities: string | undefined, offset: number) => {
        if (isInMath(start + offset)) return match;
        if (entities) {
          const decoded = escapeMarkdownText(decodeString(entities));
          return inTableCell ? decoded.replace(/\r\n?|\n/g, CELL_LINE_BREAK) : decoded;
        }
        return "\\|\\|";
      },
    );
    if (text !== slice) edits.push({ start, end, text });
  }
  function adaptLinkNode(
    node: Extract<Nodes, { type: "link" | "linkReference" }>,
    start: number,
    end: number,
  ) {
    if (isInMath(start)) return;
    if (httpsOnly) {
      dropUnsafeDestination(node, start, end);
    } else if (node.type === "link") {
      const title = workspaceHoverTitle(node, source.slice(start, end), workspaceRoot);
      if (title !== null) {
        edits.push({ start: end - 1, end: end - 1, text: ` ${JSON.stringify(title)}` });
      }
    }
  }
  function visit(node: Nodes, previous?: Nodes, inTableCell = false) {
    const position = node.position;
    if (position?.start.offset !== undefined && position.end.offset !== undefined) {
      const start = position.start.offset;
      const end = position.end.offset;
      if (node.type === "paragraph") {
        splitStandaloneImages(node, start, end);
      } else if (node.type === "table") {
        adaptTableHeaderGap(start, previous, position.start.line);
      } else if (node.type === "tableRow") {
        adaptTableRow(start, end);
      } else if (node.type === "image" || node.type === "imageReference") {
        if (!isInMath(start)) collectImage(node, start, end);
        return;
      } else if (node.type === "text") {
        adaptTextNode(start, end, inTableCell);
      } else if (node.type === "link" || node.type === "linkReference") {
        adaptLinkNode(node, start, end);
      }
    }
    if ("children" in node)
      node.children.forEach((child, index) =>
        visit(child, node.children[index - 1], inTableCell || node.type === "tableCell"),
      );
  }
  visit(getTree());
  return buildPreparedMarkdownResult(source, images, edits, metadata);
}

export interface MarkdownSourceEdit {
  start: number;
  end: number;
  text: string;
}

/**
 * Apply source edits in O(L + E) when already sorted or O(L + E log E) when unsorted,
 * falling back to exact descending application only if edits overlap or share a start offset.
 */
export function applyMarkdownEdits(source: string, edits: readonly MarkdownSourceEdit[]): string {
  const count = edits.length;
  if (count === 0) return source;
  if (count === 1) {
    const edit = edits[0];
    return source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  }

  let ordered: readonly MarkdownSourceEdit[] = edits;
  let sorted = true;
  let hasOverlap = false;
  for (let i = 1; i < count; i++) {
    const prev = edits[i - 1];
    const curr = edits[i];
    if (curr.start < prev.start) {
      sorted = false;
      break;
    }
    if (curr.start < prev.end || curr.start === prev.start) {
      hasOverlap = true;
    }
  }

  if (!sorted) {
    const copy = edits.slice();
    copy.sort((a, b) => a.start - b.start);
    ordered = copy;
    hasOverlap = false;
    for (let i = 1; i < count; i++) {
      const prev = copy[i - 1];
      const curr = copy[i];
      if (curr.start < prev.end || curr.start === prev.start) {
        hasOverlap = true;
        break;
      }
    }
  }

  if (hasOverlap) {
    const descending = ordered === edits ? edits.slice() : (ordered as MarkdownSourceEdit[]);
    descending.sort((a, b) => b.start - a.start);
    let result = source;
    for (let i = 0; i < count; i++) {
      const edit = descending[i];
      result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    }
    return result;
  }

  const parts: string[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const edit = ordered[i];
    if (edit.start > cursor) parts.push(source.slice(cursor, edit.start));
    if (edit.text.length > 0) parts.push(edit.text);
    cursor = edit.end;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return parts.join("");
}

function escapeMarkdownText(text: string): string {
  return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}
