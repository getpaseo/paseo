import type { AgentTimelinePromptIndexPayload } from "@getpaseo/client/internal/daemon-client";
import {
  CHAT_OUTLINE_LIST_HEIGHT,
  CHAT_OUTLINE_LIST_PADDING_Y,
  CHAT_OUTLINE_LIST_ROW_HEIGHT,
  CHAT_OUTLINE_LIST_VIEWPORT_MARGIN,
  CHAT_OUTLINE_LIST_VISIBLE_ROWS,
  CHAT_OUTLINE_LIST_WIDTH,
  CHAT_OUTLINE_MAX_TICKS,
  CHAT_OUTLINE_POPOVER_GAP,
} from "./geometry";

export { CHAT_OUTLINE_MAX_TICKS };

export type ChatOutlinePrompt = AgentTimelinePromptIndexPayload["prompts"][number];

export interface ChatOutlineTickRange {
  tickIndex: number;
  start: number;
  end: number;
}

export function shouldAcceptPromptIndexEpoch(timelineEpoch: string, indexEpoch: string): boolean {
  return timelineEpoch === indexEpoch;
}

function readEventPointerType(event: unknown): string {
  if (typeof event !== "object" || event === null) return "";
  const direct = Reflect.get(event, "pointerType");
  if (typeof direct === "string" && direct.length > 0) return direct;
  const nativeEvent = Reflect.get(event, "nativeEvent");
  if (typeof nativeEvent === "object" && nativeEvent !== null) {
    const nativeType = Reflect.get(nativeEvent, "pointerType");
    if (typeof nativeType === "string" && nativeType.length > 0) return nativeType;
  }
  return "";
}

function isTouchRecord(record: unknown): boolean {
  if (typeof record !== "object" || record === null) return false;
  if (Reflect.get(record, "pointerType") === "touch") return true;
  const type = Reflect.get(record, "type");
  if (typeof type === "string" && type.startsWith("touch")) return true;
  const sourceCapabilities = Reflect.get(record, "sourceCapabilities");
  return (
    typeof sourceCapabilities === "object" &&
    sourceCapabilities !== null &&
    Reflect.get(sourceCapabilities, "firesTouchEvents") === true
  );
}

function isPointerClickEvent(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  const nativeEvent = Reflect.get(event, "nativeEvent");
  const detail =
    typeof nativeEvent === "object" && nativeEvent !== null
      ? Reflect.get(nativeEvent, "detail")
      : Reflect.get(event, "detail");
  return typeof detail === "number" && detail > 0;
}

/**
 * Identifies touch taps on a capped tick so touch opens the outline list while mouse,
 * trackpad (`pointerType: "mouse"` even when `!finePointer`), and keyboard activations jump.
 */
export function isTouchOutlinePress(event: unknown, finePointer: boolean): boolean {
  if (typeof event !== "object" || event === null) return false;
  if (isTouchRecord(event) || isTouchRecord(Reflect.get(event, "nativeEvent"))) return true;
  const pointerType = readEventPointerType(event);
  return pointerType === "" && !finePointer && isPointerClickEvent(event);
}

export function isLongChatOutline(promptCount: number): boolean {
  return promptCount > CHAT_OUTLINE_MAX_TICKS;
}

/**
 * Partitions `promptCount` prompts across `tickCount` proportional ticks so tick `k` covers
 * `[floor(k * n / K), floor((k + 1) * n / K))`.
 */
export function resolveChatOutlineTickRange(
  tickIndex: number,
  promptCount: number,
  tickCount = CHAT_OUTLINE_MAX_TICKS,
): ChatOutlineTickRange {
  if (promptCount <= 0 || tickCount <= 0) {
    return { tickIndex: 0, start: 0, end: 0 };
  }
  const clampedTick = Math.max(0, Math.min(tickCount - 1, tickIndex));
  const start = Math.floor((clampedTick * promptCount) / tickCount);
  const end = Math.floor(((clampedTick + 1) * promptCount) / tickCount);
  return { tickIndex: clampedTick, start, end };
}

/**
 * Finds the 24-tick bucket that contains `activePromptIndex` in `O(1)` integer arithmetic.
 * Returns `null` when there is no active prompt or the index is out of bounds.
 */
