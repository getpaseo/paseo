/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { Text } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SheetBottomInset } from "@/components/adaptive-modal-sheet";
import { BottomSafeAreaInset } from "./bottom-safe-area-inset";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => cleanup());

const INSETS_48 = { top: 24, right: 0, bottom: 48, left: 0 };
const INSETS_0 = { top: 0, right: 0, bottom: 0, left: 0 };
const NON_ZERO_CASES = [
  { bottom: 48, insets: { top: 24, right: 8, bottom: 48, left: 4 } },
  { bottom: 34, insets: { top: 24, right: 8, bottom: 34, left: 4 } },
] as const;

function InsetsProbe() {
  const insets = useSafeAreaInsets();
  return (
    <Text testID="descendant-insets">
      {`${insets.top}|${insets.right}|${insets.bottom}|${insets.left}`}
    </Text>
  );
}

describe("BottomSafeAreaInset", () => {
  it.each(NON_ZERO_CASES)(
    "applies paddingBottom=$bottom and zeroes SafeAreaInsetsContext.bottom for descendants",
    ({ bottom, insets }) => {
      render(
        <SafeAreaInsetsContext.Provider value={insets}>
          <BottomSafeAreaInset testID="host-boundary">
            <InsetsProbe />
          </BottomSafeAreaInset>
        </SafeAreaInsetsContext.Provider>,
      );

      expect(screen.getByTestId("host-boundary").style.paddingBottom).toBe(`${bottom}px`);
      expect(screen.getByTestId("descendant-insets").textContent).toBe("24|8|0|4");
    },
  );

  it("does not double-pad when nested inside SheetBottomInset", () => {
    render(
      <SafeAreaInsetsContext.Provider value={INSETS_48}>
        <SheetBottomInset testID="sheet-boundary">
          <BottomSafeAreaInset testID="host-boundary">
            <InsetsProbe />
          </BottomSafeAreaInset>
        </SheetBottomInset>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(screen.getByTestId("sheet-boundary").style.paddingBottom).toBe("48px");
    expect(screen.getByTestId("host-boundary").style.paddingBottom).toBe("");
    expect(screen.getByTestId("descendant-insets").textContent).toBe("24|0|0|0");
  });

  it("adds no bottom padding when insets.bottom is 0", () => {
    render(
      <SafeAreaInsetsContext.Provider value={INSETS_0}>
        <BottomSafeAreaInset testID="host-boundary">
          <InsetsProbe />
        </BottomSafeAreaInset>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(screen.getByTestId("host-boundary").style.paddingBottom).toBe("");
    expect(screen.getByTestId("descendant-insets").textContent).toBe("0|0|0|0");
  });
});
