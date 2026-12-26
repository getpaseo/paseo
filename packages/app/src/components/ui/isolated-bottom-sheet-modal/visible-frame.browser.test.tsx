import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Text, View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

vi.mock("@gorhom/bottom-sheet", async () => {
  const { createGorhomSheetPassthrough } = await import("./testing/gorhom-passthrough");
  return createGorhomSheetPassthrough(500);
});

import { CoreRegistriesProvider } from "@/core-actions/testing";
import { DragProvider } from "@/dnd";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { SheetVisibleFrame } from "./visible-frame";

beforeEach(() => {
  vi.stubGlobal("React", React);
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
    await page.viewport(1280, 800);
  }
  vi.unstubAllGlobals();
});

const NOOP = () => {};
const SHEET_HEADER = { title: "Agent settings" } as const;
const CLOSE_ROW_STYLE = { flexDirection: "row", justifyContent: "flex-end" } as const;
const getWindowWidth = () => Dimensions.get("window").width;

function ChildInsetsProbe() {
  const insets = useSafeAreaInsets();
  return <Text testID="sheet-child-insets">{JSON.stringify(insets)}</Text>;
}

function SheetTestProviders({
  insets,
  children,
}: {
  insets: { top: number; right: number; bottom: number; left: number };
  children: ReactNode;
}) {
  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaInsetsContext.Provider value={insets}>
        <ViewportProvider>
          <CoreRegistriesProvider>
            <DragProvider>{children}</DragProvider>
          </CoreRegistriesProvider>
        </ViewportProvider>
      </SafeAreaInsetsContext.Provider>
    </I18nextProvider>
  );
}

function mountSheetNode(
  pose: {
    width: number;
    height: number;
    insets: { top: number; right: number; bottom: number; left: number };
  },
  node: ReactNode,
) {
  container = document.createElement("div");
  container.style.cssText = `width:${pose.width}px;height:${pose.height}px;display:flex;flex-direction:column;position:relative;`;
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<SheetTestProviders insets={pose.insets}>{node}</SheetTestProviders>);
  });
}

const FOLDED_DUO_SHEET_CASES = [
  {
    name: "folded portrait (466x678, right inset 84)",
    width: 466,
    height: 678,
    insets: { top: 26, right: 84, bottom: 26, left: 0 },
    contentArea: { x: 0, width: 382 },
  },
  {
    name: "folded landscape (678x466, left inset 84)",
    width: 678,
    height: 466,
    insets: { top: 26, right: 0, bottom: 26, left: 84 },
    contentArea: { x: 84, width: 594 },
  },
] as const;

describe("SheetVisibleFrame content-area clamping (#13291)", () => {
  for (const pose of FOLDED_DUO_SHEET_CASES) {
    it(`keeps AdaptiveModalSheet close button inside contentArea and zeroes descendant side insets on ${pose.name}`, async () => {
      await page.viewport(pose.width, pose.height);
      await expect.poll(getWindowWidth).toBe(pose.width);

      mountSheetNode(
        pose,
        <AdaptiveModalSheet
          visible
          header={SHEET_HEADER}
          showCloseButton
          onClose={NOOP}
          contextBridge={null}
          testID="agent-settings-sheet"
        >
          <ChildInsetsProbe />
        </AdaptiveModalSheet>,
      );

      await expect
        .poll(() => {
          const el = document.querySelector('[aria-label="Close"]');
          return el instanceof HTMLElement && el.getBoundingClientRect().width > 0;
        })
        .toBe(true);

      const closeButton = document.querySelector('[aria-label="Close"]') as HTMLElement;
      const closeRect = closeButton.getBoundingClientRect();
      expect(closeRect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
      expect(closeRect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);

      const probeText =
        document.querySelector('[data-testid="sheet-child-insets"]')?.textContent ?? "null";
      const childInsets = JSON.parse(probeText);
      expect(childInsets).toEqual({
        top: pose.insets.top,
        bottom: pose.insets.bottom,
        left: 0,
        right: 0,
      });
    });
  }

  it("clamps a root-host SheetVisibleFrame inside contentArea on unfolded landscape (951x669, right inset 84)", async () => {
    const pose = {
      width: 951,
      height: 669,
      insets: { top: 26, right: 84, bottom: 26, left: 0 },
      contentArea: { x: 0, width: 867 },
    };
    await page.viewport(pose.width, pose.height);
    await expect.poll(getWindowWidth).toBe(pose.width);

    mountSheetNode(
      pose,
      <SheetVisibleFrame safeAreaInset="frame">
        <View style={CLOSE_ROW_STYLE}>
          <Text testID="root-sheet-end">Close</Text>
        </View>
        <ChildInsetsProbe />
      </SheetVisibleFrame>,
    );

    await expect
      .poll(() => {
        const el = document.querySelector('[data-testid="root-sheet-end"]');
        return el instanceof HTMLElement && el.getBoundingClientRect().width > 0;
      })
      .toBe(true);

    const endEl = document.querySelector('[data-testid="root-sheet-end"]') as HTMLElement;
    const endRect = endEl.getBoundingClientRect();
    expect(endRect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);

    const probeText =
      document.querySelector('[data-testid="sheet-child-insets"]')?.textContent ?? "null";
    const childInsets = JSON.parse(probeText);
    expect(childInsets).toEqual({
      top: pose.insets.top,
      bottom: pose.insets.bottom,
      left: 0,
      right: 0,
    });
  });
});
