/** Most of the pane the overview may take before it scrolls, until the user drags the separator. */
export const DEFAULT_OVERVIEW_SHARE = 0.5;

/**
 * Write-only target for UI-thread SharedValues so JS layout callbacks never read back freshly
 * enqueued writes synchronously (on native/GPUI, JS writes to a SharedValue commit on the next
 * UI frame).
 */
export interface PullRequestSplitLayoutSink {
  setSplitHeight: (height: number) => void;
  setSeparatorSizes: (sizes: [number, number]) => void;
}

export interface PullRequestSplitLayoutState {
  recordSplitHeight: (height: number, fallbackShare: number) => void;
  recordOverviewHeight: (height: number, fallbackShare: number) => void;
  recordOverviewContentHeight: (height: number) => void;
  resolveReleaseShare: (pointerShare: number | undefined, currentShare: number) => number;
}

/**
 * Tracks JS-side layout measurements for `PullRequestPaneSplit` and pushes derived values to a
 * write-only sink. Because the overview stops at its content height, a drag starts from where
 * the separator is drawn rather than from the share the overview may grow to.
 */
export function createPullRequestSplitLayoutState(
  sink: PullRequestSplitLayoutSink,
): PullRequestSplitLayoutState {
  let splitHeight = 0;
  let overviewHeight = 0;
  let overviewContentHeight = 0;

  const syncSeparatorSizes = (fallbackShare: number) => {
    const share =
      splitHeight > 0 && overviewHeight > 0 ? overviewHeight / splitHeight : fallbackShare;
    sink.setSeparatorSizes([share, 1 - share]);
  };

  return {
    recordSplitHeight(height, fallbackShare) {
      splitHeight = height;
      sink.setSplitHeight(height);
      syncSeparatorSizes(fallbackShare);
    },
    recordOverviewHeight(height, fallbackShare) {
      overviewHeight = height;
      syncSeparatorSizes(fallbackShare);
    },
    recordOverviewContentHeight(height) {
      overviewContentHeight = height;
    },
    resolveReleaseShare(pointerShare, currentShare) {
      if (pointerShare === undefined || splitHeight <= 0) {
        return currentShare;
      }
      const contentShare = overviewContentHeight / splitHeight;
      return resolveDraggedShare(pointerShare, currentShare, contentShare);
    },
  };
}

/**
 * The share a drag leaves the overview. Short content stops the separator at the content's
 * bottom, so a drag that ends there or below saves what was drawn and keeps any larger share
 * the overview already had. The separator then neither jumps to the pointer nor stays pinned
 * at the old content height when the content grows.
 */
function resolveDraggedShare(pointerShare: number, currentShare: number, contentShare: number) {
  if (pointerShare < contentShare) return pointerShare;
  return Math.max(currentShare, contentShare);
}
