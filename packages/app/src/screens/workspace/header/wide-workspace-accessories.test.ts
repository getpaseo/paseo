import { describe, expect, it } from "vitest";
import {
  MIN_WIDE_TOUCH_TITLE_WIDTH,
  shouldCollapseWideWorkspaceAccessories,
  type WideWorkspaceAccessoriesFitInput,
} from "./wide-workspace-accessories";

const PILL_BASE: WideWorkspaceAccessoriesFitInput = {
  toolbarStyle: "pill",
  centerWidth: 890,
  topRightObstructionWidth: 0,
  leadingSlot: "hidden",
  actionsInVerticalBar: false,
};

describe("shouldCollapseWideWorkspaceAccessories", () => {
  it("never collapses inline accessories on pointer desktop regardless of width or plugin budget", () => {
    for (const centerWidth of [500, 514, 547, 669, 890, 1280]) {
      expect(
        shouldCollapseWideWorkspaceAccessories({
          ...PILL_BASE,
          toolbarStyle: "bare-icon",
          centerWidth,
          leadingSlot: "button",
          pluginButtonsMaxWidth: 536,
        }),
      ).toBe(false);
    }
  });

  it.each<[string, Partial<WideWorkspaceAccessoriesFitInput>, boolean]>([
    [
      "iPad Pro 11 landscape sidebar open (890pt, 1 plugin)",
      { centerWidth: 890, pluginButtonsMaxWidth: 160 },
      false,
    ],
    [
      "Duo landscape sidebar open (547pt, actions in bar)",
      { centerWidth: 547, actionsInVerticalBar: true },
      false,
    ],
    [
      "Duo landscape sidebar closed (867pt, actions in bar)",
      { centerWidth: 867, leadingSlot: "button", actionsInVerticalBar: true },
      false,
    ],
    [
      "iPad Pro 11 portrait sidebar closed (834pt)",
      { centerWidth: 834, leadingSlot: "button" },
      false,
    ],
    ["iPad Pro 11 portrait sidebar open (514pt)", { centerWidth: 514 }, true],
    [
      "Duo portrait sidebar closed (669pt - 144pt clock = 509pt)",
      { centerWidth: 669, topRightObstructionWidth: 144, leadingSlot: "button" },
      true,
    ],
    [
      "590pt without web Open in editor or host notice fits (>=140pt)",
      { centerWidth: 590, hasOpenInEditor: false },
      false,
    ],
    [
      "590pt with web Open in editor collapses (<140pt)",
      { centerWidth: 590, hasOpenInEditor: true },
      true,
    ],
    [
      "590pt with HostRefusal trigger collapses (<140pt)",
      { centerWidth: 590, hasHostNotice: true },
      true,
    ],
    [
      "590pt with sidebar toggle placeholder reserves 44pt and collapses",
      { centerWidth: 590, leadingSlot: "placeholder" },
      true,
    ],
    [
      "650pt tablet browser with 3 plugin buttons (496pt) collapses to preserve 140pt title",
      { centerWidth: 650, pluginButtonsMaxWidth: 496, hasOpenInEditor: true },
      true,
    ],
    [
      "650pt tablet with 2 plugin buttons (328pt) collapses to preserve 140pt title",
      { centerWidth: 650, pluginButtonsMaxWidth: 328 },
      true,
    ],
    [
      "890pt iPad landscape with 3 plugin buttons (496pt) collapses instead of crushing title",
      { centerWidth: 890, pluginButtonsMaxWidth: 496 },
      true,
    ],
    [
      "890pt iPad landscape with 2 plugin buttons (328pt) keeps inline controls (>=230pt title)",
      { centerWidth: 890, pluginButtonsMaxWidth: 328 },
      false,
    ],
    [
      "650pt tablet with 1 plugin + overflow trigger (200pt) folds when Open in editor is present",
      { centerWidth: 650, pluginButtonsMaxWidth: 200, hasOpenInEditor: true },
      true,
    ],
  ])("%s", (_label, overrides, expected) => {
    expect(MIN_WIDE_TOUCH_TITLE_WIDTH).toBe(140);
    expect(shouldCollapseWideWorkspaceAccessories({ ...PILL_BASE, ...overrides })).toBe(expected);
  });
});
