import { CHIP_HEIGHT } from "@/components/compact-attachments/geometry";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import { LRUCache } from "@/utils/lru-cache";

/** A prompt whose body is taller than this draws cut to it, above a "Show more" control. */
export const USER_MESSAGE_PREVIEW_HEIGHT = 240;
// One small line of text for the collapsed control.
export const USER_MESSAGE_COLLAPSED_HEIGHT = USER_MESSAGE_PREVIEW_HEIGHT + 18;

// Plain-text geometry shared with `initial-row-estimate.ts` (`fontSize: theme.fontSize.content = 15`,
// `lineHeight ≈ 21`) and `userMessageStylesheet.bubble` inside `AgentStreamView`.
export const USER_MESSAGE_LINE_HEIGHT = 21;
export const USER_MESSAGE_GLYPH_WIDTH = 7.5;
export const USER_MESSAGE_MIN_CHARS_PER_LINE = 20;
const MIN_TEXT_WIDTH = 120;
// Stream column horizontal padding (40) + bubble horizontal padding (32).
export const USER_MESSAGE_COLUMN_PADDING = 40;
export const USER_MESSAGE_BUBBLE_PADDING = 32;
const USER_MESSAGE_HORIZONTAL_CHROME = USER_MESSAGE_COLUMN_PADDING + USER_MESSAGE_BUBBLE_PADDING;
// Spacing below `CompactAttachments` when text follows (`spacing[2] = 8`).
const ATTACHMENT_TEXT_GAP = 8;

const previewOverflowCache = new LRUCache<string, boolean>(256);

/** Estimates the available text width inside a user message bubble from the viewport width. */
export function resolveUserMessageTextWidth(
  viewportWidth: number,
  contentMaxWidth: number = DEFAULT_CONTENT_MAX_WIDTH,
): number {
  const columnWidth = Math.min(viewportWidth, contentMaxWidth);
  return Math.max(MIN_TEXT_WIDTH, columnWidth - USER_MESSAGE_HORIZONTAL_CHROME);
}

/**
 * Estimates whether a user message body exceeds `USER_MESSAGE_PREVIEW_HEIGHT` at render time so
 * `MessagePreview` can paint the gradient scrim and `"Show more"` control on the very first frame
 * without triggering a synchronous `useLayoutEffect` `setState` (which leaks passive effects into
 * a split workspace-switch commit).
 *
 * Scans plain-text lines verbatim (matching `PromptText` / `AppearanceText`) and stops as soon as
 * the accumulated height crosses `USER_MESSAGE_PREVIEW_HEIGHT`.
 */
export function estimateUserMessageOverflow(input: {
  text: string;
  hasAttachments: boolean;
  textWidth: number;
  fontScale?: number;
}): boolean {
  const fontScale = input.fontScale && input.fontScale > 0 ? input.fontScale : 1;
  const lineHeight = USER_MESSAGE_LINE_HEIGHT * fontScale;
  const charsPerLine = Math.max(
    USER_MESSAGE_MIN_CHARS_PER_LINE,
    Math.floor(input.textWidth / (USER_MESSAGE_GLYPH_WIDTH * fontScale)),
  );
  const hasText = input.text.trim().length > 0;
  let height = input.hasAttachments ? CHIP_HEIGHT + (hasText ? ATTACHMENT_TEXT_GAP : 0) : 0;
  if (!hasText) {
    return height > USER_MESSAGE_PREVIEW_HEIGHT;
  }

  const { text } = input;
  let lineUnits = 0;
  for (let i = 0; i <= text.length; i += 1) {
    const code = i < text.length ? text.charCodeAt(i) : 10;
    if (code === 10) {
      const wrappedLines = Math.max(1, Math.ceil(lineUnits / charsPerLine));
      height += wrappedLines * lineHeight;
      if (height > USER_MESSAGE_PREVIEW_HEIGHT) {
        return true;
      }
      lineUnits = 0;
      continue;
    }
    if (code === 13) continue;
    // Count surrogate pairs (emoji) and CJK/fullwidth glyphs as two Latin glyph units.
    if (code >= 0xd800 && code <= 0xdbff) {
      lineUnits += 2;
      i += 1;
    } else if (code >= 0x2e80) {
      lineUnits += 2;
    } else {
      lineUnits += 1;
    }
  }
  return height > USER_MESSAGE_PREVIEW_HEIGHT;
}

/** Width-and-font-scale-bucketed cache key for a user message's measured overflow state. */
export function buildPreviewOverflowCacheKey(input: {
  itemId: string;
  textLength: number;
  hasAttachments: boolean;
  textWidth: number;
  fontScale?: number;
}): string {
  const fontScaleBucket = Math.round(
    (input.fontScale && input.fontScale > 0 ? input.fontScale : 1) * 100,
  );
  const widthBucket = Math.round(input.textWidth / 16);
  return `${input.itemId}:${input.textLength}:${input.hasAttachments ? 1 : 0}:${widthBucket}:${fontScaleBucket}`;
}

/**
 * Returns the remembered exact overflow measurement when available for this message and width
 * bucket, otherwise falls back to the deterministic render-time plain-text estimate.
 */
export function resolveInitialMessagePreviewOverflow(input: {
  cacheKey: string;
  text: string;
  hasAttachments: boolean;
  textWidth: number;
  fontScale?: number;
}): boolean {
  const remembered = previewOverflowCache.peek(input.cacheKey);
  if (remembered !== undefined) return remembered;
  return estimateUserMessageOverflow(input);
}

/** Records the exact measured overflow state for future mounts and revisits at the same width. */
export function rememberMessagePreviewOverflow(cacheKey: string, overflowing: boolean): void {
  previewOverflowCache.set(cacheKey, overflowing);
}
