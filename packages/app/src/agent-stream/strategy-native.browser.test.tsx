import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ShellLayoutProvider, type ShellIntent } from "@/shell-layout";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import type { StreamItem } from "@/types/stream";
import type { StreamViewportHandle } from "./strategy";
import {
  ESTIMATED_NATIVE_STREAM_ITEM_SIZE,
  INITIAL_NATIVE_STREAM_DRAW_DISTANCE,
  NATIVE_STREAM_DRAW_DISTANCE,
  computeEstimatedNativeListSize,
  createNativeStreamStrategy,
} from "./strategy-native";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ROW_HEIGHT = 200;
const ROW_COUNT = 25;
const VIEWPORT_WIDTH = 390;
const VIEWPORT_HEIGHT = 400;
const FILL = { flex: 1 };
const ROW_STYLE = { height: ROW_HEIGHT };

const INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: false,
  leadingPreferredWidth: 280,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
};

function makeRows(count: number): StreamItem[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "user_message" as const,
    id: `msg-${index}`,
    text: `Message ${index}`,
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  }));
}

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  await page.viewport(VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
  host = document.createElement("div");
  host.style.cssText = `display:flex;flex-direction:column;width:${VIEWPORT_WIDTH}px;height:${VIEWPORT_HEIGHT}px`;
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function countRenderedRows(): number {
  return host.querySelectorAll('[data-testid^="native-row-"]').length;
}

describe("computeEstimatedNativeListSize", () => {
  it("subtracts insets and non-floating header height, clamping at zero", () => {
    expect(
      computeEstimatedNativeListSize({
        placement: "dock",
        visible: true,
        interactive: true,
        width: 390,
        height: 844,
        insets: { top: 47, bottom: 34, left: 0, right: 0 },
        chrome: {
          width: 390,
          headerVariant: "compact",
          headerHeight: 48,
          showsTabRail: false,
          tabRailWidth: 0,
          floatingHeader: false,
          actionsPlacement: "header",
        },
      }),
    ).toEqual({ width: 390, height: 715 });

    expect(
      computeEstimatedNativeListSize({
        placement: "dock",
        visible: true,
        interactive: true,
        width: 390,
        height: 844,
        insets: { top: 47, bottom: 34, left: 0, right: 0 },
        chrome: {
          width: 390,
          headerVariant: "compact",
          headerHeight: 48,
          showsTabRail: false,
          tabRailWidth: 0,
          floatingHeader: true,
          actionsPlacement: "header",
        },
      }),
    ).toEqual({ width: 390, height: 763 });

    expect(
      computeEstimatedNativeListSize({
        placement: "dock",
        visible: true,
        interactive: true,
        width: -10,
        height: 50,
        insets: { top: 40, bottom: 40, left: 0, right: 0 },
        chrome: {
          width: 0,
          headerVariant: "compact",
          headerHeight: 48,
          showsTabRail: false,
          tabRailWidth: 0,
          floatingHeader: false,
          actionsPlacement: "header",
        },
      }),
    ).toEqual({ width: 0, height: 0 });
  });
});

describe("NativeStreamViewport", () => {
  it("mounts with a viewport-first drawDistance, expands after onReady, and reports visibility once", async () => {
    const strategy = createNativeStreamStrategy();
    const rows = makeRows(ROW_COUNT);
    const viewportRef = createRef<StreamViewportHandle | null>();
    const visibilityEvents: boolean[] = [];
    const nearBottomEvents: boolean[] = [];

    expect(INITIAL_NATIVE_STREAM_DRAW_DISTANCE).toBe(100);
    expect(NATIVE_STREAM_DRAW_DISTANCE).toBe(2000);
    expect(ESTIMATED_NATIVE_STREAM_ITEM_SIZE).toBe(220);

    await act(async () => {
      root.render(
        <ViewportProvider>
          <ShellLayoutProvider intent={INTENT} reconcileOverlayStore={false}>
            <KeyboardShiftProvider>
              <MobilePanelsProvider>
                <RetainedPanelActivity active>
                  <View style={FILL}>
                    {strategy.render({
                      agentId: "agent-1",
                      segments: {
                        historyVirtualized: [],
                        historyMounted: rows,
                        liveHead: [],
                      },
                      boundary: {
                        hasVirtualizedHistory: false,
                        hasMountedHistory: true,
                        hasLiveHead: false,
                      },
                      renderers: {
                        renderHistoryVirtualizedRow: () => null,
                        renderHistoryMountedRow: (item) => (
                          <View testID={`native-row-${item.id}`} style={ROW_STYLE} />
                        ),
                        renderLiveHeadRow: (item) => (
                          <View testID={`native-row-${item.id}`} style={ROW_STYLE} />
                        ),
                        renderLiveAuxiliary: () => null,
                      },
                      listEmptyComponent: null,
                      viewportRef,
                      routeBottomAnchorRequest: null,
                      isAuthoritativeHistoryReady: true,
                      isInitialHistoryLoading: false,
                      revealInitialHistory: true,
                      onInitialHistoryVisibilityChange: (visible) => visibilityEvents.push(visible),
                      onNearBottomChange: (value) => nearBottomEvents.push(value),
                      onNearHistoryStart: async () => false,
                      isLoadingOlderHistory: false,
                      hasOlderHistory: false,
                      olderHistoryProgressKey: null,
                      scrollEnabled: true,
                      listStyle: FILL,
                      baseListContentContainerStyle: undefined,
                      forwardListContentContainerStyle: undefined,
                      contentMaxWidth: undefined,
                    })}
                  </View>
                </RetainedPanelActivity>
              </MobilePanelsProvider>
            </KeyboardShiftProvider>
          </ShellLayoutProvider>
        </ViewportProvider>,
      );
    });

    // Initial mount uses the viewport-only drawDistance (100 dp), so far fewer than all 25 rows
    // mount on the first pass.
    const initialRowCount = countRenderedRows();
    expect(initialRowCount).toBeGreaterThan(0);
    expect(initialRowCount).toBeLessThan(10);

    // Near-bottom events must stay quiet before onReady fires.
    expect(nearBottomEvents).toEqual([]);

    // Once LegendList finishes initial placement and expansion rAFs run, visibility reports true
    // exactly once (deduped) and drawDistance expands to 2000 dp, mounting substantially more rows.
    await expect.poll(() => visibilityEvents).toContain(true);
    expect(visibilityEvents.filter((value) => value === true)).toHaveLength(1);
    await expect.poll(countRenderedRows).toBeGreaterThan(initialRowCount + 4);
  });
});
