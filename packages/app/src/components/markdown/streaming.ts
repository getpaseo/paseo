import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { Code, Nodes, Root } from "mdast";
import type { CodeFenceRegistry } from "./fence";
import { findBlockMathSpans } from "./math";

export {
  createStreamingMarkdownStabilizer,
  PENDING_MARKDOWN_LINK,
  stabilizeStreamingMarkdown,
} from "./streaming-stabilize";

export interface StreamingMarkdownPart {
  /** Where the part starts in the message, which never changes while the message grows. */
  start: number;
  text: string;
  /** Whether a renderer draws one of its fences, which then has state to keep. */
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

function codeBlocksIn(node: Nodes): Code[] {
  if (node.type === "code") return [node];
  return "children" in node ? node.children.flatMap(codeBlocksIn) : [];
}

/** Whether a renderer could draw the block, whatever it makes of the code that arrived so far. */
function isInRendererLanguage(code: Code, registry: CodeFenceRegistry): boolean {
  return registry.languages().includes((code.lang ?? "").toLowerCase());
}

function isDrawn(code: Code, registry: CodeFenceRegistry): boolean {
  return (
    registry.render({ code: code.value, language: code.lang ?? "", phase: "complete" }) !== null
  );
}

type PartRange = Omit<StreamingMarkdownPart, "text">;

/**
 * Splits one growing message into head parts that stay fixed and a tail that changes with each
 * reveal frame. Create one per streaming message, and keep it for the completed message.
 *
 * Only completed lines can close a block, so the boundary moves when a line completes. Blocks
 * before the boundary are closed and need no document context, so each line parses only the
 * source after the boundary, and the work per line stays bounded by the last block. A message with
 * a link definition renders as one document, the way it will when it completes.
 *
 * A closed block with a rendered fence is a part of its own. It starts where the tail that first
 * showed the fence started, and completion keeps it, so what the reader did in the fence survives.
 * Completion joins everything else.
 */
export function createStreamingMarkdownSplitter(
  parse: StreamingMarkdownParser = parseBlocks,
): (
  text: string,
  options: { registry: CodeFenceRegistry; streaming: boolean },
) => StreamingMarkdownSplit {
  let completeLines = "";
  let boundary = 0;
  let closedParts: PartRange[] = [];
  let openCodeBlocks: Code[] = [];
  let hasDefinitions = false;

  function reset() {
    boundary = 0;
    closedParts = [];
    openCodeBlocks = [];
  }

  function advance(lines: string, registry: CodeFenceRegistry) {
    if (lines === completeLines) return;
    if (!lines.startsWith(completeLines)) {
      // Not an append: nothing settled so far is known to hold.
      reset();
      hasDefinitions = false;
    }
    completeLines = lines;
    if (hasDefinitions) return;
    const open = lines.slice(boundary);
    const tree = parse(open);
    if (tree.children.some(hasDefinition)) {
      hasDefinitions = true;
      reset();
      return;
    }
    const mathSpans = findBlockMathSpans(open);
    const lastPart = closedParts.at(-1);
    let isSealed = lastPart !== undefined && boundary - lastPart.start >= HEAD_PART_LENGTH;
    let settled = 0;
    let firstOpenBlock = 0;

    function close(end: number, nextBlock: number) {
      const holdsFence = tree.children
        .slice(firstOpenBlock, nextBlock)
        .flatMap(codeBlocksIn)
        .some((code) => isDrawn(code, registry));
      const previous = closedParts.at(-1);
      if (!previous || previous.holdsFence || holdsFence || isSealed) {
        closedParts.push({ start: boundary + settled, holdsFence });
        isSealed = false;
      }
      settled = end;
      firstOpenBlock = nextBlock;
    }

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
      if (!crossesMath) close(splitAt, index + 1);
    }
    boundary += settled;
    openCodeBlocks = tree.children.slice(firstOpenBlock).flatMap(codeBlocksIn);
  }

  function withText(text: string, parts: PartRange[], end: number): StreamingMarkdownPart[] {
    return parts.map(({ start, holdsFence }, index) => ({
      start,
      holdsFence,
      text: text.slice(start, parts[index + 1]?.start ?? end),
    }));
  }

  return (text, { registry, streaming }) => {
    // The last line of a completed message is complete without a line ending.
    advance(streaming ? text.slice(0, text.lastIndexOf("\n") + 1) : `${text}\n`, registry);
    // One document is not parsed for its fences, so it may hold one.
    const openHoldsFence = (isHeld: typeof isDrawn) =>
      hasDefinitions || openCodeBlocks.some((code) => isHeld(code, registry));
    if (streaming) {
      // A renderer can decline a fence until its code is whole. Its language already says that
      // this tail is the one to keep.
      const tail = { start: boundary, holdsFence: openHoldsFence(isInRendererLanguage) };
      return {
        head: withText(text, closedParts, boundary),
        tail: { ...tail, text: text.slice(boundary) },
      };
    }
    const parts = [...closedParts, { start: boundary, holdsFence: openHoldsFence(isDrawn) }];
    const joined = parts.filter(
      (part, index) => index === 0 || part.holdsFence || parts[index - 1].holdsFence,
    );
    return { head: withText(text, joined, text.length), tail: null };
  };
}
