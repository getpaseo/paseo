import { describe, expect, it } from "vitest";
import {
  MIN_WIDE_TOUCH_TITLE_WIDTH,
  shouldCollapseWideWorkspaceAccessories,
  type WideWorkspaceAccessoriesFitInput,
} from "./wide-workspace-accessories";

const PILL_BASE: WideWorkspaceAccessoriesFitInput = {
  toolbarStyle: "pill",
  centerWidth: 890,
  windowWidth: 1210,
  topRightObstructionWidth: 0,
  leadingSlot: "hidden",
  actionsInVerticalBar: false,
};

describe("shouldCollapseWideWorkspaceAccessories", () => {
  it("never collapses inline accessories on pointer desktop regardless of width or plugin count", () => {
    for (const centerWidth of [500, 514, 547, 669, 890, 1280]) {
      expect(
        shouldCollapseWideWorkspaceAccessories({
          ...PILL_BASE,
          toolbarStyle: "bare-icon",
          centerWidth,
          leadingSlot: "button",
          pluginButtonCount: 4,
        }),
      ).toBe(false);
    }
  });

  it.each<[string, Partial<WideWorkspaceAccessoriesFitInput>, boolean]>([
    [
      "iPad Pro 11 landscape sidebar open (890pt, 1 plugin)",
      { centerWidth: 890, pluginButtonCount: 1 },
      false,
    ],
    [
      "Duo landscape sidebar open (547pt, actions in bar)",
      { centerWidth: 547, windowWidth: 951, actionsInVerticalBar: true },
      false,
    ],
    [
      "Duo landscape sidebar closed (867pt, actions in bar)",
      { centerWidth: 867, windowWidth: 951, leadingSlot: "button", actionsInVerticalBar: true },
      false,
    ],
    [
      "iPad Pro 11 portrait sidebar closed (834pt)",
      { centerWidth: 834, windowWidth: 834, leadingSlot: "button" },
      false,
    ],
    ["iPad Pro 11 portrait sidebar open (514pt)", { centerWidth: 514, windowWidth: 834 }, true],
    [
      "Duo portrait sidebar closed (669pt - 144pt clock = 509pt)",
      { centerWidth: 669, windowWidth: 669, topRightObstructionWidth: 144, leadingSlot: "button" },
      true,
    ],
    [
      "590pt without web Open in editor or host notice fits (>=140pt)",
      { centerWidth: 590, windowWidth: 900, hasOpenInEditor: false },
      false,
    ],
    [
      "590pt with web Open in editor collapses (<140pt)",
      { centerWidth: 590, windowWidth: 900, hasOpenInEditor: true },
      true,
    ],
    [
      "590pt with HostRefusal trigger collapses (<140pt)",
      { centerWidth: 590, windowWidth: 900, hasHostNotice: true },
      true,
    ],
    [
      "590pt with sidebar toggle placeholder reserves 44pt and collapses",
      { centerWidth: 590, windowWidth: 900, leadingSlot: "placeholder" },
      true,
    ],
    [
      "650pt tablet browser with 3 plugin buttons (>=1100pt window) collapses to preserve 140pt title",
      { centerWidth: 650, windowWidth: 1100, pluginButtonCount: 3, hasOpenInEditor: true },
      true,
    ],
    [
      "650pt tablet with 2 plugin buttons (>=1100pt window) collapses to preserve 140pt title",
      { centerWidth: 650, windowWidth: 1100, pluginButtonCount: 2 },
      true,
    ],
    [
      "890pt iPad landscape with 3 plugin buttons collapses instead of crushing title",
      { centerWidth: 890, windowWidth: 1210, pluginButtonCount: 3 },
      true,
    ],
    [
      "890pt iPad landscape with 2 plugin buttons keeps inline controls (>=230pt title)",
      { centerWidth: 890, windowWidth: 1210, pluginButtonCount: 2 },
      false,
    ],
    [
      "650pt tablet (<1100pt window caps to 1 plugin + overflow) still folds when Open in editor is present",
      { centerWidth: 650, windowWidth: 950, pluginButtonCount: 3, hasOpenInEditor: true },
      true,
    ],
  ])("%s", (_label, overrides, expected) => {
    expect(MIN_WIDE_TOUCH_TITLE_WIDTH).toBe(140);
    expect(shouldCollapseWideWorkspaceAccessories({ ...PILL_BASE, ...overrides })).toBe(expected);
  });
});
