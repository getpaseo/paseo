import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useTopBand, useWindowLayout, useWindowSafeAreaInsets } from "@/window-layout";
import type { NativeWindowGeometryEvent, ViewportSnapshot } from "./types";
import { useViewportSnapshot } from "./viewport-context";
import { ViewportProvider } from "./viewport-provider";
import { NativeViewportProviderView, type GeometryProbeProps } from "./native-viewport-provider";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const INITIAL_SAFE_AREA = { top: 20, right: 0, bottom: 10, left: 0 };
const FALLBACK_SAFE_AREA = { top: 28, right: 0, bottom: 16, left: 0 };

let activeGeometryEmitter: ((payload: NativeWindowGeometryEvent) => void) | null = null;

function FakeGeometryProbe({ onGeometryChange }: GeometryProbeProps) {
  activeGeometryEmitter = (payload) =>
    onGeometryChange({
      nativeEvent: payload,
    } as Parameters<GeometryProbeProps["onGeometryChange"]>[0]);
  return null;
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  activeGeometryEmitter = null;
  await act(async () => root.render(null));
});

describe("ViewportProvider (web)", () => {
  it("tracks window resizes across the 600px compact boundary", async () => {
    let latest: { snapshot: ViewportSnapshot; isCompact: boolean } | null = null;
    function Reader() {
      latest = {
        snapshot: useViewportSnapshot(),
        isCompact: useIsCompactFormFactor(),
      };
      return null;
    }

    await page.viewport(1024, 720);
    await act(async () => {
      root.render(
        <ViewportProvider>
          <Reader />
        </ViewportProvider>,
      );
    });

    await expect.poll(() => latest?.snapshot.width).toBe(1024);
    expect(latest!.snapshot.height).toBe(720);
    expect(latest!.isCompact).toBe(false);

    await page.viewport(480, 720);
    await expect.poll(() => latest?.snapshot.width).toBe(480);
    expect(latest!.isCompact).toBe(true);

    await page.viewport(600, 720);
    await expect.poll(() => latest?.snapshot.width).toBe(600);
    expect(latest!.isCompact).toBe(false);
  });

  it("does not rerender compact-only callers when height or non-crossing width changes", async () => {
    let compactRenderCount = 0;
    let lastCompact: boolean | null = null;
    function CompactOnlyReader() {
      compactRenderCount++;
      lastCompact = useIsCompactFormFactor();
      return null;
    }

    await page.viewport(1280, 800);
    await act(async () => {
      root.render(
        <ViewportProvider>
          <CompactOnlyReader />
        </ViewportProvider>,
      );
    });

    await expect.poll(() => lastCompact).toBe(false);
    const settledRenders = compactRenderCount;

    // Resize width and height while staying on the wide side of 600px
    await page.viewport(900, 620);
    await expect.poll(() => window.innerWidth).toBe(900);
    expect(compactRenderCount).toBe(settledRenders);

    // Crossing below 600px triggers exactly one rerender
    await page.viewport(480, 620);
    await expect.poll(() => lastCompact).toBe(true);
    expect(compactRenderCount).toBe(settledRenders + 1);
  });

  it("reacts to window resizes outside ViewportProvider (error-boundary fallback)", async () => {
    let latest: { width: number; isCompact: boolean } | null = null;
    function FallbackReader() {
      latest = {
        width: useViewportSnapshot().width,
        isCompact: useIsCompactFormFactor(),
      };
      return null;
    }

    await page.viewport(900, 700);
    await act(async () => {
      root.render(<FallbackReader />);
    });

    await expect.poll(() => latest).toEqual({ width: 900, isCompact: false });

    await page.viewport(420, 700);
    await expect.poll(() => latest).toEqual({ width: 420, isCompact: true });
  });
});

