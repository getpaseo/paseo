import { pluginOverviewUrl } from "@getpaseo/protocol/plugin-overview";
import { classifyAssistantFileLink } from "@/assistant-file-links/parse";
import { ASSISTANT_FILE_EXTENSIONS } from "@/assistant-file-links/extensions";
import { combineMarkdownPatterns, type MarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import { LRUCache } from "@/utils/lru-cache";
import {
  CELL_LINE_BREAK,
  CHARACTER_REFERENCE,
  normalizeMarkdownHtml,
  type ParseMarkdown,
} from "./html";
import { adaptMarkdownMath, isOffsetInRanges } from "./math";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { AssistantFileLinkSource } from "@/assistant-file-links/resolver";
import { decodeString } from "micromark-util-decode-string";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Link, LinkReference, Nodes, Paragraph, PhrasingContent, Root } from "mdast";

// CJK, fullwidth and typographic punctuation (、。，：（）【】「」“”…) ends bare URLs and prose
// paths; CJK letters do not.
// md_is_url_boundary_punct in md4c.c has the same ranges.
export const PUNCTUATION_BOUNDARY_RANGES: readonly (readonly [number, number])[] = [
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
// Escape the literal particles and endings inside String.raw so minifiers never emit raw UTF-8
// bytes that defeat V8's zero-copy external one-byte bundle mmap, and so the compiled link pattern
// stays a 1-byte Latin-1 string in V8.
const KOREAN_PARTICLE = String.raw`(?:\uC5D0\uC11C|\uC5D0\uAC8C|\uD55C\uD14C|\uC73C\uB85C|\uBD80\uD130|\uAE4C\uC9C0|\uCC98\uB7FC|\uBCF4\uB2E4|\uC774\uB098|\uC740|\uB294|\uC774|\uAC00|\uC744|\uB97C|\uC5D0|\uB85C|\uC640|\uACFC|\uC758|\uB3C4|\uB9CC)`;
const KOREAN_ENDING = String.raw`(?:${KOREAN_PARTICLE}{1,3}(?:\uC785\uB2C8\uB2E4|\uC774\uB2E4)?|\uC785\uB2C8\uB2E4|\uC774\uB2E4)`;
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
// One entry per distinct workspace forge remote; reuse keeps the engine's regex identity stable.
const textPatternsByForgeReference = new Map<string, RegExp>();
function textPattern(forgeReferencePattern?: string): RegExp {
  if (!forgeReferencePattern) return TEXT_PATTERN;
  let pattern = textPatternsByForgeReference.get(forgeReferencePattern);
  if (!pattern) {
    pattern = createTextPattern(PROSE_PATH, forgeReferencePattern);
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
    httpsTextPatternsByForgeReference.set(forgeReferencePattern, pattern);
  }
  return pattern;
}

export type MarkdownDestinations = "host" | "https";

// Keyed by the combined source; reuse keeps the engine's regex identity stable.
const textPatternsWithMatchers = new LRUCache<string, RegExp>(32);
/** Paseo's own pattern is tried first, so matchers only get the prose it leaves. */
function withMatcherPatterns(
  own: RegExp,
  matcherPatterns: readonly MarkdownMatcherPattern[] = [],
): RegExp {
  if (matcherPatterns.length === 0) return own;
  const source = combineMarkdownPatterns(own.source, matcherPatterns);
  let pattern = textPatternsWithMatchers.get(source);
  if (!pattern) {
    pattern = new RegExp(source, "g");
    textPatternsWithMatchers.set(source, pattern);
  }
  return pattern;
}

interface BuiltInLinkMatcher {
  readonly pattern: string;
  readonly isMatch: (text: string) => boolean;
}

// One entry per `ownTextPattern` (i.e. per `(destinations, forgeReferencePattern)` config) so
// cached messages share the compiled RegExp and pattern string instead of duplicating them per
// message. Built out here so a cached result does not keep the parsed tree alive.
const builtInLinkMatchers = new WeakMap<RegExp, BuiltInLinkMatcher>();
function getBuiltInLinkMatcher(own: RegExp): BuiltInLinkMatcher {
  let matcher = builtInLinkMatchers.get(own);
  if (!matcher) {
    const pattern = `^(?:${own.source})$`;
    const regex = new RegExp(pattern);
    matcher = {
      pattern,
      isMatch: (text: string): boolean => regex.test(text),
    };
    builtInLinkMatchers.set(own, matcher);
  }
  return matcher;
}

function inlineCodePattern(inlineCodePaths: ReadonlySet<string>): RegExp {
  // The engine accepts regexes on both platforms. Classify complete code spans
  // first, then pass literal matches rather than maintaining a second path grammar.
  const alternatives = [...inlineCodePaths].map((path) =>
    path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return new RegExp(
    String.raw`^(?:https?://[^\s<>]+${alternatives.length ? `|${alternatives.join("|")}` : ""})$`,
  );
}

function collectInlineCodePaths(
  source: string,
  workspaceRoot?: string,
  commandNames?: ReadonlySet<string>,
): ReadonlySet<string> {
  const paths = new Set<string>();
  const previousEnds = new Map<number, number>();
  // Collect candidates between consecutive runs of equal length. The engine owns
  // Markdown context (escapes, fences, authored links); extra candidates are harmless
  // because recognition only applies to complete Code nodes. This avoids an AST
  // parse on every streaming reveal, including updates inside long code fences.
  for (const match of source.matchAll(/`+/g)) {
    const length = match[0].length;
    const previousEnd = previousEnds.get(length);
    previousEnds.set(length, match.index + length);
    if (previousEnd === undefined) continue;
    let value = source.slice(previousEnd, match.index).replace(/\r\n?|\n/g, " ");
    // CommonMark code spans replace line endings and strip one surrounding space.
    if (value.startsWith(" ") && value.endsWith(" ") && /[^ ]/.test(value)) {
      value = value.slice(1, -1);
    }
    const classification = classifyAssistantFileLink(value, { workspaceRoot });
    if (
      (classification && classification.kind !== "external") ||
      (value.startsWith("/") && commandNames?.has(value.slice(1)))
    )
      paths.add(value);
  }
  return paths;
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
  readonly source: string;
  readonly alt: string;
  readonly title: string | null;
  readonly start: number;
  readonly end: number;
}

function workspaceHoverTitle(link: Link, markup: string, workspaceRoot?: string): string | null {
  if (link.title !== null || !workspaceRoot || !link.url.startsWith(`${workspaceRoot}/`))
    return null;
  // mdast represents both missing titles and authored empty titles as null.
  if (/\s(?:""|''|\(\))\s*\)$/.test(markup)) return null;
  return link.url.slice(workspaceRoot.length + 1);
}

// Only a link into the workspace gets an edit, its hover title. A link's URL differs from its
// source text only by backslash escapes and character references, and a reference already takes the
// parse.
function mayLinkIntoWorkspace(source: string, workspaceRoot?: string): boolean {
  if (!workspaceRoot || !source.includes("](")) return false;
  return source.includes(`${workspaceRoot}/`) || source.includes("\\");
}

// Content, header, and delimiter lines; quote-only lines count as blank.
const TABLE_LEAD = String.raw`^[\t >]*[^\t >\r\n][^\r\n]*(?:\r\n|\r|\n)[^\r\n]+(?:\r\n|\r|\n)`;
const TABLE_DELIMITER = String.raw`[\t >|]*:?-[-\t :|]*$`;
const PIPED_TABLE = new RegExp(String.raw`${TABLE_LEAD}(?=[\t >:|-]*\|)${TABLE_DELIMITER}`, "m");
const COLON_TABLE = new RegExp(String.raw`${TABLE_LEAD}(?=[\t >-]*:)${TABLE_DELIMITER}`, "m");
const HAS_CHARACTER_REFERENCE = new RegExp(CHARACTER_REFERENCE);
const ENTITY_RUN_OR_SPOILER = new RegExp(
  String.raw`(?<!\\)(?:((?:${CHARACTER_REFERENCE})+)|\|\|)`,
  "g",
);

interface MarkdownSourceOptions {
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
  /** Extra links to recognize in prose, after Paseo's own. Code spans are not matched. */
  matcherPatterns?: readonly MarkdownMatcherPattern[];
}

/** Read-only because every mount that asks for the same source gets the same object. */
export interface PreparedMarkdownSource {
  readonly images: readonly MarkdownImage[];
  readonly linkRecognition: Readonly<{ text: RegExp; inlineCode: RegExp }>;
  readonly linkSource: typeof markdownLinkSource;
  /** Whether a text match is one of Paseo's own links and not a matcher's. */
  readonly isBuiltInLink: (text: string) => boolean;
  /**
   * `^(?:…)$` over Paseo's own links. The engine reports only the matched text, so this is how a
   * press or a style tells those links from a matcher's.
   */
  readonly builtInLinkPattern: string;
  readonly render: ReturnType<typeof createRender>;
}

interface PreparedSourceCacheEntry {
  readonly source: string;
  readonly optionsKey: string;
  readonly value: PreparedMarkdownSource;
}

const commandNamesKeyCache = new WeakMap<ReadonlySet<string>, string>();
const matcherPatternsKeyCache = new WeakMap<readonly MarkdownMatcherPattern[], string>();

function encodeOptionalString(value: string | undefined): string {
  return value !== undefined ? `${value.length}:${value}` : "-";
}

function encodeLengthPrefixedList(items: readonly string[]): string {
  let encoded = "";
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    encoded += `${item.length}:${item}|`;
  }
  return `${encoded.length}:${encoded}`;
}

function getCommandNamesCacheKey(commandNames: ReadonlySet<string> | undefined): string {
  if (!commandNames || commandNames.size === 0) return "-";
  const cached = commandNamesKeyCache.get(commandNames);
  if (cached !== undefined) return cached;
  // Sort so equivalent command sets share one entry regardless of insertion order.
  const key = encodeLengthPrefixedList([...commandNames].sort());
  commandNamesKeyCache.set(commandNames, key);
  return key;
}

function getMatcherPatternsCacheKey(
  matcherPatterns: readonly MarkdownMatcherPattern[] | undefined,
): string {
  if (!matcherPatterns || matcherPatterns.length === 0) return "-";
  const cached = matcherPatternsKeyCache.get(matcherPatterns);
  if (cached !== undefined) return cached;
  // Preserve order: matcher precedence depends on array position.
  const key = encodeLengthPrefixedList(matcherPatterns.map((pattern) => pattern.source));
  matcherPatternsKeyCache.set(matcherPatterns, key);
  return key;
}

function buildOptionsCacheKey(
  workspaceRoot: string | undefined,
  options: MarkdownSourceOptions,
): string {
  return (
    `${encodeOptionalString(workspaceRoot)}|` +
    `${options.supportsSvg === false ? "0" : "1"}|` +
    `${options.destinations === "https" ? "h" : "d"}|` +
    `${encodeOptionalString(options.forgeReferencePattern)}|` +
    `${getCommandNamesCacheKey(options.commandNames)}|` +
    `${getMatcherPatternsCacheKey(options.matcherPatterns)}`
  );
}

/** A preparer with its own bounded cache of the sources it has already adapted. */
export function createMarkdownSourcePreparer({
  parse = fromMarkdown,
  cacheSize = 128,
}: { parse?: ParseMarkdown; cacheSize?: number } = {}) {
  // Two-level lookup keyed directly by raw `source` string avoids copying or escaping multi-KB
  // markdown through JSON.stringify on cache lookups while `lru` preserves exact bounded eviction.
  const bySource = new Map<string, Map<string, PreparedSourceCacheEntry>>();
  const lru = new Set<PreparedSourceCacheEntry>();

  /** Preserve source spelling; adapt workspace images, spoiler delimiters, and entity text. */
  return function prepare(
    source: string,
    workspaceRoot?: string,
    {
      cache = true,
      ...options
    }: MarkdownSourceOptions & {
      /** Set false for text that is still growing and will not be asked for again. */
      cache?: boolean;
    } = {},
  ): PreparedMarkdownSource {
    if (!cache || cacheSize <= 0) {
      return adaptMarkdownSource(source, workspaceRoot, options, parse);
    }
    const optionsKey = buildOptionsCacheKey(workspaceRoot, options);
    const existing = bySource.get(source)?.get(optionsKey);
    if (existing) {
      lru.delete(existing);
      lru.add(existing);
      return existing.value;
    }

    const prepared = adaptMarkdownSource(source, workspaceRoot, options, parse);
    if (lru.size >= cacheSize) {
      const oldest = lru.values().next().value;
      if (oldest) {
        lru.delete(oldest);
        const oldestBucket = bySource.get(oldest.source);
        if (oldestBucket) {
          oldestBucket.delete(oldest.optionsKey);
          if (oldestBucket.size === 0) {
            bySource.delete(oldest.source);
          }
        }
      }
    }
    let bucket = bySource.get(source);
    if (!bucket) {
      bucket = new Map();
      bySource.set(source, bucket);
    }
    const entry: PreparedSourceCacheEntry = { source, optionsKey, value: prepared };
    bucket.set(optionsKey, entry);
    lru.add(entry);
    return prepared;
  };
}

// Shared by every message and outlives them, so reopening a chat does not parse it again.
export const prepareMarkdownSource = createMarkdownSourcePreparer();

function adaptMarkdownSource(
  source: string,
  workspaceRoot: string | undefined,
  options: MarkdownSourceOptions,
  parse: ParseMarkdown,
): PreparedMarkdownSource {
  source = normalizeMarkdownHtml(source, parse);
  const { source: adaptedSource, mathRanges } = adaptMarkdownMath(source);
  source = adaptedSource;
  const images: MarkdownImage[] = [];
  let tree: Root | undefined;
  const getTree = () =>
    (tree ??= parse(source, {
      extensions: [gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    }));
  const httpsOnly = options.destinations === "https";
  const ownTextPattern = httpsOnly
    ? httpsTextPattern(options.forgeReferencePattern)
    : textPattern(options.forgeReferencePattern);
  const builtInLinkMatcher = getBuiltInLinkMatcher(ownTextPattern);
  const metadata = {
    linkRecognition: {
      text: withMatcherPatterns(ownTextPattern, options.matcherPatterns),
      inlineCode: httpsOnly
        ? HTTPS_INLINE_CODE_PATTERN
        : inlineCodePattern(collectInlineCodePaths(source, workspaceRoot, options.commandNames)),
    },
    linkSource: markdownLinkSource,
    isBuiltInLink: builtInLinkMatcher.isMatch,
    builtInLinkPattern: builtInLinkMatcher.pattern,
  };
  const edits: MarkdownSourceEdit[] = [];
  if (
    !source.includes("![") &&
    !source.includes("||") &&
    !HAS_CHARACTER_REFERENCE.test(source) &&
    !PIPED_TABLE.test(source) &&
    // A one-column table needs no pipe. Its header gap has only ever been added when the text also
    // held a `&`.
    !(source.includes("&") && COLON_TABLE.test(source)) &&
    !(!httpsOnly && mayLinkIntoWorkspace(source, workspaceRoot)) &&
    // An email autolink has neither `]` nor a scheme, so `&` still sends this mode to the parse.
    !(httpsOnly && /\]|&|<[a-z]+:/i.test(source))
  ) {
    return { images, ...metadata, render: () => source };
  }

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
    for (const match of row.matchAll(/(?<!\\)\|(?=\|)/g)) {
      if (isInMath(start + match.index)) continue;
      edits.push({ start: start + match.index + 1, end: start + match.index + 1, text: " " });
    }
  }
  function adaptTextNode(start: number, end: number, inTableCell: boolean) {
    const slice = source.slice(start, end);
    const text = slice.replace(
      ENTITY_RUN_OR_SPOILER,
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
  function adaptLinkNode(node: Link | LinkReference, start: number, end: number) {
    if (isInMath(start)) return;
    if (httpsOnly) {
      dropUnsafeDestination(node, start, end);
      return;
    }
    if (node.type === "link") {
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
  return { images, ...metadata, render: createRender(source, edits, images) };
}

// Outside `adaptMarkdownSource` so a cached result does not keep the parsed tree alive.
function createRender(
  source: string,
  edits: readonly MarkdownSourceEdit[],
  images: readonly MarkdownImage[],
) {
  return function render(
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
  };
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
