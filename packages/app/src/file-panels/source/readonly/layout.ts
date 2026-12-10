export const SOURCE_GUTTER_WIDTH = 56;
/** Cap horizontal layer width so minified single-line files do not exceed native surface limits. */
export const MAX_SOURCE_CONTENT_WIDTH = 16_384;
const HORIZONTAL_TRAILING_PADDING = 24;
/** Generous advance ratio so monospace fonts (SF Mono, Menlo, Roboto Mono) never wrap early. */
const MONO_CHAR_WIDTH_RATIO = 0.68;
const TAB_WIDTH = 4;

/** Approximate display columns for a single line, treating tabs and wide CJK/emoji glyphs conservatively. */
export function lineVisualColumns(line: string): number {
  let columns = 0;
  for (const char of line) {
    if (char === "\t") {
      columns += TAB_WIDTH - (columns % TAB_WIDTH);
      continue;
    }
    const codePoint = char.codePointAt(0) ?? 0;
    columns += codePoint >= 0x1100 ? 2 : 1;
  }
  return columns;
}

export function sourceLineHeight(codeFontSize: number): number {
  return Math.ceil(codeFontSize * 1.45);
}

/** Width of the horizontally scrollable code column (gutter sits outside it). */
export function measureSourceCodeWidth(input: {
  content: string;
  codeFontSize: number;
  viewportWidth: number;
}): number {
  let maxColumns = 0;
  let lineStart = 0;
  const { content } = input;
  for (let index = 0; index <= content.length; index += 1) {
    if (index === content.length || content.charCodeAt(index) === 10) {
      const end = index > lineStart && content.charCodeAt(index - 1) === 13 ? index - 1 : index;
      const columns = lineVisualColumns(content.slice(lineStart, end));
      if (columns > maxColumns) maxColumns = columns;
      lineStart = index + 1;
    }
  }
  const availableWidth = Math.max(0, input.viewportWidth - SOURCE_GUTTER_WIDTH);
  const estimatedWidth =
    Math.ceil(maxColumns * input.codeFontSize * MONO_CHAR_WIDTH_RATIO) +
    HORIZONTAL_TRAILING_PADDING;
  return Math.min(MAX_SOURCE_CONTENT_WIDTH, Math.max(availableWidth, estimatedWidth));
}

export interface VisibleLineRange {
  start: number;
  end: number;
}

/**
 * Bucketed visible line window for virtualizing fixed-height unwrapped source rows.
 * Bucketing avoids React re-renders on every scroll frame while overscan keeps a buffer ready.
 */
export function computeVisibleLineRange(input: {
  scrollY: number;
  viewportHeight: number;
  lineHeight: number;
  lineCount: number;
  overscan?: number;
  bucketSize?: number;
}): VisibleLineRange {
  if (input.lineCount <= 0 || input.lineHeight <= 0) {
    return { start: 0, end: 0 };
  }
  const overscan = input.overscan ?? 50;
  const bucketSize = input.bucketSize ?? 20;
  const firstVisible = Math.floor(Math.max(0, input.scrollY) / input.lineHeight);
  const bucket = Math.floor(firstVisible / bucketSize) * bucketSize;
  const visibleCount = Math.ceil((input.viewportHeight || 800) / input.lineHeight);
  const start = Math.max(0, bucket - overscan);
  const end = Math.min(input.lineCount, bucket + visibleCount + bucketSize + overscan);
  return { start, end };
}

export interface HorizontalIndicatorMetrics {
  visible: boolean;
  maxScrollX: number;
  thumbWidth: number;
  maxThumbX: number;
}

const INDICATOR_HORIZONTAL_INSET = 4;
const INDICATOR_MIN_THUMB_WIDTH = 32;

/** Metrics for the viewport-pinned horizontal scrollbar thumb over the code column. */
export function computeHorizontalIndicatorMetrics(input: {
  viewportWidth: number;
  codeWidth: number;
}): HorizontalIndicatorMetrics {
  const availableCodeWidth = Math.max(0, input.viewportWidth - SOURCE_GUTTER_WIDTH);
  const maxScrollX = Math.max(0, input.codeWidth - availableCodeWidth);
  if (availableCodeWidth <= 0 || maxScrollX <= 1) {
    return { visible: false, maxScrollX: 0, thumbWidth: 0, maxThumbX: 0 };
  }
  const trackWidth = Math.max(0, availableCodeWidth - INDICATOR_HORIZONTAL_INSET * 2);
  const thumbWidth = Math.min(
    trackWidth,
    Math.max(
      INDICATOR_MIN_THUMB_WIDTH,
      Math.round(trackWidth * (availableCodeWidth / input.codeWidth)),
    ),
  );
  const maxThumbX = Math.max(0, trackWidth - thumbWidth);
  return { visible: true, maxScrollX, thumbWidth, maxThumbX };
}
