import { useCallback, useLayoutEffect, useRef, type ForwardedRef, type RefObject } from "react";
import type { ScrollView, ScrollViewProps, View } from "react-native";
import { schedulePostCommitTask } from "./post-commit-task";

type MeasurableContentView = View & {
  getBoundingClientRect?: () => { width: number; height: number };
};

type ScrollViewWithInnerRef = ScrollView & {
  getInnerViewRef?: () => MeasurableContentView | null;
};

/**
 * Merges a forwarded ScrollView ref with a local ref and reports the committed content size of the
 * initial end-pinned frame in a microtask after its commit, ahead of deferred passive effects.
 *
 * Fabric computes the ScrollView content layout synchronously during the commit. The native
 * `onContentSizeChange` event (`onLayout`) is delivered by a UI-frame tick, so on a workspace
 * switch it can queue behind the content frame mount and behind deferred passive effects, stalling
 * `list_ready` on both first visits and revisits. Reading the committed bounds in a post-commit
 * microtask avoids waiting on a UI frame while keeping Commit 1 free of synchronous layout-effect
 * state updates.
 */
export function useCommittedContentSize(
  isPlacing: boolean,
  onContentSizeChange: ScrollViewProps["onContentSizeChange"],
  forwardedRef: ForwardedRef<ScrollView>,
): {
  scrollRef: (node: ScrollView | null) => void;
  contentRef: RefObject<View | null>;
} {
  const localScrollRef = useRef<ScrollView>(null);
  const scrollRef = useCallback(
    (node: ScrollView | null) => {
      localScrollRef.current = node;
      if (typeof forwardedRef === "function") {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef],
  );
  const contentRef = useRef<View>(null);
  const reportRef = useRef(onContentSizeChange);
  reportRef.current = onContentSizeChange;
  useLayoutEffect(() => {
    if (!isPlacing) return;
    return schedulePostCommitTask(() => {
      const content =
        (contentRef.current as MeasurableContentView | null) ??
        (localScrollRef.current as ScrollViewWithInnerRef | null)?.getInnerViewRef?.() ??
        null;
      if (!content || typeof content.getBoundingClientRect !== "function") return;
      const { width, height } = content.getBoundingClientRect();
      if (height > 0) {
        reportRef.current?.(width, height);
      }
    });
  });
  return { scrollRef, contentRef };
}
