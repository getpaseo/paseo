import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  createNativePointerCapabilitiesSource,
  createPointerCapabilitiesSource,
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { SplitLayout, type SplitLayoutProps } from "@/components/split-layout";
import type { SplitNode } from "@/stores/workspace-layout-store";
import { mouse } from "@/test/resize";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await page.viewport(900, 600);
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; top: 0; left: 0; width: 801px; height: 400px; display: flex; flex-direction: column;";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const PANE_STYLE = { flex: 1 };

function pane(id: string): SplitNode {
  return { kind: "pane", pane: { id, tabIds: [], focusedTabId: null, hidden: false } };
}

function group(
  id: string,
  direction: "horizontal" | "vertical",
  children: SplitNode[],
  sizes = children.map(() => 1 / children.length),
): SplitNode {
  return { kind: "group", group: { id, direction, children, sizes } };
}

function renderPane(paneId: string) {
  return (
    <div data-testid={`pane-${paneId}`} style={PANE_STYLE}>
      {paneId}
    </div>
  );
}

function paneWidth(paneId: string): number {
  const el = host.querySelector<HTMLElement>(`[data-testid="pane-${paneId}"]`);
  if (!el) throw new Error(`Missing pane-${paneId}`);
  return Math.round(el.getBoundingClientRect().width);
}

function dividerSeparators(): HTMLElement[] {
  return Array.from(
    host.querySelectorAll<HTMLElement>(
      '[data-testid="workspace-split-resize-handle"] [role="separator"]',
    ),
  );
}

async function mountSplit(
  props: Partial<SplitLayoutProps> & { root: SplitNode },
  options?: {
    nativePointer?: boolean;
    pointerSource?: PointerCapabilitiesSource;
    onRender?: React.ProfilerOnRenderCallback;
  },
) {
  const layout = (
    <SplitLayout
      savedSizes={undefined}
      maximizedPaneId={null}
      windowChromeCorners="none"
      availableWidth={801}
      renderPane={renderPane}
      onResize={vi.fn()}
      {...props}
    />
  );
  const profiled = options?.onRender ? (
    <Profiler id="split-resize" onRender={options.onRender}>
      {layout}
    </Profiler>
  ) : (
    layout
  );
  const source =
    options?.pointerSource ??
    (options?.nativePointer ? createNativePointerCapabilitiesSource() : null);
  const tree = source ? (
    <PointerCapabilitiesProvider value={source}>{profiled}</PointerCapabilitiesProvider>
  ) : (
    profiled
  );
  await act(async () => root.render(tree));
}

function createControllablePointerSource() {
  class FakeMediaQueryList {
    private readonly listeners = new Set<() => void>();
    constructor(
      readonly media: string,
      public matches: boolean,
    ) {}
    addEventListener(_type: "change", listener: () => void) {
      this.listeners.add(listener);
    }
    removeEventListener(_type: "change", listener: () => void) {
      this.listeners.delete(listener);
    }
    setMatches(matches: boolean) {
      this.matches = matches;
      for (const listener of this.listeners) listener();
    }
  }

  const fine = new FakeMediaQueryList("(hover: hover) and (pointer: fine)", true);
  const anyFine = new FakeMediaQueryList("(any-hover: hover) and (any-pointer: fine)", true);
  const anyCoarse = new FakeMediaQueryList("(any-pointer: coarse)", false);
  const primaryCoarse = new FakeMediaQueryList("(pointer: coarse)", false);
  const queries = [fine, anyFine, anyCoarse, primaryCoarse];
  const findQuery = (query: string) =>
    queries.find((entry) => entry.media === query) as unknown as MediaQueryList;
  const pointerSource = createPointerCapabilitiesSource(findQuery);

  return {
    pointerSource,
    setMode(mode: "pointer" | "touch") {
      const isTouch = mode === "touch";
      fine.setMatches(!isTouch);
      anyFine.setMatches(!isTouch);
      anyCoarse.setMatches(isTouch);
      primaryCoarse.setMatches(isTouch);
    },
  };
}

