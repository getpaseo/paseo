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
  leadingPillVisible: false,
  actionsInVerticalBar: false,
};

describe("shouldCollapseWideWorkspaceAccessories", () => {
  it("never collapses inline accessories on pointer desktop regardless of width", () => {
    for (const centerWidth of [500, 514, 547, 669, 890, 1280]) {
      expect(
        shouldCollapseWideWorkspaceAccessories({
          ...PILL_BASE,
          toolbarStyle: "bare-icon",
          centerWidth,
          leadingPillVisible: true,
        }),
      ).toBe(false);
    }
  });

  it.each<[string, Partial<WideWorkspaceAccessoriesFitInput>, boolean]>([
    ["iPad Pro 11 landscape sidebar open (890pt)", { centerWidth: 890 }, false],
    [
      "Duo landscape sidebar open (547pt, actions in bar)",
      { centerWidth: 547, actionsInVerticalBar: true },
      false,
    ],
    [
      "Duo landscape sidebar closed (867pt, actions in bar)",
      { centerWidth: 867, leadingPillVisible: true, actionsInVerticalBar: true },
      false,
    ],
    [
      "iPad Pro 11 portrait sidebar closed (834pt)",
      { centerWidth: 834, leadingPillVisible: true },
      false,
    ],
    ["iPad Pro 11 portrait sidebar open (514pt)", { centerWidth: 514 }, true],
    [
      "Duo portrait sidebar closed (669pt - 144pt clock = 509pt)",
      { centerWidth: 669, topRightObstructionWidth: 144, leadingPillVisible: true },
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
  ])("%s", (_label, overrides, expected) => {
    expect(MIN_WIDE_TOUCH_TITLE_WIDTH).toBe(140);
    expect(shouldCollapseWideWorkspaceAccessories({ ...PILL_BASE, ...overrides })).toBe(expected);
  });
});
