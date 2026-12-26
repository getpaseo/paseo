import { describe, expect, it } from "vitest";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import type { WindowLayoutRect } from "./model";
import {
  fitVerticalBarGroups,
  measureStackedBarHeight,
  measureVerticalBarGroupHeight,
  resolveAvailableBarHeight,
  resolveBarUse,
  resolveVerticalBarColumn,
  type VerticalBarGroupSpec,
  type VerticalBarRegion,
} from "./vertical-bar-model";

const PORTRAIT_BAR: WindowLayoutRect = { x: 396, y: 174, width: 44, height: 470 };
const LANDSCAPE_BAR: WindowLayoutRect = { x: 26, y: 82, width: 44, height: 350 };
const UNFOLDED_BAR: WindowLayoutRect = { x: 881, y: 124, width: 44, height: 511 };

const barUse = (
  verticalBarEdge: "none" | "leading" | "trailing",
  verticalBar: WindowLayoutRect | null,
  canDockSidebars: boolean,
  region: VerticalBarRegion,
) => resolveBarUse({ viewport: { verticalBarEdge, verticalBar }, canDockSidebars }, region);

const available = (rawKeyboardHeight: number, keyboardGap?: number) =>
  resolveAvailableBarHeight({
    verticalBar: PORTRAIT_BAR,
    windowHeight: 678,
    rawKeyboardHeight,
    keyboardGap,
  });

describe("resolveBarUse", () => {
  it("maps phone, wide, and barless poses across leading, center, and trailing regions", () => {
    expect(barUse("trailing", PORTRAIT_BAR, false, "center")).toBe("everything");
    expect(barUse("trailing", PORTRAIT_BAR, false, "leading")).toBe("everything");
    expect(barUse("leading", LANDSCAPE_BAR, false, "center")).toBe("everything");
    expect(barUse("leading", LANDSCAPE_BAR, false, "leading")).toBe("everything");
    expect(barUse("trailing", UNFOLDED_BAR, true, "center")).toBe("actions");
    expect(barUse("trailing", UNFOLDED_BAR, true, "leading")).toBe("nothing");
    expect(barUse("trailing", UNFOLDED_BAR, true, "trailing")).toBe("nothing");
    expect(barUse("none", null, true, "center")).toBe("nothing");
    expect(barUse("trailing", null, false, "center")).toBe("nothing");
  });
});

describe("resolveVerticalBarColumn and resolveAvailableBarHeight", () => {
  it("centers an unclipped >= 48pt column on leading, trailing, and wider guides", () => {
    expect(resolveVerticalBarColumn(PORTRAIT_BAR, 678)).toEqual({
      left: 394,
      top: 174,
      width: FLOATING_CONTROL_SIZE,
      height: 470,
      bottomClearance: 34,
    });
    expect(resolveVerticalBarColumn(LANDSCAPE_BAR, 466)).toEqual({
      left: 24,
      top: 82,
      width: FLOATING_CONTROL_SIZE,
      height: 350,
      bottomClearance: 34,
    });
    expect(resolveVerticalBarColumn(UNFOLDED_BAR, 669)).toEqual({
      left: 879,
      top: 124,
      width: FLOATING_CONTROL_SIZE,
      height: 511,
      bottomClearance: 34,
    });
    expect(resolveVerticalBarColumn({ x: 400, y: 100, width: 56, height: 400 }, 600).width).toBe(
      56,
    );
  });

  it("computes 199pt on folded portrait with a 305pt keyboard and clamps bounds", () => {
    expect(available(0)).toBe(470);
    expect(available(305)).toBe(199);
    expect(available(305, 12)).toBe(187);
    expect(available(20)).toBe(470);
    expect(available(600)).toBe(0);
  });
});

describe("fitVerticalBarGroups", () => {
  const workspaceGroups: readonly VerticalBarGroupSpec<string>[] = [
    {
      id: "workspace-actions",
      chrome: "capsule",
      triggers: [
        { id: "host-notice", node: "host-notice", overflow: "never" },
        { id: "tabs", node: "tabs", overflow: "allowed" },
        { id: "explorer", node: "explorer", overflow: "allowed" },
        { id: "more", node: "more", overflow: "never" },
      ],
    },
  ];

  it("measures capsule/standalone heights and overflows allowed triggers in order while pruning empty groups", () => {
    expect(measureVerticalBarGroupHeight(workspaceGroups[0])).toBe(168);
    expect(
      measureVerticalBarGroupHeight({
        id: "solo",
        chrome: "standalone",
        triggers: [
          { id: "a", node: "a" },
          { id: "b", node: "b" },
        ],
      }),
    ).toBe(108);
    expect(measureStackedBarHeight(true, workspaceGroups)).toBe(228);

    const fit199 = fitVerticalBarGroups(workspaceGroups, 199, true);
    expect(fit199.visibleGroups[0].triggers.map((t) => t.id)).toEqual([
      "host-notice",
      "tabs",
      "more",
    ]);
    expect(fit199.overflowedTriggers.map((t) => t.id)).toEqual(["explorer"]);
    expect(measureStackedBarHeight(true, fit199.visibleGroups)).toBe(188);

    const fit150 = fitVerticalBarGroups(workspaceGroups, 150, true);
    expect(fit150.visibleGroups[0].triggers.map((t) => t.id)).toEqual(["host-notice", "more"]);
    expect(fit150.overflowedTriggers.map((t) => t.id)).toEqual(["tabs", "explorer"]);

    const pruned = fitVerticalBarGroups(
      [
        {
          id: "upper",
          chrome: "capsule",
          triggers: [{ id: "display", node: "d", overflow: "allowed" }],
        },
        {
          id: "lower",
          chrome: "standalone",
          triggers: [{ id: "plus", node: "p", overflow: "never" }],
        },
      ],
      120,
      true,
    );
    expect(pruned.visibleGroups.map((g) => g.id)).toEqual(["lower"]);
    expect(pruned.overflowedTriggers.map((t) => t.id)).toEqual(["display"]);
  });
});
