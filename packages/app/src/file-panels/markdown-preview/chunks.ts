import {
  checkFenceContainerExit,
  classifyBlockLine,
  createBlockScanState,
  findLineEnd,
  isClosingFenceAt,
  type BlockLine,
} from "@/components/markdown/block-scan";
import { findBlockMathSpans } from "@/components/markdown/math";
import { hasMarkdownDefinition, hasPairedMarkdownHtml } from "./document-context";

// UTF-16 lengths, matching the renderer input. Small files never enter the scanner.
export const MARKDOWN_PREVIEW_CHUNK_THRESHOLD = 32 * 1024;
const TARGET_CHUNK_LENGTH = 6 * 1024;

export interface MarkdownPreviewChunk {
  key: string;
  text: string;
}

/**
 * Linear, lossless block scan. A blank line followed by a new top-level block is safe;
 * blank lines within lists, quotes, code, tables and display math are not boundaries.
 * Definitions and paired HTML require document-wide normalization, so retain the original
 * renderer for those documents rather than silently changing their meaning.
 * An indivisible block can exceed the target size.
 */
export function splitMarkdownPreview(source: string): MarkdownPreviewChunk[] | null {
  if (source.length < MARKDOWN_PREVIEW_CHUNK_THRESHOLD) return null;
  const state = createBlockScanState();
  const math = findBlockMathSpans(source);
  let mathIndex = 0;
  let fence: Extract<BlockLine, { kind: "fence" }> | null = null;
  let previousBlank = false;
  let start = 0;
  const parts: string[] = [];

  for (let offset = 0; offset < source.length; ) {
    const { contentEnd, nextLineStart } = findLineEnd(source, offset);
    const text = source.slice(offset, contentEnd);
    if (fence) {
      const exit = checkFenceContainerExit(
        source,
        offset,
        contentEnd,
        fence.quoteDepth,
        fence.listMinIndent,
      );
      if (!exit.exited) {
        if (
          isClosingFenceAt(
            source,
            exit.afterQuotes,
            contentEnd,
            fence.maxCloseIndent,
            fence.char,
            fence.length,
          )
        )
          fence = null;
        previousBlank = false;
        offset = nextLineStart;
        continue;
      }
      fence = null;
    }
    const line = classifyBlockLine(state, source, offset, contentEnd);
    // Keep document-global definitions and paired HTML out of independent chunks.
    if (
      line.kind === "text" &&
      (hasMarkdownDefinition(source, line, contentEnd) || hasPairedMarkdownHtml(text))
    )
      return null;
    while (mathIndex < math.length && math[mathIndex].end <= offset) mathIndex++;
    const insideMath =
      mathIndex < math.length && math[mathIndex].start < offset && offset < math[mathIndex].end;
    if (
      previousBlank &&
      isTopLevelBlock(line) &&
      !insideMath &&
      offset - start >= TARGET_CHUNK_LENGTH
    ) {
      parts.push(source.slice(start, offset));
      start = offset;
    }
    if (line.kind === "fence") fence = line;
    previousBlank = line.kind === "blank" && line.quoteDepth === 0;
    offset = nextLineStart;
  }
  parts.push(source.slice(start));
  if (parts.length < 2) return null;
  const occurrences = new Map<string, number>();
  return parts.map((text) => {
    const occurrence = occurrences.get(text) ?? 0;
    occurrences.set(text, occurrence + 1);
    // Exact content identity avoids hash collisions and keeps unchanged rows mounted
    // after an edit shifts their source offsets. Keys are never emitted into the DOM.
    return { key: `${occurrence}:${text}`, text };
  });
}

function isTopLevelBlock(line: BlockLine): boolean {
  return (
    line.quoteDepth === 0 &&
    ((line.kind === "text" && line.containerIndent === 0) ||
      (line.kind === "fence" && !line.inList))
  );
}
