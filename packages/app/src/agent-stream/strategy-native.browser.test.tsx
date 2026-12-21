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
import { computeEstimatedNativeListSize, createNativeStreamStrategy } from "./strategy-native";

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
    let rowsAtFirstVisibility: number | null = null;
    let nearBottomCountAtFirstVisibility: number | null = null;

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
                      onInitialHistoryVisibilityChange: (visible) => {
                        visibilityEvents.push(visible);
                        if (visible && rowsAtFirstVisibility === null) {
                          rowsAtFirstVisibility = countRenderedRows();
                          nearBottomCountAtFirstVisibility = nearBottomEvents.length;
                        }
                      },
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

    // Wait for initial visibility transition, then confirm drawDistance expands past it.
    await expect.poll(() => rowsAtFirstVisibility).not.toBeNull();
    expect(rowsAtFirstVisibility).toBeGreaterThan(0);
    expect(rowsAtFirstVisibility).toBeLessThan(10);
    // Near-bottom events must stay quiet before onReady fires.
    expect(nearBottomCountAtFirstVisibility).toBe(0);

    await expect.poll(countRenderedRows).toBeGreaterThan((rowsAtFirstVisibility ?? 0) + 4);
    // Check the full event sequence after expansion finishes so late duplicates fail.
    expect(visibilityEvents).toEqual([false, true]);
  });
});
