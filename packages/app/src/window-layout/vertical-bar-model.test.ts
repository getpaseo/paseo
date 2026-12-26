import { describe, expect, it } from "vitest";
import {
  fitVerticalBarGroups,
  measureStackedBarHeight,
  measureVerticalBarGroupHeight,
  resolveAvailableBarHeight,
  resolveBarUse,
  resolveVerticalBarColumnFrame,
  type VerticalBarGroupLayout,
} from "./vertical-bar-model";

const FOLDED_PORTRAIT_BAR = { x: 396, y: 174, width: 44, height: 470 };
const FOLDED_LANDSCAPE_BAR = { x: 26, y: 82, width: 44, height: 350 };
const UNFOLDED_LANDSCAPE_BAR = { x: 881, y: 124, width: 44, height: 511 };

describe("resolveBarUse", () => {
  it("routes phone-shell Duo poses to everything and wide unfolded landscape center to actions", () => {
    const foldedPortrait = {
      canDockSidebars: false,
      viewport: {
        width: 466,
        height: 678,
        safeArea: { top: 26, right: 84, bottom: 26, left: 0 },
        topBand: null,
        divisions: [],
        verticalBarEdge: "trailing" as const,
        verticalBar: FOLDED_PORTRAIT_BAR,
        occlusions: [],
        fontScale: 1,
      },
    };
    const foldedLandscape = {
      canDockSidebars: false,
      viewport: {
        ...foldedPortrait.viewport,
        width: 678,
        height: 466,
        safeArea: { top: 26, right: 0, bottom: 26, left: 84 },
        verticalBarEdge: "leading" as const,
        verticalBar: FOLDED_LANDSCAPE_BAR,
      },
    };
    const unfoldedLandscape = {
      canDockSidebars: true,
      viewport: {
        ...foldedPortrait.viewport,
        width: 951,
        height: 669,
        verticalBarEdge: "trailing" as const,
        verticalBar: UNFOLDED_LANDSCAPE_BAR,
      },
    };
    const regularPhone = {
      canDockSidebars: false,
      viewport: {
        ...foldedPortrait.viewport,
        width: 390,
        height: 844,
        verticalBarEdge: "none" as const,
        verticalBar: null,
      },
    };

    expect(resolveBarUse(foldedPortrait, "center")).toBe("everything");
    expect(resolveBarUse(foldedPortrait, "leading")).toBe("everything");
    expect(resolveBarUse(foldedLandscape, "center")).toBe("everything");
    expect(resolveBarUse(foldedLandscape, "leading")).toBe("everything");

    expect(resolveBarUse(unfoldedLandscape, "center")).toBe("actions");
    expect(resolveBarUse(unfoldedLandscape, "leading")).toBe("nothing");
    expect(resolveBarUse(unfoldedLandscape, "trailing")).toBe("nothing");

    expect(resolveBarUse(regularPhone, "center")).toBe("nothing");
  });
});

describe("resolveVerticalBarColumnFrame", () => {
  it("centers a 48pt unclipped column on the 44pt system guide for both leading and trailing edges", () => {
    expect(
      resolveVerticalBarColumnFrame({ verticalBar: FOLDED_PORTRAIT_BAR, viewportHeight: 678 }),
    ).toEqual({
      left: 394,
      top: 174,
      width: 48,
      height: 470,
      bottomMargin: 34,
    });
    expect(
      resolveVerticalBarColumnFrame({ verticalBar: FOLDED_LANDSCAPE_BAR, viewportHeight: 466 }),
    ).toEqual({
      left: 24,
      top: 82,
      width: 48,
      height: 350,
      bottomMargin: 34,
    });
    expect(
      resolveVerticalBarColumnFrame({ verticalBar: UNFOLDED_LANDSCAPE_BAR, viewportHeight: 669 }),
    ).toEqual({
      left: 879,
      top: 124,
      width: 48,
      height: 511,
      bottomMargin: 34,
    });
  });
});

describe("resolveAvailableBarHeight", () => {
  it("computes remaining vertical bar height using raw keyboard height rather than bottomInset-subtracted shift", () => {
    expect(
      resolveAvailableBarHeight({
        verticalBar: FOLDED_PORTRAIT_BAR,
        viewportHeight: 678,
        rawKeyboardHeight: 0,
      }),
    ).toBe(470);
    // Folded portrait keyboard top at y=373 (rawKeyboardHeight = 305): 373 - 174 = 199pt.
    expect(
      resolveAvailableBarHeight({
        verticalBar: FOLDED_PORTRAIT_BAR,
        viewportHeight: 678,
        rawKeyboardHeight: 305,
      }),
    ).toBe(199);
  });
});

describe("fitVerticalBarGroups", () => {
  const workspaceGroups: readonly VerticalBarGroupLayout[] = [
    {
      id: "workspace-actions",
      chrome: "capsule",
      triggers: [
        { id: "tab-switcher", overflow: "allowed" },
        { id: "explorer", overflow: "allowed" },
        { id: "more", overflow: "never" },
      ],
    },
  ];

  it("measures capsule heights at 40pt per action plus 8pt concentric chrome and fits 3 actions on folded portrait with keyboard", () => {
    expect(measureVerticalBarGroupHeight(workspaceGroups[0])).toBe(128);
    expect(measureStackedBarHeight({ hasNavigation: true, groups: workspaceGroups })).toBe(188);

    const fitted = fitVerticalBarGroups({
      groups: workspaceGroups,
      availableHeight: 199,
      hasNavigation: true,
    });
    expect(fitted.overflowedTriggers).toEqual([]);
    expect(fitted.visibleGroups[0].triggers.map((t) => t.id)).toEqual([
      "tab-switcher",
      "explorer",
      "more",
    ]);
  });

  it("overflows trailing overflow-allowed triggers first while preserving overflow-never triggers", () => {
    // 154pt available: 48 (nav) + 12 (gap) + 88 (2-item capsule) = 148 <= 154 -> drops explorer only.
    const tight = fitVerticalBarGroups({
      groups: workspaceGroups,
      availableHeight: 154,
      hasNavigation: true,
    });
    expect(tight.visibleGroups[0].triggers.map((t) => t.id)).toEqual(["tab-switcher", "more"]);
    expect(tight.overflowedTriggers.map((t) => t.id)).toEqual(["explorer"]);

    // 110pt available: drops explorer and tab-switcher, keeps More (overflow: never).
    const veryTight = fitVerticalBarGroups({
      groups: workspaceGroups,
      availableHeight: 110,
      hasNavigation: true,
    });
    expect(veryTight.visibleGroups[0].triggers.map((t) => t.id)).toEqual(["more"]);
    expect(veryTight.overflowedTriggers.map((t) => t.id)).toEqual(["tab-switcher", "explorer"]);
  });
});
