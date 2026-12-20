import React, { act } from "react";
import { createRoot } from "react-dom/client";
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

afterEach(() => {
  // Each measurement unmounts its own host.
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

function measureSafeArea(node: React.ReactNode): {
  clearance: number;
  descendantInsets: string;
} {
  const host = document.createElement("div");
  host.style.width = "390px";
  host.style.height = `${FRAME_HEIGHT}px`;
  host.style.display = "flex";
  host.style.flexDirection = "column";
  document.body.appendChild(host);
  const hostRoot = createRoot(host);
  try {
    act(() => hostRoot.render(node));
    const clearance =
      host.getBoundingClientRect().bottom -
      queryEl(host, "bottom-bar").getBoundingClientRect().bottom;
    const descendantInsets = queryEl(host, "descendant-insets").textContent ?? "";
    return { clearance, descendantInsets };
  } finally {
    act(() => hostRoot.unmount());
    host.remove();
  }
}

function queryEl(host: HTMLElement, testID: string): HTMLElement {
  const el = host.querySelector(`[data-testid="${testID}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing element ${testID}`);
  return el;
}

describe("BottomSafeAreaInset", () => {
  it.each(NON_ZERO_CASES)(
    "clears bottom=$bottom relative to zero inset and zeroes descendant bottom inset",
    ({ insets }) => {
      const baseline = measureSafeArea(
        <SafeAreaInsetsContext.Provider value={INSETS_0}>
          <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
            <BottomPinnedSurface />
          </BottomSafeAreaInset>
        </SafeAreaInsetsContext.Provider>,
      );
      const padded = measureSafeArea(
        <SafeAreaInsetsContext.Provider value={insets}>
          <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
            <BottomPinnedSurface />
          </BottomSafeAreaInset>
        </SafeAreaInsetsContext.Provider>,
      );

      expect(padded.clearance).toBeGreaterThan(baseline.clearance);
      expect(padded.descendantInsets).toBe("24|8|0|4");
    },
  );

  it("consumes bottom inset once when nested inside SheetBottomInset", () => {
    const single = measureSafeArea(
      <SafeAreaInsetsContext.Provider value={INSETS_48}>
        <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
          <BottomPinnedSurface />
        </BottomSafeAreaInset>
      </SafeAreaInsetsContext.Provider>,
    );
    const nested = measureSafeArea(
      <SafeAreaInsetsContext.Provider value={INSETS_48}>
        <SheetBottomInset style={FILL_STYLE} testID="sheet-boundary">
          <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
            <BottomPinnedSurface />
          </BottomSafeAreaInset>
        </SheetBottomInset>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(nested.clearance).toBeCloseTo(single.clearance, 1);
    expect(nested.descendantInsets).toBe("24|0|0|0");
  });

  it("preserves zero bottom inset for descendants when insets.bottom is 0", () => {
    const baseline = measureSafeArea(
      <SafeAreaInsetsContext.Provider value={INSETS_0}>
        <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
          <BottomPinnedSurface />
        </BottomSafeAreaInset>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(baseline.descendantInsets).toBe("0|0|0|0");
  });
});
