import { buildDesktopFrameStyle } from "@/components/ui/combobox-frame-style";
import { describe, expect, it } from "vitest";
import { resolveWorkspaceTabChipBackdrop } from "@/screens/workspace/workspace-tab-chip-backdrop";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import {
  workspaceTabSwitcherPopoverLayout,
  selectWorkspaceChrome,
  computeWorkspaceTabLayout,
  shouldUseCompactWorkspaceHeader,
} from "@/screens/workspace/workspace-tab-layout";

const metrics = {
  rowHorizontalInset: 0,
  actionsReservedWidth: 120,
  rowPaddingHorizontal: 8,
  tabGap: 4,
  minTabWidth: 64,
  maxTabWidth: 160,
};

describe("computeWorkspaceTabLayout", () => {
  it.each([
    // Room for every tab at the maximum: 120 + 16 + 3*4 + 3*160 = 628.
    { case: "a roomy row", viewportWidth: 628, tabCount: 3, compact: false, expected: 160 },
    { case: "a tight row", viewportWidth: 500, tabCount: 4, compact: false, expected: 87 },
    { case: "a fractional share", viewportWidth: 502.5, tabCount: 4, compact: false, expected: 87 },
    { case: "the minimum boundary", viewportWidth: 408, tabCount: 4, compact: false, expected: 64 },
    { case: "a scrolling row", viewportWidth: 407, tabCount: 4, compact: false, expected: 160 },
    { case: "a compact row", viewportWidth: 500, tabCount: 4, compact: true, expected: 160 },
    { case: "an empty row", viewportWidth: 500, tabCount: 0, compact: false, expected: 160 },
  ])("caps each tab at $expected in $case", ({ viewportWidth, tabCount, compact, expected }) => {
    const result = computeWorkspaceTabLayout({ viewportWidth, tabCount, metrics, compact });

    expect(result.maxTabWidth).toBe(expected);
  });

  it("fits pointer tabs without horizontal scrolling when space is available", () => {
    const result = computeWorkspaceTabLayout({
      viewportWidth: 1200,
      tabCount: 3,
      metrics,
      compact: false,
    });

    expect(result.closeButtonPolicy).toBe("all");
    expect(result.requiresHorizontalScrollFallback).toBe(false);
  });

  it("fits tabs at the exact clickable minimum boundary", () => {
    // 120 (actions) + 16 (row padding) + 4*4 (tab gaps) + 4*64 (min widths) = 408
    const result = computeWorkspaceTabLayout({
      viewportWidth: 408,
      tabCount: 4,
      metrics,
      compact: false,
    });

    expect(result.closeButtonPolicy).toBe("all");
    expect(result.requiresHorizontalScrollFallback).toBe(false);
  });

  it("switches to horizontal scrolling once minimums no longer fit", () => {
    const result = computeWorkspaceTabLayout({
      viewportWidth: 407,
      tabCount: 4,
      metrics,
      compact: false,
    });

    expect(result.closeButtonPolicy).toBe("all");
    expect(result.requiresHorizontalScrollFallback).toBe(true);
  });

  it("uses horizontal scrolling and no inline close on compact layouts", () => {
    const result = computeWorkspaceTabLayout({
      viewportWidth: 600,
      tabCount: 3,
      metrics,
      compact: true,
    });

    expect(result.closeButtonPolicy).toBe("none");
    expect(result.requiresHorizontalScrollFallback).toBe(true);
  });

  it("does not scroll when there are no tabs", () => {
    const result = computeWorkspaceTabLayout({
      viewportWidth: 1200,
      tabCount: 0,
      metrics,
      compact: false,
    });

    expect(result.closeButtonPolicy).toBe("all");
    expect(result.requiresHorizontalScrollFallback).toBe(false);
  });

  it("switches to horizontal scrolling earlier when minTabWidth accounts for reserved close controls", () => {
    const touchCloseMetrics = {
      ...metrics,
      actionsReservedWidth: 40,
      rowPaddingHorizontal: 4,
      minTabWidth: 112,
    };

    const crowded = computeWorkspaceTabLayout({
      viewportWidth: 900,
      tabCount: 11,
      metrics: touchCloseMetrics,
      compact: false,
    });
    expect(crowded.requiresHorizontalScrollFallback).toBe(true);
    expect(crowded.maxTabWidth).toBe(160);

    const fitting = computeWorkspaceTabLayout({
      viewportWidth: 900,
      tabCount: 7,
      metrics: touchCloseMetrics,
      compact: false,
    });
    expect(fitting.requiresHorizontalScrollFallback).toBe(false);
    expect(fitting.maxTabWidth).toBe(117);
  });
});