export function resolveActiveChatOutlineTick(
  activePromptIndex: number,
  promptCount: number,
  tickCount = CHAT_OUTLINE_MAX_TICKS,
): number | null {
  if (
    promptCount <= 0 ||
    tickCount <= 0 ||
    activePromptIndex < 0 ||
    activePromptIndex >= promptCount
  ) {
    return null;
  }
  const tick = Math.floor(((activePromptIndex + 1) * tickCount - 1) / promptCount);
  return Math.max(0, Math.min(tickCount - 1, tick));
}

/**
 * Representative prompt index when clicking a range tick directly on the rail: endpoints jump
 * to the first/last prompt, and intermediate ticks jump to the center of their range.
 */
export function resolveTickRepresentativePromptIndex(
  tickIndex: number,
  promptCount: number,
  tickCount = CHAT_OUTLINE_MAX_TICKS,
): number | null {
  if (promptCount <= 0 || tickCount <= 0) {
    return null;
  }
  const clampedTick = Math.max(0, Math.min(tickCount - 1, tickIndex));
  if (clampedTick === 0) {
    return 0;
  }
  if (clampedTick === tickCount - 1) {
    return promptCount - 1;
  }
  const { start, end } = resolveChatOutlineTickRange(clampedTick, promptCount, tickCount);
  if (end <= start) {
    return Math.min(promptCount - 1, start);
  }
  return Math.floor((start + end - 1) / 2);
}

export function resolveOutlineListCenterIndex(range: ChatOutlineTickRange): number {
  if (range.end <= range.start) {
    return range.start;
  }
  return (range.start + range.end - 1) / 2;
}

const WHEEL_DELTA_MODE_LINE = 1;
const WHEEL_DELTA_MODE_PAGE = 2;

export function resolveWheelScrollDeltaY(input: {
  deltaY: number;
  deltaMode: number;
  rowHeight?: number;
  viewportHeight?: number;
}): number {
  const rowHeight = input.rowHeight ?? CHAT_OUTLINE_LIST_ROW_HEIGHT;
  const viewportHeight = input.viewportHeight ?? CHAT_OUTLINE_LIST_HEIGHT;
  if (input.deltaMode === WHEEL_DELTA_MODE_LINE) {
    return input.deltaY * rowHeight;
  }
  if (input.deltaMode === WHEEL_DELTA_MODE_PAGE) {
    return input.deltaY * viewportHeight;
  }
  return input.deltaY;
}

export function computeOutlineListScrollTop(input: {
  targetPromptIndex: number;
  promptCount: number;
  rowHeight?: number;
  visibleRows?: number;
  listHeight?: number;
  paddingY?: number;
}): number {
  const rowHeight = input.rowHeight ?? CHAT_OUTLINE_LIST_ROW_HEIGHT;
  const visibleRows = input.visibleRows ?? CHAT_OUTLINE_LIST_VISIBLE_ROWS;
  const paddingY = input.paddingY ?? CHAT_OUTLINE_LIST_PADDING_Y;
  const listHeight = input.listHeight ?? visibleRows * rowHeight + paddingY * 2;
  const fullListHeight = visibleRows * rowHeight + paddingY * 2;
  const contentHeight = input.promptCount * rowHeight + paddingY * 2;
  const maxScrollTop = Math.max(0, contentHeight - listHeight);
  if (listHeight >= fullListHeight) {
    const rawScrollTop = Math.round(input.targetPromptIndex - (visibleRows - 1) / 2) * rowHeight;
    return Math.max(0, Math.min(maxScrollTop, rawScrollTop));
  }
  const rawScrollTop = Math.round(
    paddingY + (input.targetPromptIndex + 0.5) * rowHeight - listHeight / 2,
  );
  return Math.max(0, Math.min(maxScrollTop, rawScrollTop));
}

