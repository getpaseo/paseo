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

const parseBlocks: StreamingMarkdownParser = (completeLines) =>
  fromMarkdown(completeLines, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  });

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
  parse: StreamingMarkdownParser = parseBlocks,
): (
  text: string,
  options: { fenceLanguages: readonly string[]; streaming: boolean },
) => StreamingMarkdownSplit {
  let completeLines = "";
  let closedParts: PartRange[] = [];
  let open: PartRange = { start: 0, end: 0, holdsFence: false };
  let hasDefinitions = false;
  let firstKey = FIRST_PROSE_KEY;

  function reset() {
    closedParts = [];
    open = { start: 0, end: 0, holdsFence: false };
  }

  function advance(lines: string, languages: readonly string[]) {
    if (lines === completeLines) return;
    if (!lines.startsWith(completeLines)) {
      // Not an append: nothing settled so far is known to hold.
      reset();
      hasDefinitions = false;
    }
    completeLines = lines;
    if (hasDefinitions) return;
    const boundary = open.start;
    const source = lines.slice(boundary);
    const tree = parse(source);
    if (tree.children.some(hasDefinition)) {
      hasDefinitions = true;
      reset();
      return;
    }
    const mathSpans = findBlockMathSpans(source);
    const lastPart = closedParts.at(-1);
    let isSealed = lastPart !== undefined && boundary - lastPart.start >= HEAD_PART_LENGTH;
    let settled = 0;
    let firstOpenBlock = 0;

    function rangeTo(end: number, nextBlock: number): PartRange {
      const blocks = tree.children.slice(firstOpenBlock, nextBlock);
      const holdsFence = blocks.some((block) => hasFenceIn(block, languages));
      // Blank lines after a fence would be drawn as an empty text view below it.
      const contentEnd = holdsFence ? blocks.at(-1)!.position!.end.offset! : end;
      return { start: boundary + settled, end: boundary + contentEnd, holdsFence };
    }

    function close(end: number, nextBlock: number) {
      const range = rangeTo(end, nextBlock);
      const previous = closedParts.at(-1);
      if (!previous || previous.holdsFence || range.holdsFence || isSealed) {
        closedParts.push(range);
        isSealed = false;
      } else {
        previous.end = range.end;
      }
      settled = end;
      firstOpenBlock = nextBlock;
    }

    for (let index = 0; index < tree.children.length - 1; index++) {
      if (needsDocumentContext(tree.children[index])) break;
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
  }

  function split(text: string, streaming: boolean): StreamingMarkdownSplit {
    if (hasDefinitions) {
      // One document is not parsed for its fences, so it may hold one.
      const whole = { key: firstKey, text, holdsFence: true };
      return streaming ? { head: [], tail: whole } : { head: [whole], tail: null };
    }
    if (!streaming) {
      return { head: toParts(text, joinProse([...closedParts, open])), tail: null };
    }
    const head = toParts(text, [...closedParts, { ...open, end: text.length }]);
    const tail = head.pop()!;
    const isLaterProse = head.length > 0 && !tail.holdsFence;
    return { head, tail: isLaterProse ? { ...tail, key: PROSE_TAIL_KEY } : tail };
  }

  return (text, { fenceLanguages, streaming }) => {
    // The last line of a completed message is complete without a line ending.
    advance(streaming ? text.slice(0, text.lastIndexOf("\n") + 1) : `${text}\n`, fenceLanguages);
    const result = split(text, streaming);
    // A definition that arrives later leaves the first part mounted.
    firstKey = (result.head[0] ?? result.tail)?.key ?? FIRST_PROSE_KEY;
    return result;
  };
}

/**
 * Splits a long completed Markdown document into bounded top-level block chunks so Android
 * TextView does not build and draw a single multi-thousand-pixel DynamicLayout in one frame.
 * Returns a single-element array when the document is short, has link reference definitions, or
 * contains raw HTML that needs document-wide context.
 */
export function splitLongCompletedMarkdown(
  text: string,
  maxChunkLength = HEAD_PART_LENGTH,
  parse: StreamingMarkdownParser = parseBlocks,
): string[] {
  if (text.length <= maxChunkLength) return [text];
  const tree = parse(text);
  if (tree.children.length <= 1 || tree.children.some(hasDefinition)) {
    return [text];
  }
  const chunks: string[] = [];
  let chunkStart = 0;
  for (let index = 0; index < tree.children.length - 1; index++) {
    if (needsDocumentContext(tree.children[index])) {
      break;
    }
    const nextStart = tree.children[index + 1].position?.start.offset;
    if (nextStart === undefined) continue;
    const boundary = text.lastIndexOf("\n", nextStart - 1) + 1;
    if (boundary > chunkStart && boundary - chunkStart >= maxChunkLength) {
      chunks.push(text.slice(chunkStart, boundary));
      chunkStart = boundary;
    }
  }
  if (chunkStart === 0) return [text];
  chunks.push(text.slice(chunkStart));
  return chunks;
}
