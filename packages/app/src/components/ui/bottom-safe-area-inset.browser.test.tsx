import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, Text, View } from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SheetBottomInset } from "@/components/adaptive-modal-sheet";
import { BottomSafeAreaInset } from "./bottom-safe-area-inset";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const FRAME_HEIGHT = 600;
const FILL_STYLE = { flex: 1, minHeight: 0 };
const BOTTOM_BAR_STYLE = { padding: 12 };
const INSETS_48: EdgeInsets = { top: 24, right: 0, bottom: 48, left: 0 };
const INSETS_0: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const NON_ZERO_CASES = [
  { bottom: 48, insets: { top: 24, right: 8, bottom: 48, left: 4 } },
  { bottom: 34, insets: { top: 24, right: 8, bottom: 34, left: 4 } },
] as const;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function BottomPinnedSurface() {
  const insets = useSafeAreaInsets();
  return (
    <View style={FILL_STYLE}>
      <View style={FILL_STYLE}>
        <Text testID="descendant-insets">
          {`${insets.top}|${insets.right}|${insets.bottom}|${insets.left}`}
        </Text>
      </View>
      <View testID="bottom-bar" style={BOTTOM_BAR_STYLE}>
        <Pressable accessibilityRole="button">
          <Text>Submit</Text>
        </Pressable>
      </View>
    </View>
  );
}

function mount(node: React.ReactNode) {
  container = document.createElement("div");
  container.style.width = "390px";
  container.style.height = `${FRAME_HEIGHT}px`;
  container.style.display = "flex";
  container.style.flexDirection = "column";
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(node));
  return container;
}

function queryEl(host: HTMLElement, testID: string): HTMLElement {
  const el = host.querySelector(`[data-testid="${testID}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing element ${testID}`);
  return el;
}

describe("BottomSafeAreaInset", () => {
  it.each(NON_ZERO_CASES)(
    "clears bottom=$bottom in Chromium layout and zeroes descendant bottom inset",
    ({ bottom, insets }) => {
      const host = mount(
        <SafeAreaInsetsContext.Provider value={insets}>
          <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
            <BottomPinnedSurface />
          </BottomSafeAreaInset>
        </SafeAreaInsetsContext.Provider>,
      );

      const frameRect = host.getBoundingClientRect();
      const boundary = queryEl(host, "host-boundary");
      const bottomBarRect = queryEl(host, "bottom-bar").getBoundingClientRect();

      expect(getComputedStyle(boundary).paddingBottom).toBe(`${bottom}px`);
      expect(bottomBarRect.bottom).toBeLessThanOrEqual(frameRect.bottom - bottom + 1);
      expect(bottomBarRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - bottom - 1);
      expect(queryEl(host, "descendant-insets").textContent).toBe("24|8|0|4");
    },
  );

  it("does not double-pad when nested inside SheetBottomInset", () => {
    const host = mount(
      <SafeAreaInsetsContext.Provider value={INSETS_48}>
        <SheetBottomInset style={FILL_STYLE} testID="sheet-boundary">
          <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
            <BottomPinnedSurface />
          </BottomSafeAreaInset>
        </SheetBottomInset>
      </SafeAreaInsetsContext.Provider>,
    );

    const frameRect = host.getBoundingClientRect();
    const sheet = queryEl(host, "sheet-boundary");
    const boundary = queryEl(host, "host-boundary");
    const bottomBarRect = queryEl(host, "bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(sheet).paddingBottom).toBe("48px");
    expect(getComputedStyle(boundary).paddingBottom).toBe("0px");
    expect(bottomBarRect.bottom).toBeLessThanOrEqual(frameRect.bottom - 48 + 1);
    expect(bottomBarRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 48 - 1);
    expect(queryEl(host, "descendant-insets").textContent).toBe("24|0|0|0");
  });

  it("adds no bottom padding when insets.bottom is 0", () => {
    const host = mount(
      <SafeAreaInsetsContext.Provider value={INSETS_0}>
        <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
          <BottomPinnedSurface />
        </BottomSafeAreaInset>
      </SafeAreaInsetsContext.Provider>,
    );

    const frameRect = host.getBoundingClientRect();
    const boundary = queryEl(host, "host-boundary");
    const bottomBarRect = queryEl(host, "bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(boundary).paddingBottom).toBe("0px");
    expect(bottomBarRect.bottom).toBeLessThanOrEqual(frameRect.bottom + 1);
    expect(bottomBarRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 1);
    expect(queryEl(host, "descendant-insets").textContent).toBe("0|0|0|0");
  });

  it("omits bottom padding and preserves descendant bottom inset when applyPadding is false", () => {
    const host = mount(
      <SafeAreaInsetsContext.Provider value={INSETS_48}>
        <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary" applyPadding={false}>
          <BottomPinnedSurface />
        </BottomSafeAreaInset>
      </SafeAreaInsetsContext.Provider>,
    );

    const frameRect = host.getBoundingClientRect();
    const boundary = queryEl(host, "host-boundary");
    const bottomBarRect = queryEl(host, "bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(boundary).paddingBottom).toBe("0px");
    expect(bottomBarRect.bottom).toBeLessThanOrEqual(frameRect.bottom + 1);
    expect(bottomBarRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 1);
    expect(queryEl(host, "descendant-insets").textContent).toBe("24|0|48|0");
  });
});