describe("useSplitResize through SplitLayout", () => {
  it("ignores non-primary mouse buttons and overlapping secondary pointers during a web drag", async () => {
    const onResize = vi.fn();
    await mountSplit({
      root: group("columns", "horizontal", [pane("left"), pane("right")]),
      onResize,
    });
    await expect.poll(() => paneWidth("left")).toBe(400);

    const separator = dividerSeparators()[0]!;
    // Secondary (right) button must not start a resize.
    act(() => {
      separator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 2,
          clientX: 400,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          button: 2,
          clientX: 520,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 2,
          clientX: 520,
          clientY: 200,
        }),
      );
    });
    expect(paneWidth("left")).toBe(400);
    expect(onResize).not.toHaveBeenCalled();

    // A second pointer touching the handle mid-drag must not erase pointer 1's pending split.
    act(() => {
      separator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 400,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 560,
          clientY: 200,
        }),
      );
      separator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 2,
          button: 0,
          clientX: 560,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 2,
          button: 0,
          clientX: 560,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 560,
          clientY: 200,
        }),
      );
    });
    expect(onResize).toHaveBeenCalledTimes(1);
    const [, sizes] = onResize.mock.calls[0] as [string, number[]];
    expect(sizes[0]).toBeCloseTo(0.7, 1);
    expect(sizes[1]).toBeCloseTo(0.3, 1);
  });

  it("restores settled pane widths on pointercancel without committing", async () => {
    const onResize = vi.fn();
    await mountSplit({
      root: group("columns", "horizontal", [pane("left"), pane("right")]),
      onResize,
    });
    await expect.poll(() => paneWidth("left")).toBe(400);

    const separator = dividerSeparators()[0]!;
    act(() => {
      separator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 400,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 560,
          clientY: 200,
        }),
      );
    });
    await expect.poll(() => paneWidth("left")).toBeCloseTo(560, -1);

    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointercancel", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 560,
          clientY: 200,
        }),
      );
    });
    await expect.poll(() => paneWidth("left")).toBe(400);
    expect(onResize).not.toHaveBeenCalled();
  });

  it("drops an active drag without saving stale ratios if a sibling pane closes mid-drag", async () => {
    const onResize = vi.fn();
    await mountSplit({
      root: group("columns", "horizontal", [pane("a"), pane("b"), pane("c"), pane("d")]),
      onResize,
    });
    await expect.poll(() => dividerSeparators().length).toBe(3);

    // Grab the divider between C and D (index 2).
    const cdSeparator = dividerSeparators()[2]!;
    const cdX = Math.round(cdSeparator.getBoundingClientRect().left);
    act(() => {
      cdSeparator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: cdX,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: cdX - 40,
          clientY: 200,
        }),
      );
    });

    // Close pane A while the C/D drag is still held: C/D's divider shifts to index 1.
    await mountSplit({
      root: group("columns", "horizontal", [pane("b"), pane("c"), pane("d")]),
      onResize,
    });
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: cdX - 80,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: cdX - 80,
          clientY: 200,
        }),
      );
    });
    expect(onResize).not.toHaveBeenCalled();

    // Closing a trailing pane while dragging A/B keeps index 0 unchanged, so length mismatch alone
    // must also drop the 3-pane ratios instead of committing 3 ratios for 2 panes.
    await mountSplit({
      root: group("columns", "horizontal", [pane("a"), pane("b"), pane("c")]),
      onResize,
    });
    await expect.poll(() => dividerSeparators().length).toBe(2);
    const abSeparator = dividerSeparators()[0]!;
    const abX = Math.round(abSeparator.getBoundingClientRect().left);
    act(() => {
      abSeparator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 3,
          button: 0,
          clientX: abX,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 3,
          button: 0,
          clientX: abX + 40,
          clientY: 200,
        }),
      );
    });
    await mountSplit({
      root: group("columns", "horizontal", [pane("a"), pane("b")]),
      onResize,
    });
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 3,
          button: 0,
          clientX: abX + 40,
          clientY: 200,
        }),
      );
    });
    expect(onResize).not.toHaveBeenCalled();
  });

  it("tracks gesture-pan drags with zero React commits during moves and commits once on release", async () => {
    const onCommit = vi.fn();
    const onResize = vi.fn();
    await mountSplit(
      {
        root: group("columns", "horizontal", [pane("left"), pane("right")]),
        onResize,
      },
      { nativePointer: true, onRender: onCommit },
    );
    await expect.poll(() => paneWidth("left")).toBe(400);

    const separator = dividerSeparators()[0]!;
    const rect = separator.getBoundingClientRect();
    const startX = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);

    await mouse("mouseMoved", startX, y, 0);
    await mouse("mousePressed", startX, y);
    // Cross the activation threshold so the pan starts, then clear React commit counts.
    await mouse("mouseMoved", startX + 10, y);
    await mouse("mouseMoved", startX + 20, y);
    await expect.poll(() => paneWidth("left")).toBeGreaterThan(410);
    onCommit.mockClear();

    for (const targetX of [startX + 30, startX + 40, startX + 50, startX + 60]) {
      await mouse("mouseMoved", targetX, y);
      await expect.poll(() => paneWidth("left")).toBeCloseTo(targetX, -1);
    }
    expect(onCommit).not.toHaveBeenCalled();
    expect(onResize).not.toHaveBeenCalled();

    await mouse("mouseReleased", startX + 60, y);
    await expect.poll(() => onResize.mock.calls.length).toBe(1);
    const [, sizes] = onResize.mock.calls[0] as [string, number[]];
    expect(sizes[0]).toBeCloseTo(460 / 801, 1);
    expect(sizes[1]).toBeCloseTo(341 / 801, 1);
  });

  it("keeps an active split drag mounted across mid-drag pointer changes and switches after release", async () => {
    const { pointerSource, setMode } = createControllablePointerSource();
    const onResize = vi.fn();
    await mountSplit(
      {
        root: group("columns", "horizontal", [pane("left"), pane("right")]),
        onResize,
      },
      { pointerSource },
    );
    await expect.poll(() => paneWidth("left")).toBe(400);

    // 1. Web-pointer drag survives switching to touch mode mid-drag, then swaps on release.
    const pointerSeparator = dividerSeparators()[0]!;
    expect(getComputedStyle(pointerSeparator).cursor).toBe("col-resize");
    act(() => {
      pointerSeparator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 400,
          clientY: 200,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 480,
          clientY: 200,
        }),
      );
      setMode("touch");
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 560,
          clientY: 200,
        }),
      );
    });
    expect(getComputedStyle(dividerSeparators()[0]!).cursor).toBe("col-resize");
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 560,
          clientY: 200,
        }),
      );
    });
    expect(onResize).toHaveBeenCalledTimes(1);
    const [, webSizes] = onResize.mock.calls[0] as [string, number[]];
    expect(webSizes[0]).toBeCloseTo(0.7, 1);
    expect(webSizes[1]).toBeCloseTo(0.3, 1);
    await expect
      .poll(() => getComputedStyle(dividerSeparators()[0]!).cursor)
      .not.toBe("col-resize");

    // Commit the resized ratio like the parent workspace layout store does before the next drag.
    await mountSplit(
      {
        root: group("columns", "horizontal", [pane("left"), pane("right")]),
        savedSizes: { columns: webSizes },
        onResize,
      },
      { pointerSource },
    );
    await expect.poll(() => paneWidth("left")).toBeCloseTo(560, -1);

    // 2. Gesture-pan drag survives switching back to fine pointer mid-drag, then swaps on release.
    const touchSeparator = dividerSeparators()[0]!;
    const rect = touchSeparator.getBoundingClientRect();
    const startX = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    await mouse("mouseMoved", startX, y, 0);
    await mouse("mousePressed", startX, y);
    await mouse("mouseMoved", startX - 10, y);
    await mouse("mouseMoved", startX - 20, y);
    await expect.poll(() => paneWidth("left")).toBeCloseTo(startX - 20, -1);
    act(() => setMode("pointer"));
    expect(getComputedStyle(dividerSeparators()[0]!).cursor).not.toBe("col-resize");
    for (const targetX of [startX - 30, startX - 40, startX - 50, startX - 60]) {
      await mouse("mouseMoved", targetX, y);
      await expect.poll(() => paneWidth("left")).toBeCloseTo(targetX, -1);
    }
    await mouse("mouseReleased", startX - 60, y);

    await expect.poll(() => onResize.mock.calls.length).toBe(2);
    const [, touchSizes] = onResize.mock.calls[1] as [string, number[]];
    expect(touchSizes[0]).toBeCloseTo((startX - 60) / 801, 1);
    await expect.poll(() => getComputedStyle(dividerSeparators()[0]!).cursor).toBe("col-resize");
  });
});
