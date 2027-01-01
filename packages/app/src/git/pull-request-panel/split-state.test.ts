import { describe, expect, it } from "vitest";
import { createPullRequestSplitLayoutState, DEFAULT_OVERVIEW_SHARE } from "./split-state";

function createDeferredSink() {
  let committedSplitHeight = 0;
  let committedSeparatorSizes: [number, number] = [
    DEFAULT_OVERVIEW_SHARE,
    1 - DEFAULT_OVERVIEW_SHARE,
  ];
  const pendingWrites: Array<() => void> = [];

  return {
    sink: {
      setSplitHeight(height: number) {
        pendingWrites.push(() => {
          committedSplitHeight = height;
        });
      },
      setSeparatorSizes(sizes: [number, number]) {
        pendingWrites.push(() => {
          committedSeparatorSizes = sizes;
        });
      },
    },
    flush() {
      while (pendingWrites.length > 0) {
        pendingWrites.shift()?.();
      }
    },
    get splitHeight() {
      return committedSplitHeight;
    },
    get separatorSizes() {
      return committedSeparatorSizes;
    },
  };
}

describe("createPullRequestSplitLayoutState", () => {
  it("computes short-content separator ratios across back-to-back layouts and container resizes before deferred UI writes flush", () => {
    const deferred = createDeferredSink();
    const state = createPullRequestSplitLayoutState(deferred.sink);

    // Both layout events arrive on JS before the UI thread drains any pending SharedValue writes.
    state.recordSplitHeight(600, DEFAULT_OVERVIEW_SHARE);
    state.recordOverviewHeight(120, DEFAULT_OVERVIEW_SHARE);
    state.recordOverviewContentHeight(120);

    // Deferred UI target has not flushed yet, then commits the exact short-content share (0.2).
    expect(deferred.splitHeight).toBe(0);
    deferred.flush();
    expect(deferred.splitHeight).toBe(600);
    expect(deferred.separatorSizes[0]).toBeCloseTo(0.2, 6);
    expect(deferred.separatorSizes[1]).toBeCloseTo(0.8, 6);

    // Container shrinks vertically from 600px to 400px while short overview stays 120px.
    // Separator sizes must divide by the new 400px height (0.3), not the stale 600px value (0.2).
    state.recordSplitHeight(400, DEFAULT_OVERVIEW_SHARE);
    // Release resolution on JS also uses the new 400px split height immediately before UI flush.
    expect(state.resolveReleaseShare(0.25, DEFAULT_OVERVIEW_SHARE)).toBeCloseTo(0.25, 6);
    expect(state.resolveReleaseShare(0.4, DEFAULT_OVERVIEW_SHARE)).toBeCloseTo(
      DEFAULT_OVERVIEW_SHARE,
      6,
    );

    deferred.flush();
    expect(deferred.splitHeight).toBe(400);
    expect(deferred.separatorSizes[0]).toBeCloseTo(0.3, 6);
    expect(deferred.separatorSizes[1]).toBeCloseTo(0.7, 6);
  });

  it("falls back to the current share until both split and overview heights are measured", () => {
    const deferred = createDeferredSink();
    const state = createPullRequestSplitLayoutState(deferred.sink);

    state.recordSplitHeight(500, 0.6);
    deferred.flush();
    expect(deferred.separatorSizes).toEqual([0.6, 0.4]);

    // When split height resets to 0, release falls back to the current share without NaN.
    state.recordSplitHeight(0, 0.6);
    expect(state.resolveReleaseShare(0.4, 0.6)).toBe(0.6);
  });
});