describe("NativeViewportProviderView", () => {
  it("publishes bounds, safe area, topBand, divisions, and compact flag atomically without mismatch-null", async () => {
    const observations: Array<{
      width: number;
      height: number;
      topInset: number;
      windowBottomInset: number;
      isCompact: boolean;
      hasLayout: boolean;
      topBandTop: number | null;
      divisionCount: number;
    }> = [];
    let renderCount = 0;

    function Observer() {
      renderCount++;
      const snapshot = useViewportSnapshot();
      const safeArea = useSafeAreaInsets();
      const windowSafeArea = useWindowSafeAreaInsets();
      const layout = useWindowLayout();
      const topBand = useTopBand();
      const isCompact = useIsCompactFormFactor();
      observations.push({
        width: snapshot.width,
        height: snapshot.height,
        topInset: safeArea.top,
        windowBottomInset: windowSafeArea.bottom,
        isCompact,
        hasLayout: layout !== null,
        topBandTop: topBand?.top ?? null,
        divisionCount: snapshot.divisions.length,
      });
      return null;
    }

    await page.viewport(1280, 800);
    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={INITIAL_SAFE_AREA}>
          <NativeViewportProviderView probeComponent={FakeGeometryProbe}>
            <Observer />
          </NativeViewportProviderView>
        </SafeAreaInsetsContext.Provider>,
      );
    });

    const foldEvent: NativeWindowGeometryEvent = {
      bounds: { x: 0, y: 0, width: 480, height: 800 },
      safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 },
      verticalBarEdge: "none",
      verticalBar: null,
      bottomClearance: 24,
      topBar: { x: 16, y: 18, width: 320, height: 44 },
      occlusions: [{ x: 336, y: 0, width: 144, height: 44 }],
      divisions: [],
      fontScale: 1.2,
    };

    observations.length = 0;
    const rendersBeforeFold = renderCount;
    await act(async () => {
      activeGeometryEmitter!(foldEvent);
    });

    // Single atomic commit: compact width + resolved insets + non-null layout (even though
    // window.innerWidth is still 1280 — no #8886 mismatch-null window!)
    expect(observations).toEqual([
      {
        width: 480,
        height: 800,
        topInset: 18,
        windowBottomInset: 24,
        isCompact: true,
        hasLayout: true,
        topBandTop: 18,
        divisionCount: 0,
      },
    ]);
    expect(renderCount).toBe(rendersBeforeFold + 1);

    // Duplicate native payload produces zero extra renders
    await act(async () => {
      activeGeometryEmitter!({
        ...foldEvent,
        divisions: [],
        occlusions: [...(foldEvent.occlusions ?? [])],
      });
    });
    expect(renderCount).toBe(rendersBeforeFold + 1);

    // Unfold to book-fold wide geometry in one atomic commit
    observations.length = 0;
    await act(async () => {
      activeGeometryEmitter!({
        bounds: { x: 0, y: 0, width: 900, height: 800 },
        safeAreaInsets: { top: 32, right: 0, bottom: 20, left: 0 },
        verticalBarEdge: "none",
        verticalBar: null,
        bottomClearance: null,
        topBar: null,
        occlusions: [],
        divisions: [{ x: 440, y: 0, width: 20, height: 800 }],
        fontScale: 1.2,
      });
    });

    expect(observations).toEqual([
      {
        width: 900,
        height: 800,
        topInset: 32,
        windowBottomInset: 20,
        isCompact: false,
        hasLayout: true,
        topBandTop: null,
        divisionCount: 1,
      },
    ]);
  });

  it("falls back cleanly to window dimensions and safe area when native module is unlinked", async () => {
    let latest: { width: number; top: number; isCompact: boolean } | null = null;
    function Reader() {
      const snapshot = useViewportSnapshot();
      const isCompact = useIsCompactFormFactor();
      latest = { width: snapshot.width, top: snapshot.safeArea.top, isCompact };
      return null;
    }

    await page.viewport(500, 800);
    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={FALLBACK_SAFE_AREA}>
          <NativeViewportProviderView probeComponent={null}>
            <Reader />
          </NativeViewportProviderView>
        </SafeAreaInsetsContext.Provider>,
      );
    });

    await expect.poll(() => latest).toEqual({ width: 500, top: 28, isCompact: true });
  });
});
