import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { createPromptJumpSettleController, PROMPT_JUMP_TOP_INSET_PX } from "./prompt-jump-settle";
import type { ScrollToMessageOptions } from "./strategy";
import { useStreamTopOverlayInset } from "./top-overlay";

interface UseScrollToMessageInput {
  active: boolean;
  scrollContainerRef: React.RefObject<HTMLElement | null>;
  rowVirtualizer: Virtualizer<HTMLElement, Element>;
  historyVirtualized: readonly StreamItem[];
  cancelPendingStickToBottom: () => void;
  setFollowOutput: (value: boolean) => boolean;
  onNearBottomChange: (value: boolean) => void;
}

const SCROLL_AFFECTING_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "End",
  "Home",
  "PageDown",
  "PageUp",
  " ",
]);

// Every row of an assistant message carries the message id; the first one is the message's top.
function findMessageRow(container: HTMLElement, messageId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
}

/** The viewport position a jump lands on: a region inside a row, or the message's top. */
function findJumpTop(
  container: HTMLElement,
  messageId: string,
  { region: measureRegion }: ScrollToMessageOptions,
): number | null {
  if (!measureRegion) {
    return findMessageRow(container, messageId)?.getBoundingClientRect().top ?? null;
  }
  const region = measureRegion();
  if (!region) return null;
  const row = container.querySelector(`[data-history-row-id="${CSS.escape(region.rowId)}"]`);
  return row ? row.getBoundingClientRect().top + region.top : null;
}

export function useScrollToMessage({
  active,
  scrollContainerRef,
  rowVirtualizer,
  historyVirtualized,
  cancelPendingStickToBottom,
  setFollowOutput,
  onNearBottomChange,
}: UseScrollToMessageInput) {
  const optionsRef = useRef<ScrollToMessageOptions>({});
  // Whatever covers the top of the timeline, such as the find bar, must not cover the target.
  const topOverlayInset = useStreamTopOverlayInset();
  const topOverlayInsetRef = useRef(topOverlayInset);
  topOverlayInsetRef.current = topOverlayInset;
  const removeAbortListener = useRef<(() => void) | null>(null);
  const settleController = useMemo(
    () =>
      createPromptJumpSettleController({
        viewport: {
          measureDistance(messageId) {
            const container = scrollContainerRef.current;
            if (!container || optionsRef.current.signal?.aborted) return null;
            const top = findJumpTop(container, messageId, optionsRef.current);
            if (top === null) return null;
            return (
              top -
              container.getBoundingClientRect().top -
              topOverlayInsetRef.current -
              PROMPT_JUMP_TOP_INSET_PX
            );
          },
          scrollTowardTarget(_messageId, distance) {
            const container = scrollContainerRef.current;
            if (container) container.scrollTop += distance;
          },
          isAtScrollEnd() {
            const container = scrollContainerRef.current;
            if (!container) return false;
            const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
            return container.scrollTop >= maxScrollTop - 1;
          },
          subscribeToUserIntent(listener) {
            const container = scrollContainerRef.current;
            if (!container) return () => undefined;
            const handleKeyDown = (event: KeyboardEvent) => {
              if (SCROLL_AFFECTING_KEYS.has(event.key)) listener();
            };
            container.addEventListener("wheel", listener, { passive: true });
            container.addEventListener("touchstart", listener, { passive: true });
            container.addEventListener("keydown", handleKeyDown, { passive: true });
            return () => {
              container.removeEventListener("wheel", listener);
              container.removeEventListener("touchstart", listener);
              container.removeEventListener("keydown", handleKeyDown);
            };
          },
        },
        requestFrame: (callback) => window.requestAnimationFrame(callback),
        cancelFrame: (frameId) => window.cancelAnimationFrame(frameId),
      }),
    [scrollContainerRef],
  );

  useEffect(
    () => () => {
      removeAbortListener.current?.();
      settleController.cancel();
    },
    [settleController],
  );
  useLayoutEffect(() => {
    if (!active) {
      settleController.cancel();
    }
  }, [active, settleController]);

  const scrollToMessage = useCallback(
    (messageId: string, options: ScrollToMessageOptions = {}) => {
      optionsRef.current = options;
      removeAbortListener.current?.();
      const { signal } = options;
      const cancel = () => settleController.cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      removeAbortListener.current = () => signal?.removeEventListener("abort", cancel);
      if (!active) return;
      const container = scrollContainerRef.current;
      if (!container) return;
      cancelPendingStickToBottom();
      setFollowOutput(false);

      const mounted = findMessageRow(container, messageId);
      if (mounted) {
        const delta =
          mounted.getBoundingClientRect().top -
          container.getBoundingClientRect().top -
          topOverlayInsetRef.current -
          PROMPT_JUMP_TOP_INSET_PX;
        container.scrollTop += delta;
        settleController.start(messageId);
        onNearBottomChange(false);
        return;
      }

      const index = historyVirtualized.findIndex(
        (item) => getStreamItemMessageId(item) === messageId,
      );
      if (index >= 0) {
        rowVirtualizer.scrollToIndex(index, { align: "start" });
        settleController.start(messageId);
        onNearBottomChange(false);
      }
    },
    [
      active,
      cancelPendingStickToBottom,
      historyVirtualized,
      onNearBottomChange,
      rowVirtualizer,
      scrollContainerRef,
      settleController,
      setFollowOutput,
    ],
  );

  return {
    isJumpSettling: settleController.isActive,
    scrollToMessage,
  };
}
