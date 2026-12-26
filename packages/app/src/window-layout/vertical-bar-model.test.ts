import { describe, expect, it } from "vitest";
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

describe("vertical bar layout model", () => {
  it("resolves bar ownership across phone, wide, and barless poses", () => {
    expect([
      barUse("trailing", PORTRAIT_BAR, false, "center"),
      barUse("trailing", PORTRAIT_BAR, false, "leading"),
      barUse("leading", LANDSCAPE_BAR, false, "center"),
      barUse("leading", LANDSCAPE_BAR, false, "leading"),
      barUse("trailing", UNFOLDED_BAR, true, "center"),
      barUse("trailing", UNFOLDED_BAR, true, "leading"),
      barUse("trailing", UNFOLDED_BAR, true, "trailing"),
      barUse("none", null, true, "center"),
      barUse("trailing", null, false, "center"),
    ]).toEqual([
      "everything",
      "everything",
      "everything",
      "everything",
      "actions",
      "nothing",
      "nothing",
      "nothing",
      "nothing",
    ]);
  });

  it("centers >= 48pt columns on leading, trailing, and wider guides and computes available height", () => {
    expect(resolveVerticalBarColumn(PORTRAIT_BAR, 678)).toEqual({
      left: 394,
      top: 174,
      width: 48,
      height: 470,
      bottomClearance: 34,
    });
    expect(resolveVerticalBarColumn(LANDSCAPE_BAR, 466)).toEqual({
      left: 24,
      top: 82,
      width: 48,
      height: 350,
      bottomClearance: 34,
    });
    expect(resolveVerticalBarColumn(UNFOLDED_BAR, 669)).toEqual({
      left: 879,
      top: 124,
      width: 48,
      height: 511,
      bottomClearance: 34,
    });
    expect(resolveVerticalBarColumn({ x: 400, y: 100, width: 56, height: 400 }, 600).width).toBe(
      56,
    );
    expect([
      available(0),
      available(305),
      available(305, 12),
      available(20),
      available(600),
    ]).toEqual([470, 199, 187, 470, 0]);
  });

  it("measures capsule/standalone heights, overflows in original order, and prunes empty groups", () => {
    const workspaceGroups: readonly VerticalBarGroupSpec<string>[] = [
      {
        id: "workspace-actions",
        chrome: "capsule",
        triggers: [
          { id: "host-notice", node: "host-notice", overflow: "never" },
          { id: "tabs", node: "tabs", overflow: "allowed", overflowMenuItem: "tabs-menu" },
          {
            id: "explorer",
            node: "explorer",
            overflow: "allowed",
            overflowMenuItem: "explorer-menu",
          },
          { id: "more", node: "more", overflow: "never" },
        ],
      },
    ];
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
          triggers: [
            { id: "display", node: "d", overflow: "allowed", overflowMenuItem: "display-menu" },
          ],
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
