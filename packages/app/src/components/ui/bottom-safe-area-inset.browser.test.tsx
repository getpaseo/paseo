import React from "react";
import { Pressable, Text, View } from "react-native";
import { useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";
import { beforeEach, describe, it, vi } from "vitest";
import {
  expectClearsBottomInset,
  expectConsumesBottomInsetOnce,
  expectPreservesZeroBottomInset,
} from "@/test/safe-area-inset";
import { BottomSafeAreaInset } from "./bottom-safe-area-inset";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const FILL_STYLE = { flex: 1, minHeight: 0 };
const BOTTOM_BAR_STYLE = { padding: 12 };
const INSETS_48: EdgeInsets = { top: 24, right: 0, bottom: 48, left: 0 };
const NON_ZERO_CASES = [
  { bottom: 48, insets: { top: 24, right: 8, bottom: 48, left: 4 } },
  { bottom: 34, insets: { top: 24, right: 8, bottom: 34, left: 4 } },
] as const;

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

const PROBE = {
  renderSubject: () => (
    <BottomSafeAreaInset style={FILL_STYLE} testID="host-boundary">
      <BottomPinnedSurface />
    </BottomSafeAreaInset>
  ),
  barTestID: "bottom-bar",
  descendantTestID: "descendant-insets",
};

describe("BottomSafeAreaInset", () => {
  it.each(NON_ZERO_CASES)(
    "clears bottom=$bottom relative to zero inset and zeroes descendant bottom inset",
    ({ insets }) => {
      expectClearsBottomInset({
        ...PROBE,
        insets,
        expectedDescendantInsets: "24|8|0|4",
      });
    },
  );

  it("consumes bottom inset once when nested inside SheetBottomInset", () => {
    expectConsumesBottomInsetOnce({
      ...PROBE,
      insets: INSETS_48,
      expectedDescendantInsets: "24|0|0|0",
    });
  });

  it("preserves zero bottom inset for descendants when insets.bottom is 0", () => {
    expectPreservesZeroBottomInset({
      ...PROBE,
      expectedDescendantInsets: "0|0|0|0",
    });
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
