import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { Nodes, Root } from "mdast";
import { findBlockMathSpans } from "./math";

export {
  createStreamingMarkdownStabilizer,
  PENDING_MARKDOWN_LINK,
  stabilizeStreamingMarkdown,
} from "./streaming-stabilize";

export interface StreamingMarkdownSplit {
  /**
   * Closed blocks, which render the same whatever arrives later. Only the last part grows; a part
   * that reached `HEAD_PART_LENGTH` never changes again.
   */
  head: string[];
  /** The last block and the unfinished line. */
  tail: string;
}

// Each completed block re-renders the head part it lands in. Sealing parts at this length keeps
// that work bounded as the reply grows, with a few views for a long reply.
const HEAD_PART_LENGTH = 2000;

export type StreamingMarkdownParser = (completeLines: string) => Root;

const BASE_DISABLED_INLINE = [
  "attention",
  "autolink",
  "characterReference",
  "hardBreakEscape",
  "labelEnd",
  "labelStartImage",
  "labelStartLink",
] as const;

const BLOCK_ONLY_PARSE_OPTIONS = {
  extensions: [
    gfmTable(),
    {
      disable: {
        null: [...BASE_DISABLED_INLINE, "characterEscape", "codeText", "htmlFlow", "htmlText"],
      },
    },
  ],
  mdastExtensions: [gfmTableFromMarkdown()],
};

const TABLE_PARSE_OPTIONS = {
  extensions: [
    gfmTable(),
    {
      disable: {
        null: [...BASE_DISABLED_INLINE, "htmlFlow", "htmlText"],
      },
    },
  ],
  mdastExtensions: [gfmTableFromMarkdown()],
};

const HTML_PARSE_OPTIONS = {
  extensions: [
    gfmTable(),
    {
      disable: {
        null: [...BASE_DISABLED_INLINE],
      },
    },
  ],
  mdastExtensions: [gfmTableFromMarkdown()],
};

const parseBlocks: StreamingMarkdownParser = (completeLines) => {
  if (completeLines.includes("<")) {
    return fromMarkdown(completeLines, HTML_PARSE_OPTIONS);
  }
  if (completeLines.includes("|")) {
    return fromMarkdown(completeLines, TABLE_PARSE_OPTIONS);
  }
  return fromMarkdown(completeLines, BLOCK_ONLY_PARSE_OPTIONS);
};

// HTML normalization needs the complete enclosing source, so HTML and every block after it
// stay in the tail.
function needsDocumentContext(node: Nodes): boolean {
  if (node.type === "html") return true;
  return "children" in node && node.children.some(needsDocumentContext);
}

// A definition can turn `[label]` anywhere in the message into a link, including in blocks that
// already closed. mdast only creates a reference for a label that is defined.
function hasDefinition(node: Nodes): boolean {
  if (node.type === "definition") return true;
  return "children" in node && node.children.some(hasDefinition);
}

function isPlainParagraphStarter(ch: number): boolean {
  // Reject any char that could start a block, setext underline, list, fence, table, HTML, or
  // link definition: # * + - 0-9 < = > [ _ ` | ~
  if (
    ch === 35 ||
    ch === 42 ||
    ch === 43 ||
    ch === 45 ||
    ch === 60 ||
    ch === 61 ||
    ch === 62 ||
    ch === 91 ||
    ch === 95 ||
    ch === 96 ||
    ch === 124 ||
    ch === 126
  ) {
    return false;
  }
  return ch < 48 || ch > 57;
}

function isBlankRange(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = source.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 13) return false;
  }
  return true;
}

function hasPipeInRange(source: string, start: number, end: number): boolean {
  const idx = source.indexOf("|", start);
  return idx !== -1 && idx < end;
}

function isThematicBreakLine(source: string, start: number, end: number, marker: number): boolean {
  let count = 0;
  for (let i = start; i < end; i++) {
    const c = source.charCodeAt(i);
    if (c === marker) {
      count++;
    } else if (c !== 32 && c !== 9 && c !== 13) {
      return false;
    }
  }
  return count >= 3;
}

function countLeadingSpaces(source: string, start: number, end: number): number {
  let i = start;
  while (i < end && source.charCodeAt(i) === 32) i++;
  return i - start;
}