export function computeOutlineListPopoverPosition(input: {
  railRect: { right: number; top: number; height: number };
  viewportRect: { top: number; bottom: number; right?: number };
  popoverWidth?: number;
  popoverHeight?: number;
  gap?: number;
  margin?: number;
}): { left: number; top: number; height: number } {
  const popoverWidth = input.popoverWidth ?? CHAT_OUTLINE_LIST_WIDTH;
  const popoverHeight = input.popoverHeight ?? CHAT_OUTLINE_LIST_HEIGHT;
  const gap = input.gap ?? CHAT_OUTLINE_POPOVER_GAP;
  const margin = input.margin ?? CHAT_OUTLINE_LIST_VIEWPORT_MARGIN;

  const availableHeight = Math.max(
    CHAT_OUTLINE_LIST_ROW_HEIGHT + CHAT_OUTLINE_LIST_PADDING_Y * 2,
    input.viewportRect.bottom - input.viewportRect.top - margin * 2,
  );
  const height = Math.min(popoverHeight, availableHeight);
  const railCenterY = input.railRect.top + input.railRect.height / 2;
  const minTop = input.viewportRect.top + margin;
  const maxTop = Math.max(minTop, input.viewportRect.bottom - height - margin);
  const top = Math.max(minTop, Math.min(maxTop, Math.round(railCenterY - height / 2)));

  const rawLeft = Math.round(input.railRect.right + gap);
  const left =
    input.viewportRect.right !== undefined && input.viewportRect.right > 0
      ? Math.min(
          rawLeft,
          Math.max(margin, Math.round(input.viewportRect.right - popoverWidth - margin)),
        )
      : rawLeft;

  return { left, top, height };
}

export function computeOutlineListVirtualSlice(input: {
  scrollTop: number;
  viewportHeight: number;
  itemCount: number;
  rowHeight?: number;
  paddingY?: number;
  overscan?: number;
}): { startIndex: number; endIndex: number; totalHeight: number } {
  const rowHeight = input.rowHeight ?? CHAT_OUTLINE_LIST_ROW_HEIGHT;
  const paddingY = input.paddingY ?? CHAT_OUTLINE_LIST_PADDING_Y;
  const overscan = input.overscan ?? 6;
  const totalHeight = input.itemCount * rowHeight;
  if (input.itemCount <= 0) {
    return { startIndex: 0, endIndex: 0, totalHeight: 0 };
  }
  const contentScrollTop = Math.max(0, input.scrollTop - paddingY);
  const firstVisible = Math.floor(contentScrollTop / rowHeight);
  const visibleCount = Math.ceil(input.viewportHeight / rowHeight) + 1;
  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(input.itemCount, firstVisible + visibleCount + overscan);
  return { startIndex, endIndex, totalHeight };
}

/**
 * Slots further than this from the pointer keep their resting size, so a long rail
 * magnifies a local band instead of swelling the whole column.
 */
export const OUTLINE_MAGNIFY_RADIUS = 3;

/**
 * Dock-style falloff: 1 under the pointer, easing to 0 at the radius. The raised cosine
 * has no corner at either end, so sweeping the rail reads as one bulge travelling with
 * the pointer rather than a band switching on and off.
 */
export function promptTickMagnification(slotDistance: number): number {
  const distance = Math.abs(slotDistance);
  if (!Number.isFinite(distance) || distance >= OUTLINE_MAGNIFY_RADIUS) {
    return 0;
  }
  return (1 + Math.cos((Math.PI * distance) / OUTLINE_MAGNIFY_RADIUS)) / 2;
}

/**
 * The prompt whose turn the reader is inside: the last indexed prompt at or before the
 * timeline position under the top of the viewport. It reads the complete daemon index,
 * so a prompt outside the loaded window still lights up while its turn is on screen.
 */
export function resolveActivePromptSeq(
  prompts: readonly Pick<ChatOutlinePrompt, "seq">[],
  anchorSeq: number | null,
): number | null {
  if (anchorSeq === null) {
    return null;
  }
  let activeSeq: number | null = null;
  for (const prompt of prompts) {
    if (prompt.seq > anchorSeq) {
      break;
    }
    activeSeq = prompt.seq;
  }
  return activeSeq;
}

export interface ActivePromptSource {
  subscribe: (listener: () => void) => () => void;
  getActiveSeq: () => number | null;
}

export interface ActivePromptPublisher extends ActivePromptSource {
  publish: (seq: number | null) => void;
}

/**
 * The transcript reports its reading position on every scroll frame, far more often than
 * it re-renders. Keeping the active prompt outside React lets the rail subscribe to it
 * without dragging the transcript through a render on each frame.
 */
export function createActivePromptPublisher(): ActivePromptPublisher {
  const listeners = new Set<() => void>();
  let activeSeq: number | null = null;
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getActiveSeq: () => activeSeq,
    publish(seq) {
      if (seq === activeSeq) {
        return;
      }
      activeSeq = seq;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}
