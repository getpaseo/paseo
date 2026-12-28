/**
 * @vitest-environment jsdom
 */
import React from "react";
import { render, screen } from "@testing-library/react";
import { Text } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCompactSheetKeyboardBehavior,
  getDialogPresentation,
  SheetBottomInset,
} from "./adaptive-modal-sheet";

beforeEach(() => vi.stubGlobal("React", React));

const SCREEN_INSETS = { top: 24, right: 0, bottom: 34, left: 0 };

function BottomInsetProbe() {
  return <Text testID="content-bottom-inset">{String(useSafeAreaInsets().bottom)}</Text>;
}

describe("SheetBottomInset", () => {
  it("pads the bottom inset once and leaves none for its content", () => {
    render(
      <SafeAreaInsetsContext.Provider value={SCREEN_INSETS}>
        <SheetBottomInset testID="sheet-body">
          <BottomInsetProbe />
        </SheetBottomInset>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(screen.getByTestId("sheet-body").style.paddingBottom).toBe("34px");
    // Content that pads the inset itself, like the composer dock, must not pad it again.
    expect(screen.getByTestId("content-bottom-inset").textContent).toBe("0");
  });
});

describe("getCompactSheetKeyboardBehavior", () => {
  it.each(["android", "ios"] as const)("lifts a short single-snap sheet on %s", (platform) => {
    expect(getCompactSheetKeyboardBehavior(["40%"], platform)).toBe("interactive");
  });

  it.each(["android", "ios"] as const)(
    "keeps tall single-snap sheets extending on %s so the handle stays below the status bar",
    (platform) => {
      expect(getCompactSheetKeyboardBehavior(["90%"], platform)).toBe("extend");
      expect(getCompactSheetKeyboardBehavior(["92%"], platform)).toBe("extend");
    },
  );

  it("keeps multi-snap sheets and web extending", () => {
    expect(getCompactSheetKeyboardBehavior(["40%", "90%"], "android")).toBe("extend");
    expect(getCompactSheetKeyboardBehavior(["40%", "90%"], "ios")).toBe("extend");
    expect(getCompactSheetKeyboardBehavior(["40%"], "web")).toBe("extend");
  });
});

describe("getDialogPresentation", () => {
  it("shows a bottom sheet on compact screens and a dialog on wide ones, on every host", () => {
    for (const hasDom of [true, false]) {
      expect(getDialogPresentation({ isCompact: true, hasDom }).surface).toBe("sheet");
      expect(getDialogPresentation({ isCompact: false, hasDom }).surface).toBe("dialog");
    }
  });

  it("closes a dialog on Back through its owner so the fade runs, and dismisses a bottom sheet in place", () => {
    expect(getDialogPresentation({ isCompact: false, hasDom: false }).back).toBe("close");
    expect(getDialogPresentation({ isCompact: true, hasDom: false }).back).toBe("dismiss");
  });

  it("keeps the app-wide sheet stack as the host wherever there is no DOM to portal into", () => {
    expect(getDialogPresentation({ isCompact: false, hasDom: false }).host).toBe("stack");
    expect(getDialogPresentation({ isCompact: true, hasDom: false }).host).toBe("stack");
    expect(getDialogPresentation({ isCompact: true, hasDom: true }).host).toBe("stack");
    expect(getDialogPresentation({ isCompact: false, hasDom: true }).host).toBe("portal");
  });
});
