import {
  USER_MESSAGE_BUBBLE_PADDING,
  USER_MESSAGE_COLLAPSED_HEIGHT,
  USER_MESSAGE_COLUMN_PADDING,
  USER_MESSAGE_GLYPH_WIDTH,
  USER_MESSAGE_LINE_HEIGHT,
  USER_MESSAGE_MIN_CHARS_PER_LINE,
  USER_MESSAGE_PREVIEW_HEIGHT,
} from "@/components/user-message/preview-height";
import { MARKDOWN_BLOCK_GAP } from "@/styles/density";
import { LRUCache } from "@/utils/lru-cache";
import type { StreamItem } from "@/types/stream";

// Row geometry as a phone draws it: the message styles in `components/message.tsx` and the markdown
// styles. The estimate only has to be close; every row is measured once it mounts.
const LINE_HEIGHT = USER_MESSAGE_LINE_HEIGHT;
const GLYPH_WIDTH = USER_MESSAGE_GLYPH_WIDTH;
const MIN_CHARS_PER_LINE = USER_MESSAGE_MIN_CHARS_PER_LINE;
// The list's padding and the row's, both sides.
const COLUMN_PADDING = USER_MESSAGE_COLUMN_PADDING;
const ASSISTANT_PADDING = 24;
const CODE_BLOCK_PADDING = 24;
// The bubble's vertical padding, the copy and time row, and the gap to the next row.
const USER_CHROME_HEIGHT = 80;
const USER_BUBBLE_PADDING = USER_MESSAGE_BUBBLE_PADDING;
// Bounds the scan of a very long message.
const MAX_TEXT_HEIGHT = 4000;
const PLUGIN_CHARS_PER_DP = 4;
const PLUGIN_MIN_HEIGHT = 240;
const PLUGIN_MAX_HEIGHT = 480;
const COMPACT_ROW_HEIGHT = 32;

/**
 * Walks the source lines of a message the way they are laid out: prose wraps to the column, a
 * blank line separates two blocks, and code and table rows scroll sideways without wrapping.
 */
function estimateTextHeight(text: string, width: number): number {
  const charsPerLine = Math.max(MIN_CHARS_PER_LINE, Math.floor(width / GLYPH_WIDTH));
  let height = 0;
  let inCodeBlock = false;
  let blockEnded = false;
  let start = 0;
  while (start <= text.length && height < MAX_TEXT_HEIGHT) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end).trim();
    start = end + 1;
    const isFence = line.startsWith("```");
    if (!inCodeBlock && line === "") {
      blockEnded = height > 0;
      continue;
    }
    if (blockEnded) {
      height += MARKDOWN_BLOCK_GAP.compact;
      blockEnded = false;
    }
    if (isFence) {
      if (!inCodeBlock) height += CODE_BLOCK_PADDING;
      inCodeBlock = !inCodeBlock;
    } else if (inCodeBlock || line.startsWith("|")) {
      height += LINE_HEIGHT;
    } else {
      height += Math.ceil(line.length / charsPerLine) * LINE_HEIGHT;
    }
  }
  return Math.min(MAX_TEXT_HEIGHT, Math.max(LINE_HEIGHT, height));
}

/** A long prompt mounts collapsed, so its row is no taller than the preview and its control. */
function estimateUserBodyHeight(text: string, width: number): number {
  const height = estimateTextHeight(text, width);
  if (height <= USER_MESSAGE_PREVIEW_HEIGHT) return height;
  return USER_MESSAGE_COLLAPSED_HEIGHT;
}

/**
 * Provides a content-aware initial height estimate for unmeasured stream rows before LegendList
 * lays them out. An estimate far below the real height leaves the native content too short to
 * scroll to the end until the rows are measured; far above it, too few rows mount.
 */
export function estimateInitialStreamItemHeight(
  item: StreamItem,
  columnWidth: number,
): number | undefined {
  const textWidth = columnWidth - COLUMN_PADDING;
  switch (item.kind) {
    case "assistant_message":
      return ASSISTANT_PADDING + estimateTextHeight(item.text, textWidth);
    case "user_message":
      return (
        USER_CHROME_HEIGHT + estimateUserBodyHeight(item.text, textWidth - USER_BUBBLE_PADDING)
      );
    case "turn_summary":
    case "tool_call":
    case "thought":
      return COMPACT_ROW_HEIGHT;
    case "plugin": {
      const sourceTextLength =
        item.source?.kind === "assistant_message" || item.source?.kind === "user_message"
          ? item.source.text.length
          : 0;
      return Math.min(
        PLUGIN_MAX_HEIGHT,
        Math.max(PLUGIN_MIN_HEIGHT, Math.ceil(sourceTextLength / PLUGIN_CHARS_PER_DP)),
      );
    }
    default:
      return undefined;
  }
}

// A row's full height includes its neighbours' spacing and any turn actions. Keep the
// list's measurement as an estimate only. A revisit still measures every mounted row.
export function createInitialRowEstimates(capacity: number) {
  const heights = new LRUCache<string, number>(capacity);
  function key(agentId: string, width: number, item: StreamItem) {
    const length =
      item.kind === "assistant_message" || item.kind === "user_message" ? item.text.length : 0;
    return `${agentId}:${width}:${item.kind}:${length}:${item.id}`;
  }
  return {
    estimate(agentId: string, width: number, item: StreamItem) {
      return (
        heights.peek(key(agentId, width, item)) ?? estimateInitialStreamItemHeight(item, width)
      );
    },
    noteMeasured(agentId: string, width: number, item: StreamItem, height: number) {
      if (height > 0) heights.set(key(agentId, width, item), height);
    },
  };
}
