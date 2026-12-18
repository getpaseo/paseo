import type { MarkdownCodec, ParsedMarkdown } from "./codec";
import { toLineFeeds } from "./line-endings";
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
    matches: (prose) => matchesAny([HTML_TAG, MODULE_LINE, EXPRESSION_BLOCK], prose),
  },
  { reason: "footnotes", matches: (prose) => FOOTNOTE_DEFINITION.test(prose) },
  { reason: "reference-links", matches: (prose) => REFERENCE_DEFINITION.test(prose) },
  {
    reason: "embeds",
    matches: (prose) => matchesAny([DISPLAY_MATH, INLINE_MATH, ADMONITION], prose),
  },
];

function matchesAny(patterns: readonly RegExp[], prose: string): boolean {
  return patterns.some((pattern) => pattern.test(prose));
}

const EMBED_FENCE_LANGUAGES = new Set(["mermaid", "math"]);

/**
 * Whether the editor can open `body` without changing bytes it does not touch. Runs on content that
 * arrives from outside the editor, never on the editor's own output. The proof's third part, the
 * mounted editor agreeing with `parsed`, is the editor's to check.
 */
export interface CheckMarkdownEligibilityInput {
  body: string;
  codec: MarkdownCodec;
}

export function checkMarkdownEligibility({
  body,
  codec,
}: CheckMarkdownEligibilityInput): MarkdownEligibility {
  if (body.length > MAX_EDITABLE_MARKDOWN_LENGTH) return { kind: "read-only", reason: "too-large" };
  const source = toLineFeeds(body);
  // The parser finds fences inside quotes and list items, and knows indented code from a fence.
  const hasEmbedFence = codec
    .codeLanguages(source)
    .some((language) => EMBED_FENCE_LANGUAGES.has(language));
  if (hasEmbedFence) return { kind: "read-only", reason: "embeds" };
  const prose = withoutCode(source);
  const detector = STATIC_DETECTORS.find((candidate) => candidate.matches(prose));
  if (detector) return { kind: "read-only", reason: detector.reason };

  const parsed = codec.parse(source);
  if (!parsed) return { kind: "read-only", reason: "unstable" };
  if (!tilesSource(parsed, source)) return { kind: "read-only", reason: "unstable" };
  if (!hasStableCanonicals(parsed, codec)) return { kind: "read-only", reason: "unstable" };
  return { kind: "editable", parsed };
}

function tilesSource(parsed: ParsedMarkdown, source: string): boolean {
  let text = parsed.leading;
  for (const block of parsed.blocks) text += block.source + block.separator;
  return text === source;
}

/**
 * Each block's canonical text parses back to itself. Together with tiling, a block the user does
 * not touch can be written back from its own source, and a block they edit reloads as they left it.
 * A block written exactly as its canonical text was already parsed once, so it needs no second parse.
 */
function hasStableCanonicals(parsed: ParsedMarkdown, codec: MarkdownCodec): boolean {
  return parsed.blocks.every((block) => {
    if (block.canonical === block.source) return true;
    const reparsed = codec.parse(block.canonical);
    return reparsed?.blocks.length === 1 && reparsed.blocks[0].canonical === block.canonical;
  });
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const CODE_SPAN = /(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

/** The source without top-level fenced code and code spans, where the static detectors look. */
function withoutCode(source: string): string {
  const prose: string[] = [];
  let fence: string | null = null;
  for (const line of source.split("\n")) {
    if (fence !== null) {
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const opening = FENCE_OPEN.exec(line);
    if (opening) {
      fence = opening[1];
      continue;
    }
    prose.push(line);
  }
  return prose.join("\n").replace(CODE_SPAN, "");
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