describe("resolveWorkspaceTabChipBackdrop", () => {
  const themes = { light: lightTheme, dark: darkTheme, pureBlack: darkPureBlackTheme };
  const rails = {
    sidebar: "surfaceSidebar",
    surface: "surface0",
  } as const;

  it("paints the active chip in a colour the rail does not already use, in every theme", () => {
    for (const [, theme] of Object.entries(themes)) {
      for (const [rail, resting] of Object.entries(rails) as Array<
        [keyof typeof rails, (typeof rails)[keyof typeof rails]]
      >) {
        const active = resolveWorkspaceTabChipBackdrop({
          rail,
          isActiveFocused: true,
          isFilled: true,
        });
        const filled = resolveWorkspaceTabChipBackdrop({
          rail,
          isActiveFocused: false,
          isFilled: true,
        });
        expect(theme.colors[active]).not.toBe(theme.colors[resting]);
        expect(theme.colors[filled]).not.toBe(theme.colors[resting]);
        expect(theme.colors[active]).not.toBe(theme.colors[filled]);
      }
    }
  });

  it("rests on the rail surface when the chip is neither active nor hovered", () => {
    expect(
      resolveWorkspaceTabChipBackdrop({ rail: "sidebar", isActiveFocused: false, isFilled: false }),
    ).toBe("surfaceSidebar");
    expect(
      resolveWorkspaceTabChipBackdrop({ rail: "surface", isActiveFocused: false, isFilled: false }),
    ).toBe("surface0");
  });
});

it.each([
  [349, true],
  [499, true],
  [500, false],
  [800, false],
])("workspace width %s selects compact=%s", (width, compact) => {
  expect(shouldUseCompactWorkspaceHeader(width)).toBe(compact);
});

describe("desktop pane chrome", () => {
  it("replaces the pane header and rail together at the pane width boundary", () => {
    const full = ["workspace header", "pane tab rail"];
    expect(selectWorkspaceChrome({ width: 440, compact: "pane dropdown", full })).toBe(
      "pane dropdown",
    );
    expect(selectWorkspaceChrome({ width: 500, compact: "pane dropdown", full })).toBe(full);
    expect(selectWorkspaceChrome({ width: null, compact: "pane dropdown", full })).toBe(full);
  });
});

it("gives the tab switcher a readable popover width independent of its 16pt count badge", () => {
  const frame = buildDesktopFrameStyle({
    desktopMinWidth: workspaceTabSwitcherPopoverLayout.desktopMinWidth,
    desktopLockWidth: false,
    referenceWidth: 16,
    desktopFixedHeight: undefined,
    desktopPositionStyle: {},
    shouldHideDesktopContent: false,
    availableHeight: 600,
  }) as Array<{ minWidth?: number }>;
  expect(frame[0].minWidth).toBeGreaterThanOrEqual(320);
});

it("uses the whole fitting rail for a long label and reserves clickable neighbours", () => {
  const layout = (count: number, redistributeSpace: boolean) =>
    computeWorkspaceTabLayout({
      viewportWidth: 1000,
      tabCount: count,
      compact: false,
      metrics: { ...metrics, redistributeSpace },
    });
  expect(layout(1, true).maxTabWidth).toBe(860);
  expect(layout(3, true).maxTabWidth).toBe(724);
  expect(layout(3, false).maxTabWidth).toBe(284);
});