function scanAtxHeadingEnd(open: string, i: number, lineEnd: number): number {
  let hashes = 0;
  let j = i;
  while (j < lineEnd && open.charCodeAt(j) === 35) {
    hashes++;
    j++;
  }
  if (hashes > 6) return -1;
  if (j === lineEnd) return lineEnd + 1;
  const next = open.charCodeAt(j);
  return next === 32 || next === 9 || next === 13 ? lineEnd + 1 : -1;
}

function isClosingFenceLine(
  open: string,
  lineStart: number,
  lineEnd: number,
  ch: number,
  fenceLen: number,
): boolean {
  const sp = countLeadingSpaces(open, lineStart, lineEnd);
  if (sp > 3) return false;
  let k = lineStart + sp;
  let closeLen = 0;
  while (k < lineEnd && open.charCodeAt(k) === ch) {
    closeLen++;
    k++;
  }
  return closeLen >= fenceLen && isBlankRange(open, k, lineEnd);
}

/**
 * Scans a fenced code block starting at `(i, lineEnd)`.
 * Returns `-1` to bail, `open.length + 1` if unclosed at EOF, or the next position after closing.
 */
function scanFencedCodeEnd(open: string, i: number, lineEnd: number, ch: number): number {
  let fenceLen = 0;
  let j = i;
  while (j < lineEnd && open.charCodeAt(j) === ch) {
    fenceLen++;
    j++;
  }
  if (fenceLen < 3) return -1;
  if (ch === 96 && open.indexOf("`", j) !== -1 && open.indexOf("`", j) < lineEnd) return -1;
  const info = open.slice(j, lineEnd).trim();
  if (info.length >= 4 && info.split(/\s+/)[0]?.toLowerCase() === "math") return -1;

  const len = open.length;
  let p = lineEnd + 1;
  while (p < len) {
    let nextEnd = open.indexOf("\n", p);
    if (nextEnd === -1) nextEnd = len;
    if (isClosingFenceLine(open, p, nextEnd, ch, fenceLen)) return nextEnd + 1;
    p = nextEnd + 1;
  }
  return len + 1;
}

function hasSimpleBulletSeparator(open: string, marker: number, lineEnd: number): boolean {
  return (
    marker + 2 < lineEnd &&
    open.charCodeAt(marker + 1) === 32 &&
    open.charCodeAt(marker + 2) !== 32 &&
    open.charCodeAt(marker + 2) !== 9
  );
}

function scanBulletListEnd(open: string, marker: number, lineEnd: number, ch: number): number {
  // Extra separator whitespace can move the item's content indentation.
  if (!hasSimpleBulletSeparator(open, marker, lineEnd)) return -1;
  const len = open.length;
  let p = lineEnd + 1;
  let sawBlank = false;
  while (p < len) {
    let nextEnd = open.indexOf("\n", p);
    if (nextEnd === -1) nextEnd = len;
    const sp = countLeadingSpaces(open, p, nextEnd);
    const k = p + sp;
    if (k === nextEnd || isBlankRange(open, k, nextEnd)) {
      sawBlank = true;
      p = nextEnd + 1;
      continue;
    }
    const c = open.charCodeAt(k);
    if (c === 9) return -1;
    if (sawBlank) {
      // After a blank line, a column-0 line that does not share the bullet marker closes the list.
      return sp === 0 && c !== ch ? p : -1;
    }
    if (sp >= 2) {
      p = nextEnd + 1;
      continue;
    }
    const isSameMarker =
      sp === 0 &&
      c === ch &&
      hasSimpleBulletSeparator(open, k, nextEnd) &&
      !isThematicBreakLine(open, k, nextEnd, ch);
    if (!isSameMarker) return -1;
    p = nextEnd + 1;
  }
  return p;
}

/** Scans consecutive lines prefixed by 0-3 spaces + `marker` (`|` table or `>` blockquote). */
function scanPrefixedBlockEnd(open: string, lineEnd: number, marker: number): number {
  const len = open.length;
  let p = lineEnd + 1;
  while (p < len) {
    let nextEnd = open.indexOf("\n", p);
    if (nextEnd === -1) nextEnd = len;
    const sp = countLeadingSpaces(open, p, nextEnd);
    const k = p + sp;
    if (k === nextEnd || isBlankRange(open, k, nextEnd)) return nextEnd + 1;
    if (sp > 3 || open.charCodeAt(k) !== marker) return -1;
    p = nextEnd + 1;
  }
  return p;
}

