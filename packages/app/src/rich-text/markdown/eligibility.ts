import type { MarkdownCodec, ParsedMarkdown } from "./codec";
import type { MarkdownReadOnlyReason } from "./types";

/** Longest body, in UTF-16 code units, the editor opens. */
export const MAX_EDITABLE_MARKDOWN_LENGTH = 200_000;

export type MarkdownEligibility =
  | { kind: "editable"; parsed: ParsedMarkdown }
  | { kind: "read-only"; reason: MarkdownReadOnlyReason };

interface StaticDetector {
  reason: MarkdownReadOnlyReason;
  matches(prose: string): boolean;
}

const HTML_TAG = /<\/?[A-Za-z][\w.:-]*(?:\s[^<>]*)?\/?>|<!--/;
const MODULE_LINE = /^(?:import|export)\s/m;
const EXPRESSION_BLOCK = /^[ \t]*\{[\s\S]*?\}[ \t]*$/m;
const FOOTNOTE_DEFINITION = /^ {0,3}\[\^[^\]\n]+\]:/m;
const REFERENCE_DEFINITION = /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*\S/m;
const DISPLAY_MATH = /\$\$/;
const INLINE_MATH = /(?<![\\$\w])\$(?=\S)(?:\\.|[^$\n\\])+?(?<=\S)\$(?![\w$])/;
const ADMONITION = /^ {0,3}>[ \t]*\[![A-Za-z]+\]/m;

const STATIC_DETECTORS: readonly StaticDetector[] = [
  {
    reason: "html",
    matches: (prose) =>
      HTML_TAG.test(prose) || MODULE_LINE.test(prose) || EXPRESSION_BLOCK.test(prose),
  },
  { reason: "footnotes", matches: (prose) => FOOTNOTE_DEFINITION.test(prose) },
  { reason: "reference-links", matches: (prose) => REFERENCE_DEFINITION.test(prose) },
  {
    reason: "embeds",
    matches: (prose) =>
      DISPLAY_MATH.test(prose) || INLINE_MATH.test(prose) || ADMONITION.test(prose),
  },
];

const EMBED_FENCE_LANGUAGES = new Set(["mermaid", "math"]);

/**
 * Whether the editor can open `body` without changing bytes it does not touch. Runs on content that
 * arrives from outside the editor, never on the editor's own output. The proof's third part, the
 * mounted editor agreeing with `parsed`, is the editor's to check.
 */
export function checkMarkdownEligibility({
  body,
  codec,
}: {
  body: string;
  codec: MarkdownCodec;
}): MarkdownEligibility {
  if (body.length > MAX_EDITABLE_MARKDOWN_LENGTH) return { kind: "read-only", reason: "too-large" };
  const source = toLineFeeds(body);
  const { prose, fenceLanguages } = stripCode(source);
  if (fenceLanguages.some((language) => EMBED_FENCE_LANGUAGES.has(language))) {
    return { kind: "read-only", reason: "embeds" };
  }
  const detector = STATIC_DETECTORS.find((candidate) => candidate.matches(prose));
  if (detector) return { kind: "read-only", reason: detector.reason };

  const parsed = codec.parse(source);
  if (!parsed || !tilesSource(parsed, source) || !hasStandaloneBlocks(parsed, codec)) {
    return { kind: "read-only", reason: "unstable" };
  }
  return { kind: "editable", parsed };
}

/** The editor works in LF. Every CRLF and lone CR becomes LF. */
export function toLineFeeds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function tilesSource(parsed: ParsedMarkdown, source: string): boolean {
  let text = parsed.leading;
  for (const block of parsed.blocks) text += block.source + block.separator;
  return text === source;
}

/**
 * Each block parses the same on its own, and its canonical text is a fixed point. Together with
 * tiling, a block the user does not touch can be written back from its own source.
 */
function hasStandaloneBlocks(parsed: ParsedMarkdown, codec: MarkdownCodec): boolean {
  return parsed.blocks.every((block) => {
    const alone = codec.parse(block.source);
    const sourceIsStable =
      alone?.blocks.length === 1 && alone.blocks[0].canonical === block.canonical;
    if (!sourceIsStable) return false;
    const canonical = codec.parse(block.canonical);
    return canonical?.blocks.length === 1 && canonical.blocks[0].canonical === block.canonical;
  });
}

interface StrippedSource {
  /** The source without fenced code and code spans. */
  prose: string;
  /** Info-string languages of the fences, lowercased. */
  fenceLanguages: readonly string[];
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)/;
const CODE_SPAN = /(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

function stripCode(source: string): StrippedSource {
  const prose: string[] = [];
  const fenceLanguages: string[] = [];
  let fence: string | null = null;
  for (const line of source.split("\n")) {
    if (fence !== null) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opening = FENCE_OPEN.exec(line);
    if (opening) {
      fence = opening[1];
      fenceLanguages.push(opening[2].toLowerCase());
      continue;
    }
    prose.push(line);
  }
  return { prose: prose.join("\n").replace(CODE_SPAN, ""), fenceLanguages };
}

function isClosingFence(line: string, fence: string): boolean {
  const trimmed = line.trim();
  const marker = fence[0];
  return (
    trimmed.length >= fence.length &&
    [...trimmed].every((character) => character === marker) &&
    line.length - line.trimStart().length <= 3
  );
}
