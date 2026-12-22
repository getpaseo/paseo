import { act, renderHook } from "@testing-library/react";
import type { LayoutChangeEvent, ScrollView } from "react-native";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { useWorkspaceTabsScroll as UseWorkspaceTabsScrollContract } from "@/screens/workspace/workspace-tabs-scroll";
import * as gpuiScroll from "@/screens/workspace/workspace-tabs-scroll.gpui";
import * as nativeScroll from "@/screens/workspace/workspace-tabs-scroll.native";
import * as webScroll from "@/screens/workspace/workspace-tabs-scroll.web";

const { useWorkspaceTabsScroll } = gpuiScroll;

function layoutEvent(x: number, width: number): LayoutChangeEvent {
  return {
    nativeEvent: {
      layout: { x, y: 0, width, height: 32 },
    },
  } as LayoutChangeEvent;
}

function attachScroller(
  hookResult: { current: ReturnType<typeof useWorkspaceTabsScroll> },
  scrollTo: ReturnType<typeof vi.fn>,
) {
  (hookResult.current.ref as { current: ScrollView | null }).current = {
    scrollTo,
  } as unknown as ScrollView;
}

describe("useWorkspaceTabsScroll (GPUI)", () => {
  it("conforms to the shared platform hook signature", () => {
    expectTypeOf(gpuiScroll.useWorkspaceTabsScroll).toEqualTypeOf<
      typeof UseWorkspaceTabsScrollContract
    >();
    expectTypeOf(webScroll.useWorkspaceTabsScroll).toEqualTypeOf<
      typeof UseWorkspaceTabsScrollContract
    >();
    expectTypeOf(nativeScroll.useWorkspaceTabsScroll).toEqualTypeOf<
      typeof UseWorkspaceTabsScrollContract
    >();
  });

  it("scrolls a newly opened tab on the right into view once its layout and viewport are measured", () => {
    const scrollTo = vi.fn();
    const hook = renderHook(
      ({ enabled, activeTabKey, itemKeys }) =>
        useWorkspaceTabsScroll(enabled, activeTabKey, itemKeys),
      {
        initialProps: {
          enabled: true,
          activeTabKey: "tab-5" as string | null,
          itemKeys: ["tab-5"],
        },
      },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 400 });
    });
    expect(scrollTo).not.toHaveBeenCalled();

    act(() => {
      hook.result.current.onItemLayout?.("tab-5", layoutEvent(620, 120));
    });
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenLastCalledWith({ x: 340, animated: true });
  });

  it("scrolls when switching to an off-screen tab on either side and skips already visible tabs", () => {
    const scrollTo = vi.fn();
    const itemKeys = ["tab-1", "tab-2", "tab-3", "tab-4"];
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey, itemKeys),
      { initialProps: { enabled: true, activeTabKey: "tab-1" as string | null } },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 300 });
      hook.result.current.onItemLayout?.("tab-1", layoutEvent(6, 120));
      hook.result.current.onItemLayout?.("tab-2", layoutEvent(130, 120));
      hook.result.current.onItemLayout?.("tab-4", layoutEvent(380, 120));
    });
    expect(scrollTo).not.toHaveBeenCalled();

    // Activate off-screen tab to the right: right edge 500 - viewport 300 = 200.
    act(() => {
      hook.rerender({ enabled: true, activeTabKey: "tab-4" });
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ x: 200, animated: true });

    // Simulate the renderer reporting the settled viewport offset.
    act(() => {
      hook.result.current.onViewportChange?.({ x: 200, width: 300 });
    });

    // Switching to an already visible tab does not scroll.
    scrollTo.mockClear();
    act(() => {
      hook.result.current.onItemLayout?.("tab-3", layoutEvent(254, 120));
      hook.rerender({ enabled: true, activeTabKey: "tab-3" });
    });
    expect(scrollTo).not.toHaveBeenCalled();

    // Switching back to an off-screen tab on the left scrolls its left edge into view.
    act(() => {
      hook.rerender({ enabled: true, activeTabKey: "tab-1" });
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ x: 6, animated: true });
  });

  it("keeps observed viewport separate from a pending scroll target", () => {
    const scrollTo = vi.fn();
    const itemKeys = ["tab-1", "tab-4"];
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey, itemKeys),
      { initialProps: { enabled: true, activeTabKey: "tab-4" as string | null } },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 300 });
      hook.result.current.onItemLayout?.("tab-4", layoutEvent(380, 120));
    });
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenLastCalledWith({ x: 200, animated: true });

    // Mid-animation update at x=80 does not restart the same pending target.
    act(() => {
      hook.result.current.onViewportChange?.({ x: 80, width: 300 });
    });
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // Switching away and back while observed x is still 0 (animation cancelled/interrupted)
    // still computes against the observed viewport range, not the stale target.
    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 300 });
      hook.rerender({ enabled: true, activeTabKey: "tab-1" });
    });
    act(() => {
      hook.rerender({ enabled: true, activeTabKey: "tab-4" });
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ x: 200, animated: true });
  });

  it("scrolls the active tab back into view when the viewport shrinks or re-enters overflow", () => {
    const scrollTo = vi.fn();
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey, ["tab-3"]),
      { initialProps: { enabled: true, activeTabKey: "tab-3" as string | null } },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 500 });
      hook.result.current.onItemLayout?.("tab-3", layoutEvent(300, 120));
    });
    expect(scrollTo).not.toHaveBeenCalled();

    // Pane narrows so tab-3 (300..420) is clipped past 320.
    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 320 });
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ x: 100, animated: true });

    // Exiting overflow resets tracked offset and viewport; re-entering starts from 0.
    scrollTo.mockClear();
    act(() => {
      hook.rerender({ enabled: false, activeTabKey: "tab-3" });
    });
    expect(scrollTo).not.toHaveBeenCalled();

    act(() => {
      hook.rerender({ enabled: true, activeTabKey: "tab-3" });
      hook.result.current.onViewportChange?.({ x: 0, width: 320 });
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ x: 100, animated: true });
  });

  it("does not scroll while disabled even when the scroller and bounds are attached", () => {
    const scrollTo = vi.fn();
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey, ["tab-2"]),
      { initialProps: { enabled: false, activeTabKey: "tab-2" as string | null } },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 200 });
      hook.result.current.onItemLayout?.("tab-2", layoutEvent(300, 120));
    });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("scrolls once the scroller ref attaches after layout measurement", () => {
    const scrollTo = vi.fn();
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey, ["tab-2"]),
      { initialProps: { enabled: true, activeTabKey: "tab-2" as string | null } },
    );

    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 200 });
      hook.result.current.onItemLayout?.("tab-2", layoutEvent(300, 120));
    });
    expect(scrollTo).not.toHaveBeenCalled();

    attachScroller(hook.result, scrollTo);
    act(() => {
      hook.result.current.onItemLayout?.("tab-2", layoutEvent(300, 120));
    });
    expect(scrollTo).toHaveBeenCalledWith({ x: 220, animated: true });
  });

  it("prunes cached bounds when a tab leaves the list", () => {
    const scrollTo = vi.fn();
    const hook = renderHook(
      ({ enabled, activeTabKey, itemKeys }) =>
        useWorkspaceTabsScroll(enabled, activeTabKey, itemKeys),
      {
        initialProps: {
          enabled: true,
          activeTabKey: "tab-1" as string | null,
          itemKeys: ["tab-1", "tab-2"],
        },
      },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportChange?.({ x: 0, width: 200 });
      hook.result.current.onItemLayout?.("tab-1", layoutEvent(6, 120));
      hook.result.current.onItemLayout?.("tab-2", layoutEvent(300, 120));
    });
    // Closing tab-2 removes its cached frame.
    act(() => {
      hook.rerender({ enabled: true, activeTabKey: "tab-1", itemKeys: ["tab-1"] });
    });
    // Re-opening tab-2 waits for its fresh measurement instead of scrolling to the stale x=300.
    scrollTo.mockClear();
    act(() => {
      hook.rerender({ enabled: true, activeTabKey: "tab-2", itemKeys: ["tab-1", "tab-2"] });
    });
    expect(scrollTo).not.toHaveBeenCalled();

    act(() => {
      hook.result.current.onItemLayout?.("tab-2", layoutEvent(130, 120));
    });
    expect(scrollTo).toHaveBeenCalledWith({ x: 50, animated: true });
  });
});