function scanPlainParagraphEnd(open: string, lineEnd: number): number {
  const len = open.length;
  let p = lineEnd + 1;
  while (p < len) {
    let nextEnd = open.indexOf("\n", p);
    if (nextEnd === -1) nextEnd = len;
    const sp = countLeadingSpaces(open, p, nextEnd);
    const k = p + sp;
    if (k === nextEnd || isBlankRange(open, k, nextEnd)) return nextEnd + 1;
    const c = open.charCodeAt(k);
    if (c === 9 || hasPipeInRange(open, k, nextEnd)) return -1;
    if (sp <= 3 && !isPlainParagraphStarter(c)) return -1;
    p = nextEnd + 1;
  }
  return p;
}

function scanFastBlockEnd(open: string, i: number, lineEnd: number, spaces: number): number {
  const ch = open.charCodeAt(i);
  if (ch === 35) return scanAtxHeadingEnd(open, i, lineEnd);
  if (ch === 96 || ch === 126) return scanFencedCodeEnd(open, i, lineEnd, ch);
  if ((ch === 45 || ch === 42 || ch === 95) && isThematicBreakLine(open, i, lineEnd, ch)) {
    return lineEnd + 1;
  }
  if (
    spaces === 0 &&
    (ch === 45 || ch === 42 || ch === 43) &&
    i + 1 < lineEnd &&
    (open.charCodeAt(i + 1) === 32 || open.charCodeAt(i + 1) === 9)
  ) {
    return scanBulletListEnd(open, i, lineEnd, ch);
  }
  if (ch === 124 || ch === 62) return scanPrefixedBlockEnd(open, lineEnd, ch);
  if (isPlainParagraphStarter(ch) && !hasPipeInRange(open, i, lineEnd)) {
    return scanPlainParagraphEnd(open, lineEnd);
  }
  // Any other block starter on the final line of `open` forms a single trailing block.
  return lineEnd + 1 >= open.length ? open.length + 1 : -1;
}

/**
 * Conservative fast-path block boundary scanner for common CommonMark/GFM constructs when using
 * the default parser. Returns the exact `settled` offset (>= 0) when provably identical to
 * `fromMarkdown`, or `-1` to fall back to `fromMarkdown`.
 */
function tryFastSettle(open: string): number {
  const len = open.length;
  if (len === 0) return 0;
  // Bail on potential link reference definitions, HTML, or block math delimiters.
  // A lone CR is a CommonMark line ending, but the fast scanner advances at LF.
  if (
    open.includes("]:") ||
    open.includes("<") ||
    open.includes("$$") ||
    open.includes("\\[") ||
    /\r(?!\n)/.test(open)
  ) {
    return -1;
  }

  let pos = 0;
  let blockCount = 0;
  let lastBlockStart = 0;

  while (pos < len) {
    let lineEnd = open.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = len;

    const spaces = countLeadingSpaces(open, pos, lineEnd);
    const i = pos + spaces;
    if (i === lineEnd || isBlankRange(open, i, lineEnd)) {
      pos = lineEnd + 1;
      continue;
    }
    if (open.charCodeAt(i) === 9 || spaces > 3) return -1;

    const nextPos = scanFastBlockEnd(open, i, lineEnd, spaces);
    if (nextPos === -1) return -1;
    blockCount++;
    lastBlockStart = pos;
    if (nextPos > len) break;
    pos = nextPos;
  }

  return blockCount > 1 ? lastBlockStart : 0;
}

function settleFromTree(open: string, tree: Root): { settled: number; hitHtml: boolean } {
  if (tree.children.length <= 1) return { settled: 0, hitHtml: false };
  const mathSpans = findBlockMathSpans(open);
  let settled = 0;
  let hitHtml = false;
  for (let index = 0; index < tree.children.length - 1; index++) {
    if (needsDocumentContext(tree.children[index])) {
      hitHtml = true;
      break;
    }
    // mdast starts some nodes after their indentation; the next parser needs it too.
    const nextStart = tree.children[index + 1].position!.start.offset!;
    const splitAt = open.lastIndexOf("\n", nextStart - 1) + 1;
    const crossing = mathSpans.find((span) => splitAt > span.start && splitAt < span.end);
    if (crossing?.end === Number.POSITIVE_INFINITY) break;
    if (!crossing) settled = splitAt;
  }
  return { settled, hitHtml };
}

