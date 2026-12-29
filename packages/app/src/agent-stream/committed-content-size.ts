import { useLayoutEffect, useRef, type RefObject } from "react";
import type { ScrollView, ScrollViewProps, View } from "react-native";
import { schedulePostCommitTask } from "./post-commit-task";

type MeasurableContentView = View & {
  getBoundingClientRect?: () => { width: number; height: number };
};

type ScrollViewWithInnerRef = ScrollView & {
  getInnerViewRef?: () => MeasurableContentView | null;
};

/**
 * Reports the committed content size of the initial end-pinned frame in a microtask after its
 * commit, ahead of deferred passive effects.
 *
 * Fabric computes the ScrollView content layout synchronously during the commit. The native
 * `onContentSizeChange` event (`onLayout`) is delivered on the next UI frame, so on launch or
 * workspace switches it can queue behind the content frame mount and deferred passive effects.
 * Reading the committed bounds in a post-commit microtask avoids waiting on a UI frame while
 * keeping Commit 1 free of synchronous layout-effect state updates.
 */
export function useCommittedContentSize(
  isPlacing: boolean,
  onContentSizeChange: ScrollViewProps["onContentSizeChange"],
  scrollRef: RefObject<ScrollView | null>,
): RefObject<View | null> {
  const contentRef = useRef<View>(null);
  const reportRef = useRef(onContentSizeChange);
  reportRef.current = onContentSizeChange;
  useLayoutEffect(() => {
    if (!isPlacing) return;
    return schedulePostCommitTask(() => {
      const content =
        (contentRef.current as MeasurableContentView | null) ??
        (scrollRef.current as ScrollViewWithInnerRef | null)?.getInnerViewRef?.() ??
        null;
      if (!content || typeof content.getBoundingClientRect !== "function") return;
      const { width, height } = content.getBoundingClientRect();
      if (height > 0) {
        reportRef.current?.(width, height);
      }
    });
  });
  return contentRef;
}
