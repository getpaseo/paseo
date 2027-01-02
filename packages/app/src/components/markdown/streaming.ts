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

export interface StreamingMarkdownPart {
  /**
   * Identifies the part among its siblings. A part with a fence is counted by the fences before
   * it, so it keeps its key when text around it arrives or changes.
   */
  key: string;
  text: string;
  /** Whether it has a fence a renderer may draw, which then has state to keep. */
  holdsFence: boolean;
}

export interface StreamingMarkdownSplit {
  /**
   * Closed blocks, which render the same whatever arrives later. Only the last part grows; a part
   * that holds a fence or reached `HEAD_PART_LENGTH` never changes again.
   */
  head: StreamingMarkdownPart[];
  /** The last block and the unfinished line, or `null` once the message is complete. */
  tail: StreamingMarkdownPart | null;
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

function hasFenceIn(node: Nodes, languages: readonly string[]): boolean {
  if (node.type === "code") return languages.includes((node.lang ?? "").toLowerCase());
  return "children" in node && node.children.some((child) => hasFenceIn(child, languages));
}

interface PartRange {
  start: number;
  end: number;
  holdsFence: boolean;
}

const FIRST_PROSE_KEY = "prose:0.0";
// Prose moves into the head block by block, under one tail view.
const PROSE_TAIL_KEY = "tail";

function toParts(text: string, ranges: readonly PartRange[]): StreamingMarkdownPart[] {
  let fences = 0;
  let proseSinceFence = 0;
  return ranges.map(({ start, end, holdsFence }) => {
    const key = holdsFence ? `fence:${fences++}` : `prose:${fences}.${proseSinceFence++}`;
    if (holdsFence) proseSinceFence = 0;
    return { key, text: text.slice(start, end), holdsFence };
  });
}

function joinProse(ranges: readonly PartRange[]): PartRange[] {
  const joined: PartRange[] = [];
  for (const range of ranges) {
    const previous = joined.at(-1);
    if (previous && !previous.holdsFence && !range.holdsFence) {
      joined[joined.length - 1] = { ...previous, end: range.end };
    } else {
      joined.push(range);
    }
  }
  return joined;
}

/** A message that never streamed: one document, whose key is that of a streaming message's prose. */
export function unsplitMarkdown(text: string): StreamingMarkdownSplit {
  return { head: [{ key: FIRST_PROSE_KEY, text, holdsFence: false }], tail: null };
}

function sameLanguages(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hasFenceMarkerInRange(source: string, start: number, end: number): boolean {
  const backticks = source.indexOf("```", start);
  if (backticks !== -1 && backticks < end) return true;
  const tildes = source.indexOf("~~~", start);
  return tildes !== -1 && tildes < end;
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
function scanFencedCodeEnd(
  open: string,
  i: number,
  lineEnd: number,
  ch: number,
  fenceLanguages: readonly string[],
): number {
  let fenceLen = 0;
  let j = i;
  while (j < lineEnd && open.charCodeAt(j) === ch) {
    fenceLen++;
    j++;
  }
  if (fenceLen < 3) return -1;
  if (ch === 96 && open.indexOf("`", j) !== -1 && open.indexOf("`", j) < lineEnd) return -1;
  const info = open.slice(j, lineEnd).trim();
  const lang = info.length > 0 ? (info.split(/\s+/)[0]?.toLowerCase() ?? "") : "";
  if (lang === "math" || (fenceLanguages.length > 0 && fenceLanguages.includes(lang))) return -1;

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

function scanFastBlockEnd(
  open: string,
  i: number,
  lineEnd: number,
  spaces: number,
  fenceLanguages: readonly string[],
): number {
  const ch = open.charCodeAt(i);
  if (ch === 35) return scanAtxHeadingEnd(open, i, lineEnd);
  if (ch === 96 || ch === 126) return scanFencedCodeEnd(open, i, lineEnd, ch, fenceLanguages);
  if ((ch === 45 || ch === 42 || ch === 95) && isThematicBreakLine(open, i, lineEnd, ch)) {
    return lineEnd + 1;
  }
  if (
    spaces === 0 &&
    (ch === 45 || ch === 42 || ch === 43) &&
    i + 1 < lineEnd &&
    (open.charCodeAt(i + 1) === 32 || open.charCodeAt(i + 1) === 9)
  ) {
    const end = scanBulletListEnd(open, i, lineEnd, ch);
    if (
      end !== -1 &&
      fenceLanguages.length > 0 &&
      hasFenceMarkerInRange(open, i, Math.min(end, open.length))
    ) {
      return -1;
    }
    return end;
  }
  if (ch === 124 || ch === 62) {
    const end = scanPrefixedBlockEnd(open, lineEnd, ch);
    if (
      end !== -1 &&
      fenceLanguages.length > 0 &&
      hasFenceMarkerInRange(open, i, Math.min(end, open.length))
    ) {
      return -1;
    }
    return end;
  }
  if (isPlainParagraphStarter(ch) && !hasPipeInRange(open, i, lineEnd)) {
    return scanPlainParagraphEnd(open, lineEnd);
  }
  // Any other block starter on the final line of `open` forms a single trailing block.
  if (lineEnd + 1 >= open.length) {
    if (fenceLanguages.length > 0 && hasFenceMarkerInRange(open, i, lineEnd)) return -1;
    return open.length + 1;
  }
  return -1;
}

/**
 * Conservative fast-path block boundary scanner for common CommonMark/GFM constructs when using
 * the default parser. Returns the exact `settled` offset (>= 0) when provably identical to
 * `fromMarkdown` and guaranteed to hold no rendered fence, or `-1` to fall back to `fromMarkdown`.
 */
function tryFastSettle(open: string, fenceLanguages: readonly string[]): number {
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

    const nextPos = scanFastBlockEnd(open, i, lineEnd, spaces, fenceLanguages);
    if (nextPos === -1) return -1;
    blockCount++;
    lastBlockStart = pos;
    if (nextPos > len) break;
    pos = nextPos;
  }

  return blockCount > 1 ? lastBlockStart : 0;
}

/**
 * Splits one growing message into head parts that stay fixed and a tail that changes with each
 * reveal frame. Create one per streaming message, and keep it for the completed message.
 *
 * Only completed lines can close a block, so the boundary moves when a line completes. Blocks
 * before the boundary are closed and need no document context, so each line parses only the
 * source after the boundary, and the work per line stays bounded by the last block. A message with
 * a link definition renders as one document, the way it will when it completes.
 *
 * A closed block with a fence in one of `fenceLanguages` is a part of its own, with the key of the
 * tail that first showed the fence. Completion keeps it, so what the reader did in the fence
 * survives, and joins everything else. Only the language counts: whether a renderer draws or
 * declines the fence is decided once, where the part is drawn.
 */
export function createStreamingMarkdownSplitter(
  parse?: StreamingMarkdownParser,
): (
  text: string,
  options: { fenceLanguages: readonly string[]; streaming: boolean },
) => StreamingMarkdownSplit {
  const isDefaultParser = parse === undefined;
  const activeParse = parse ?? parseBlocks;
  const emptyHead: StreamingMarkdownPart[] = [];
  let completeEnd = 0;
  let completeHasSyntheticNewline = false;
  let closedParts: PartRange[] = [];
  let cachedHead: StreamingMarkdownPart[] = emptyHead;
  let closedFenceCount = 0;
  let closedProseSinceFence = 0;
  let open: PartRange = { start: 0, end: 0, holdsFence: false };
  let hasDefinitions = false;
  let stuckAtHtml = false;
  let htmlScanEnd = 0;
  let firstKey = FIRST_PROSE_KEY;
  let lastText = "";
  let lastStreaming = true;
  let lastLanguages: readonly string[] = [];
  let lastResult: StreamingMarkdownSplit | null = null;

  function reset() {
    closedParts = [];
    cachedHead = emptyHead;
    closedFenceCount = 0;
    closedProseSinceFence = 0;
    open = { start: 0, end: 0, holdsFence: false };
    hasDefinitions = false;
    stuckAtHtml = false;
    htmlScanEnd = 0;
  }

  function appendClosedRange(text: string, range: PartRange, isSealed: boolean): boolean {
    const previous = closedParts.at(-1);
    if (!previous || previous.holdsFence || range.holdsFence || isSealed) {
      closedParts.push(range);
      const key = range.holdsFence
        ? `fence:${closedFenceCount++}`
        : `prose:${closedFenceCount}.${closedProseSinceFence++}`;
      if (range.holdsFence) closedProseSinceFence = 0;
      const part: StreamingMarkdownPart = {
        key,
        text: text.slice(range.start, range.end),
        holdsFence: range.holdsFence,
      };
      cachedHead = cachedHead.length === 0 ? [part] : [...cachedHead, part];
      return false;
    }
    previous.end = range.end;
    const lastIndex = cachedHead.length - 1;
    const prevPart = cachedHead[lastIndex]!;
    const nextHead = cachedHead.slice();
    nextHead[lastIndex] = {
      key: prevPart.key,
      text: text.slice(previous.start, previous.end),
      holdsFence: prevPart.holdsFence,
    };
    cachedHead = nextHead;
    return isSealed;
  }

  function advance(text: string, streaming: boolean, languages: readonly string[]) {
    const nextCompleteEnd = streaming ? text.lastIndexOf("\n") + 1 : text.length + 1;
    const nextSynthetic = !streaming;
    const languagesUnchanged = sameLanguages(languages, lastLanguages);

    if (!languagesUnchanged) {
      reset();
      completeEnd = nextCompleteEnd;
      completeHasSyntheticNewline = nextSynthetic;
      if (nextCompleteEnd === 0) return;
    } else if (completeEnd === 0) {
      if (nextCompleteEnd === 0) return;
      completeEnd = nextCompleteEnd;
      completeHasSyntheticNewline = nextSynthetic;
    } else {
      const prevRealLen = completeHasSyntheticNewline ? completeEnd - 1 : completeEnd;
      const nextRealLen = nextSynthetic ? nextCompleteEnd - 1 : nextCompleteEnd;
      const matchesPrevPrefix =
        nextRealLen >= prevRealLen &&
        (!completeHasSyntheticNewline ||
          (nextSynthetic && nextRealLen === prevRealLen) ||
          (nextRealLen > prevRealLen && text.charCodeAt(prevRealLen) === 10)) &&
        ((text.length >= lastText.length && text.slice(0, lastText.length) === lastText) ||
          text.slice(0, prevRealLen) === lastText.slice(0, prevRealLen));

      if (matchesPrevPrefix) {
        if (nextCompleteEnd === completeEnd && nextSynthetic === completeHasSyntheticNewline) {
          return;
        }
        completeEnd = nextCompleteEnd;
        completeHasSyntheticNewline = nextSynthetic;
        if (hasDefinitions) return;
        if (stuckAtHtml && streaming) {
          const defIdx = text.indexOf("]:", htmlScanEnd);
          const hasNewDef = defIdx !== -1 && defIdx < nextCompleteEnd;
          const hasNewFence =
            !open.holdsFence &&
            languages.length > 0 &&
            hasFenceMarkerInRange(text, htmlScanEnd, nextCompleteEnd);
          if (!hasNewDef && !hasNewFence) {
            htmlScanEnd = nextCompleteEnd;
            return;
          }
        }
      } else {
        // Not an append: nothing settled so far is known to hold.
        reset();
        completeEnd = nextCompleteEnd;
        completeHasSyntheticNewline = nextSynthetic;
        if (nextCompleteEnd === 0) return;
      }
    }

    const boundary = open.start;
    const source = streaming
      ? text.slice(boundary, nextCompleteEnd)
      : `${text.slice(boundary)}\n`;

    if (isDefaultParser && !stuckAtHtml) {
      const fastSettled = tryFastSettle(source, languages);
      if (fastSettled !== -1) {
        if (fastSettled > 0) {
          const lastPart = closedParts.at(-1);
          const isSealed = lastPart !== undefined && boundary - lastPart.start >= HEAD_PART_LENGTH;
          appendClosedRange(
            text,
            { start: boundary, end: boundary + fastSettled, holdsFence: false },
            isSealed,
          );
        }
        open = {
          start: boundary + fastSettled,
          end: boundary + source.length,
          holdsFence: false,
        };
        return;
      }
    }

    const tree = activeParse(source);
    if (tree.children.some(hasDefinition)) {
      reset();
      hasDefinitions = true;
      return;
    }
    const mathSpans = findBlockMathSpans(source);
    const lastPart = closedParts.at(-1);
    let isSealed = lastPart !== undefined && boundary - lastPart.start >= HEAD_PART_LENGTH;
    let settled = 0;
    let firstOpenBlock = 0;
    let hitHtml = false;

    function rangeTo(end: number, nextBlock: number): PartRange {
      const blocks = tree.children.slice(firstOpenBlock, nextBlock);
      const holdsFence =
        languages.length > 0 && blocks.some((block) => hasFenceIn(block, languages));
      // Blank lines after a fence would be drawn as an empty text view below it.
      const contentEnd = holdsFence ? blocks.at(-1)!.position!.end.offset! : end;
      return { start: boundary + settled, end: boundary + contentEnd, holdsFence };
    }

    function close(end: number, nextBlock: number) {
      const range = rangeTo(end, nextBlock);
      isSealed = appendClosedRange(text, range, isSealed);
      settled = end;
      firstOpenBlock = nextBlock;
    }

    for (let index = 0; index < tree.children.length - 1; index++) {
      if (needsDocumentContext(tree.children[index])) {
        hitHtml = true;
        break;
      }
      // mdast starts some nodes after their indentation; the next parser needs it too.
      const nextStart = tree.children[index + 1].position!.start.offset!;
      const splitAt = source.lastIndexOf("\n", nextStart - 1) + 1;
      let crossesMath = false;
      let insideUnclosedMath = false;
      for (const span of mathSpans) {
        if (splitAt > span.start && splitAt < span.end) {
          crossesMath = true;
          if (span.end === Number.POSITIVE_INFINITY) insideUnclosedMath = true;
          break;
        }
      }
      if (insideUnclosedMath) break;
      if (!crossesMath) close(splitAt, index + 1);
    }
    open = rangeTo(source.length, tree.children.length);
    if (isDefaultParser && hitHtml) {
      stuckAtHtml = true;
      htmlScanEnd = nextCompleteEnd;
    }
  }

  function split(text: string, streaming: boolean): StreamingMarkdownSplit {
    if (hasDefinitions) {
      // One document is not parsed for its fences, so it may hold one.
      const whole = { key: firstKey, text, holdsFence: true };
      return streaming ? { head: emptyHead, tail: whole } : { head: [whole], tail: null };
    }
    if (!streaming) {
      return { head: toParts(text, joinProse([...closedParts, open])), tail: null };
    }
    const tailKey = open.holdsFence
      ? `fence:${closedFenceCount}`
      : closedParts.length > 0
        ? PROSE_TAIL_KEY
        : FIRST_PROSE_KEY;
    const tail: StreamingMarkdownPart = {
      key: tailKey,
      text: open.start === 0 ? text : text.slice(open.start),
      holdsFence: open.holdsFence,
    };
    return { head: cachedHead, tail };
  }

  return (text, { fenceLanguages, streaming }) => {
    if (
      lastResult !== null &&
      text === lastText &&
      streaming === lastStreaming &&
      sameLanguages(fenceLanguages, lastLanguages)
    ) {
      return lastResult;
    }
    advance(text, streaming, fenceLanguages);
    const result = split(text, streaming);
    // A definition that arrives later leaves the first part mounted.
    firstKey = (result.head[0] ?? result.tail)?.key ?? FIRST_PROSE_KEY;
    lastText = text;
    lastStreaming = streaming;
    lastLanguages = fenceLanguages;
    lastResult = result;
    return result;
  };
}