/**
 * Splits one growing message into head parts that stay fixed and a tail that changes with each
 * reveal frame. Create one per streaming message.
 *
 * Only completed lines can close a block, so the boundary moves when a line completes. Blocks
 * before the boundary are closed and need no document context, so each line parses only the
 * source after the boundary, and the work per line stays bounded by the last block. A message with
 * a link definition renders as one document, the way it will when it completes.
 */
export function createStreamingMarkdownSplitter(
  parse?: StreamingMarkdownParser,
): (text: string) => StreamingMarkdownSplit {
  const isDefaultParser = parse === undefined;
  const activeParse = parse ?? parseBlocks;
  const emptyHead: string[] = [];
  let completeEnd = 0;
  let boundary = 0;
  let activePartStart = 0;
  let head: string[] = emptyHead;
  let hasDefinitions = false;
  let stuckAtHtml = false;
  let htmlScanEnd = 0;
  let lastText = "";
  let lastResult: StreamingMarkdownSplit = { head: emptyHead, tail: "" };

  function reset() {
    boundary = 0;
    activePartStart = 0;
    head = emptyHead;
    hasDefinitions = false;
    stuckAtHtml = false;
    htmlScanEnd = 0;
  }

  function commitSettled(text: string, settled: number) {
    const previousBoundary = boundary;
    boundary += settled;
    if (previousBoundary - activePartStart >= HEAD_PART_LENGTH) {
      activePartStart = previousBoundary;
      head = [...head, text.slice(activePartStart, boundary)];
    } else if (head.length === 0) {
      head = [text.slice(0, boundary)];
    } else {
      const nextHead = head.slice();
      nextHead[nextHead.length - 1] = text.slice(activePartStart, boundary);
      head = nextHead;
    }
  }

  function advance(text: string, nextCompleteEnd: number) {
    if (completeEnd === 0) {
      if (nextCompleteEnd === 0) return;
      completeEnd = nextCompleteEnd;
    } else if (
      nextCompleteEnd >= completeEnd &&
      ((text.length >= lastText.length && text.slice(0, lastText.length) === lastText) ||
        text.slice(0, completeEnd) === lastText.slice(0, completeEnd))
    ) {
      if (nextCompleteEnd === completeEnd) return;
      completeEnd = nextCompleteEnd;
      if (hasDefinitions) return;
      if (stuckAtHtml) {
        const defIdx = text.indexOf("]:", htmlScanEnd);
        if (defIdx === -1 || defIdx >= nextCompleteEnd) {
          htmlScanEnd = nextCompleteEnd;
          return;
        }
      }
    } else {
      // Not an append: nothing settled so far is known to hold.
      reset();
      completeEnd = nextCompleteEnd;
      if (nextCompleteEnd === 0) return;
    }

    const open = text.slice(boundary, nextCompleteEnd);
    let settled = isDefaultParser && !stuckAtHtml ? tryFastSettle(open) : -1;
    let hitHtml = stuckAtHtml;
    if (settled === -1) {
      const tree = activeParse(open);
      if (tree.children.some(hasDefinition)) {
        reset();
        hasDefinitions = true;
        return;
      }
      const res = settleFromTree(open, tree);
      settled = res.settled;
      hitHtml = res.hitHtml;
    }
    if (settled > 0) commitSettled(text, settled);
    if (isDefaultParser && hitHtml) {
      stuckAtHtml = true;
      htmlScanEnd = nextCompleteEnd;
    }
  }

  return (text) => {
    if (text === lastText) return lastResult;
    const nextCompleteEnd = text.lastIndexOf("\n") + 1;
    advance(text, nextCompleteEnd);
    const result =
      boundary === 0 ? { head: emptyHead, tail: text } : { head, tail: text.slice(boundary) };
    lastText = text;
    lastResult = result;
    return result;
  };
}
