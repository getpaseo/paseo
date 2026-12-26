import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Text, View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

const sheetSharedValue = (value: unknown) => ({
  get: () => value,
  set: () => undefined,
  value,
});

// `vitest.config.ts` aliases `@gorhom/bottom-sheet` to a no-op stub whose `BottomSheetModal`
// returns `null` and whose `containerHeight` is `0`. Provide a layout-faithful passthrough so
// the real `SheetVisibleFrame` and `AdaptiveModalSheet` header render inside the browser viewport.
vi.mock("@gorhom/bottom-sheet", async () => {
  const ReactModule = await import("react");
  const { View: RNView, ScrollView: RNScrollView } = await import("react-native");
  const PassThrough = ({ children }: { children?: ReactNode }) => children;
  const BottomSheetModal = ReactModule.forwardRef(({ children }: { children?: ReactNode }, ref) => {
    ReactModule.useImperativeHandle(ref, () => ({
      present: () => undefined,
      dismiss: () => undefined,
      snapToIndex: () => undefined,
      snapToPosition: () => undefined,
      expand: () => undefined,
      collapse: () => undefined,
      close: () => undefined,
      forceClose: () => undefined,
    }));
    return ReactModule.createElement(RNView, { style: { width: "100%", height: 500 } }, children);
  });
  return {
    default: BottomSheetModal,
    BottomSheetModal,
    BottomSheetModalProvider: PassThrough,
    BottomSheetModalInternalProvider: PassThrough,
    BottomSheetBackdrop: () => null,
    BottomSheetHandle: () => null,
    BottomSheetScrollView: RNScrollView,
    BottomSheetFlatList: RNScrollView,
    BottomSheetView: RNView,
    BottomSheetTextInput: () => null,
    KEYBOARD_STATUS: { SHOWN: "SHOWN", HIDDEN: "HIDDEN" },
    INITIAL_CONTAINER_LAYOUT: {
      height: 500,
      offset: { top: 0, bottom: 0, left: 0, right: 0 },
    },
    useBottomSheetModal: () => ({
      dismiss: () => false,
      dismissAll: () => undefined,
    }),
    useBottomSheet: () => ({
      close: () => undefined,
      dismiss: () => undefined,
      expand: () => undefined,
      collapse: () => undefined,
      snapToIndex: () => undefined,
      snapToPosition: () => undefined,
      forceClose: () => undefined,
    }),
    useBottomSheetGestureHandlers: () => {
      const ignore = () => undefined;
      return {
        handlePanGestureHandler: {
          handleOnStart: ignore,
          handleOnChange: ignore,
          handleOnEnd: ignore,
          handleOnFinalize: ignore,
        },
      };
    },
    useBottomSheetModalInternal: () => ({
      hostName: "bottom-sheet",
      containerLayoutState: sheetSharedValue({
        height: 500,
        offset: { top: 0, bottom: 0, left: 0, right: 0 },
      }),
      mountSheet: () => undefined,
      unmountSheet: () => undefined,
      willUnmountSheet: () => undefined,
    }),
    useBottomSheetInternal: () => ({
      animatedDetentsState: sheetSharedValue({ detents: [100] }),
      animatedKeyboardState: sheetSharedValue({ heightWithinContainer: 0, status: "HIDDEN" }),
      animatedLayoutState: sheetSharedValue({ containerHeight: 500, handleHeight: 24 }),
      animatedPosition: sheetSharedValue(100),
    }),
  };
});

import { CoreRegistriesProvider } from "@/core-actions/testing";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { SheetVisibleFrame } from "./visible-frame";

beforeEach(() => {
  vi.stubGlobal("React", React);
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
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
          <CoreRegistriesProvider>{children}</CoreRegistriesProvider>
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
