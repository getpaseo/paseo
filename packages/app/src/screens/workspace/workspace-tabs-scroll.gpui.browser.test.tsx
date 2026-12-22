import { act, renderHook } from "@testing-library/react";
import type { LayoutChangeEvent, ScrollView } from "react-native";
import { describe, expect, it, vi } from "vitest";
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
  it("exposes the same single-hook module interface as web and native", () => {
    expect(Object.keys(gpuiScroll)).toEqual(["useWorkspaceTabsScroll"]);
    expect(Object.keys(webScroll)).toEqual(["useWorkspaceTabsScroll"]);
    expect(Object.keys(nativeScroll)).toEqual(["useWorkspaceTabsScroll"]);
  });

  it("scrolls a newly opened tab on the right into view once its layout and viewport are measured", () => {
    const scrollTo = vi.fn();
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey),
      { initialProps: { enabled: true, activeTabKey: "tab-5" as string | null } },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportLayout?.(layoutEvent(0, 400));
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
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey),
      { initialProps: { enabled: true, activeTabKey: "tab-1" as string | null } },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportLayout?.(layoutEvent(0, 300));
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

  it("uses the latest manually scrolled offset before deciding whether to scroll", () => {
    const scrollTo = vi.fn();
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey),
      { initialProps: { enabled: true, activeTabKey: "tab-4" as string | null } },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportLayout?.(layoutEvent(0, 300));
      hook.result.current.onItemLayout?.("tab-4", layoutEvent(380, 120));
    });
    scrollTo.mockClear();

    // User manually scrolls back to 0, then switches away and back to tab-4.
    act(() => {
      hook.result.current.onScrollOffsetX?.(0);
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
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey),
      { initialProps: { enabled: true, activeTabKey: "tab-3" as string | null } },
    );
    attachScroller(hook.result, scrollTo);

    act(() => {
      hook.result.current.onViewportLayout?.(layoutEvent(0, 500));
      hook.result.current.onItemLayout?.("tab-3", layoutEvent(300, 120));
    });
    expect(scrollTo).not.toHaveBeenCalled();

    // Pane narrows so tab-3 (300..420) is clipped past 320.
    act(() => {
      hook.result.current.onViewportLayout?.(layoutEvent(0, 320));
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
      hook.result.current.onViewportLayout?.(layoutEvent(0, 320));
    });
    expect(scrollTo).toHaveBeenLastCalledWith({ x: 100, animated: true });
  });

  it("does not scroll while disabled or before the scroll ref is attached", () => {
    const scrollTo = vi.fn();
    const hook = renderHook(
      ({ enabled, activeTabKey }) => useWorkspaceTabsScroll(enabled, activeTabKey),
      { initialProps: { enabled: false, activeTabKey: "tab-2" as string | null } },
    );

    act(() => {
      hook.result.current.onViewportLayout?.(layoutEvent(0, 200));
      hook.result.current.onItemLayout?.("tab-2", layoutEvent(300, 120));
    });
    expect(scrollTo).not.toHaveBeenCalled();

    // Enabled without ref attached must not advance tracked scroll offset.
    act(() => {
      hook.rerender({ enabled: true, activeTabKey: "tab-2" });
      hook.result.current.onViewportLayout?.(layoutEvent(0, 200));
    });
    expect(scrollTo).not.toHaveBeenCalled();

    attachScroller(hook.result, scrollTo);
    act(() => {
      hook.result.current.onViewportLayout?.(layoutEvent(0, 200));
    });
    expect(scrollTo).toHaveBeenCalledWith({ x: 220, animated: true });
  });
});
