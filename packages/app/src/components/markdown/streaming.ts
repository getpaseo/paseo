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
  parse: StreamingMarkdownParser = parseBlocks,
): (text: string) => StreamingMarkdownSplit {
  let completeLines = "";
  let boundary = 0;
  let partStarts = [0];
  let hasDefinitions = false;

  function advance(lines: string) {
    if (lines === completeLines) return;
    if (!lines.startsWith(completeLines)) {
      // Not an append: nothing settled so far is known to hold.
      boundary = 0;
      partStarts = [0];
      hasDefinitions = false;
    }
    completeLines = lines;
    if (hasDefinitions) return;
    const open = lines.slice(boundary);
    const tree = parse(open);
    if (tree.children.some(hasDefinition)) {
      hasDefinitions = true;
      boundary = 0;
      partStarts = [0];
      return;
    }
    const mathSpans = findBlockMathSpans(open);
    let settled = 0;
    for (let index = 0; index < tree.children.length - 1; index++) {
      if (needsDocumentContext(tree.children[index])) break;
      // mdast starts some nodes after their indentation; the next parser needs it too.
      const nextStart = tree.children[index + 1].position!.start.offset!;
      const splitAt = open.lastIndexOf("\n", nextStart - 1) + 1;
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
      if (!crossesMath) settled = splitAt;
    }
    if (settled === 0) return;
    if (boundary - partStarts[partStarts.length - 1] >= HEAD_PART_LENGTH) partStarts.push(boundary);
    boundary += settled;
  }

  return (text) => {
    advance(text.slice(0, text.lastIndexOf("\n") + 1));
    if (boundary === 0) return { head: [], tail: text };
    const ends = [...partStarts.slice(1), boundary];
    return {
      head: partStarts.map((start, index) => text.slice(start, ends[index])),
      tail: text.slice(boundary),
    };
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
