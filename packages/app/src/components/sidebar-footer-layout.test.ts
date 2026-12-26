import { describe, expect, it } from "vitest";
import {
  resolveSidebarFooterLayout,
  resolveSidebarFooterPadding,
  SIDEBAR_FOOTER_ACTIONS,
  sidebarFooterActions,
} from "@/components/sidebar-footer-layout";
import { iconSizeFor, TOOLBAR_CONTROL_SIZES } from "@/components/ui/control-geometry";
import {
  SIDEBAR_CONTENT_END_INSET,
  TRAILING_GLYPH_INSET,
} from "@/components/sidebar/sidebar-metrics";
import { DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store";
import { SPACING } from "@/styles/theme";

const TOUCH = 44;
const POINTER = 28;
const ROW_PADDING = 8;

function layout(rowWidth: number, controlSize: number) {
  return resolveSidebarFooterLayout({
    rowWidth,
    controlSize,
    rowPadding: ROW_PADDING,
    actions: SIDEBAR_FOOTER_ACTIONS,
  });
}

describe("sidebar footer layout", () => {
  it("keeps every action inline at the default width with pointer sizing, and moves Usage, Plugins, and Help on touch", () => {
    expect(layout(DEFAULT_SIDEBAR_WIDTH, POINTER)).toEqual({
      inline: [
        "add-project",
        "usage",
        "hosts",
        "schedules",
        "archived",
        "plugins",
        "help",
        "settings",
      ],
      overflow: [],
    });
    expect(layout(DEFAULT_SIDEBAR_WIDTH, TOUCH)).toEqual({
      inline: ["add-project", "hosts", "schedules", "archived", "settings"],
      overflow: ["usage", "plugins", "help"],
    });
    expect(
      resolveSidebarFooterLayout({
        rowWidth: DEFAULT_SIDEBAR_WIDTH,
        controlSize: TOUCH,
        rowPadding: ROW_PADDING,
        actions: sidebarFooterActions({ usageItemShown: true }),
      }),
    ).toEqual({
      inline: ["add-project", "hosts", "schedules", "archived", "settings"],
      overflow: ["plugins", "help"],
    });
  });

  it("moves Usage, Plugins, and Help behind the caret at the minimum width with pointer sizing", () => {
    expect(layout(MIN_SIDEBAR_WIDTH, POINTER)).toEqual({
      inline: ["add-project", "hosts", "schedules", "archived", "settings"],
      overflow: ["usage", "plugins", "help"],
    });
    expect(
      resolveSidebarFooterLayout({
        rowWidth: MIN_SIDEBAR_WIDTH,
        controlSize: POINTER,
        rowPadding: ROW_PADDING,
        actions: sidebarFooterActions({ usageItemShown: true }),
      }).overflow,
    ).toEqual(["plugins", "help"]);
  });

  // The iPhone Duo report: the folded sidebar column is about the minimum width, and touch
  // sizing makes eight 44pt buttons plus padding exceed 200pt (only 4 slots fit: 3 inline + caret).
  it("moves Schedules, Archived, Plugins, Usage, and Help behind the caret at the minimum width with touch sizing", () => {
    expect(layout(MIN_SIDEBAR_WIDTH, TOUCH)).toEqual({
      inline: ["add-project", "hosts", "settings"],
      overflow: ["usage", "schedules", "archived", "plugins", "help"],
    });
  });

  it("keeps Settings and Add project inline longest", () => {
    // Three slots: two actions and the caret.
    expect(layout(3 * TOUCH + 2 * ROW_PADDING, TOUCH)).toEqual({
      inline: ["add-project", "settings"],
      overflow: ["usage", "hosts", "schedules", "archived", "plugins", "help"],
    });
    // Two slots: Settings and the caret.
    expect(layout(2 * TOUCH + 2 * ROW_PADDING, TOUCH)).toEqual({
      inline: ["settings"],
      overflow: ["add-project", "usage", "hosts", "schedules", "archived", "plugins", "help"],
    });
  });

  it("keeps core chrome inline before plugin actions and overflows plugin actions right-to-left", () => {
    const actions = sidebarFooterActions({ usageItemShown: true });
    const plugins = ["plugin:sample:inbox", "plugin:sample:environment"] as const;

    // 8 slots = 7 inline + caret: all 7 core icons stay inline while both plugin actions overflow.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 8 * TOUCH + 2 * ROW_PADDING,
        controlSize: TOUCH,
        rowPadding: ROW_PADDING,
        actions,
        pluginActions: plugins,
      }),
    ).toEqual({
      inline: ["add-project", "hosts", "schedules", "archived", "plugins", "help", "settings"],
      overflow: ["plugin:sample:inbox", "plugin:sample:environment"],
    });

    // 9 slots with 3 plugins (10 total = 8 inline + caret): all 7 core icons + first plugin stay
    // inline before Help/Settings while the remaining plugin icons overflow right-to-left.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 9 * TOUCH + 2 * ROW_PADDING,
        controlSize: TOUCH,
        rowPadding: ROW_PADDING,
        actions,
        pluginActions: [...plugins, "plugin:sample:logs"],
      }),
    ).toEqual({
      inline: [
        "add-project",
        "hosts",
        "schedules",
        "archived",
        "plugins",
        "plugin:sample:inbox",
        "help",
        "settings",
      ],
      overflow: ["plugin:sample:environment", "plugin:sample:logs"],
    });

    // 4 slots = 3 inline + caret: Settings, Add project, Hosts survive; Schedules, Archived, Plugins, Help, and plugin icons overflow.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 4 * TOUCH + 2 * ROW_PADDING,
        controlSize: TOUCH,
        rowPadding: ROW_PADDING,
        actions,
        pluginActions: plugins,
      }),
    ).toEqual({
      inline: ["add-project", "hosts", "settings"],
      overflow: [
        "schedules",
        "archived",
        "plugins",
        "plugin:sample:inbox",
        "plugin:sample:environment",
        "help",
      ],
    });
  });

  it("puts everything behind the caret when only the caret fits", () => {
    expect(layout(TOUCH + 2 * ROW_PADDING - 10, TOUCH)).toEqual({
      inline: [],
      overflow: [
        "add-project",
        "usage",
        "hosts",
        "schedules",
        "archived",
        "plugins",
        "help",
        "settings",
      ],
    });
  });

  it("fits all eight actions exactly at their combined width", () => {
    const exact = 8 * TOUCH + 2 * ROW_PADDING;
    expect(layout(exact, TOUCH).overflow).toEqual([]);
    // Browser layout rounds a little below the exact width.
    expect(layout(exact - 0.4, TOUCH).overflow).toEqual([]);
    expect(layout(exact - 1, TOUCH).overflow).toEqual(["usage", "help"]);
  });

  it("only places the actions it is given", () => {
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 3 * TOUCH + 2 * ROW_PADDING,
        controlSize: TOUCH,
        rowPadding: ROW_PADDING,
        actions: ["add-project", "hosts", "settings"],
      }),
    ).toEqual({ inline: ["add-project", "hosts", "settings"], overflow: [] });
  });

  // Laying out against a guessed width would paint a clipped row for a frame on narrow sidebars.
  it("places nothing before the row has been measured", () => {
    for (const controlSize of [TOUCH, POINTER]) {
      expect(layout(0, controlSize)).toEqual({ inline: [], overflow: [] });
    }
  });
});

describe("sidebar footer actions", () => {
  it("leaves Usage off the icon line while the sidebar Usage item opens it", () => {
    expect(sidebarFooterActions({ usageItemShown: true })).toEqual([
      "add-project",
      "hosts",
      "schedules",
      "archived",
      "plugins",
      "help",
      "settings",
    ]);
  });

  it("keeps the Usage icon when the sidebar Usage item is off", () => {
    expect(sidebarFooterActions({ usageItemShown: false })).toEqual(SIDEBAR_FOOTER_ACTIONS);
  });
});

describe("sidebar footer rail padding", () => {
  const leadingGlyphStart = SPACING[4];
  const trailingGlyphCenterInset = SPACING[2] + SIDEBAR_CONTENT_END_INSET + TRAILING_GLYPH_INSET;

  it.each([
    {
      sizing: "pointer" as const,
      expectedPadding: { left: 10, right: 8 },
      expectedLeadingCenter: 24,
      expectedTrailingInset: 22,
    },
    {
      sizing: "touch" as const,
      expectedPadding: { left: 4, right: 0 },
      expectedLeadingCenter: 26,
      expectedTrailingInset: 22,
    },
  ])(
    "places first and last glyphs on outer rails for $sizing sizing",
    ({ sizing, expectedPadding, expectedLeadingCenter, expectedTrailingInset }) => {
      const buttonSize = TOOLBAR_CONTROL_SIZES[sizing];
      const padding = resolveSidebarFooterPadding({
        leadingGlyphStart,
        trailingGlyphCenterInset,
        glyphSize: iconSizeFor("md")[sizing],
        buttonSize,
      });

      expect(padding).toEqual(expectedPadding);
      expect(padding.left + buttonSize / 2).toBe(expectedLeadingCenter);
      expect(padding.right + buttonSize / 2).toBe(expectedTrailingInset);
    },
  );

  it("keeps expected overflow splits with rail-aligned padding across docked widths", () => {
    const pointerPad = resolveSidebarFooterPadding({
      leadingGlyphStart,
      trailingGlyphCenterInset,
      glyphSize: iconSizeFor("md").pointer,
      buttonSize: TOOLBAR_CONTROL_SIZES.pointer,
    });
    const touchPad = resolveSidebarFooterPadding({
      leadingGlyphStart,
      trailingGlyphCenterInset,
      glyphSize: iconSizeFor("md").touch,
      buttonSize: TOOLBAR_CONTROL_SIZES.touch,
    });
    const pointerRowPadding = (pointerPad.left + pointerPad.right) / 2;
    const touchRowPadding = (touchPad.left + touchPad.right) / 2;

    // 200pt docked sidebar minus 1pt divider -> 199pt inner width.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: MIN_SIDEBAR_WIDTH - 1,
        controlSize: TOOLBAR_CONTROL_SIZES.pointer,
        rowPadding: pointerRowPadding,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }).inline,
    ).toEqual(["add-project", "hosts", "schedules", "archived", "settings"]);

    // Touch 200pt min width keeps the same 3 core inline actions plus caret.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: MIN_SIDEBAR_WIDTH - 1,
        controlSize: TOOLBAR_CONTROL_SIZES.touch,
        rowPadding: touchRowPadding,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }).inline,
    ).toEqual(["add-project", "hosts", "settings"]);

    // Touch 268pt unfolded portrait keeps 4 core inline actions plus caret.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 267,
        controlSize: TOOLBAR_CONTROL_SIZES.touch,
        rowPadding: touchRowPadding,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }).inline,
    ).toEqual(["add-project", "hosts", "schedules", "settings"]);

    // Touch 318.67pt unfolded landscape fits 6 core inline actions plus caret.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 317.67,
        controlSize: TOOLBAR_CONTROL_SIZES.touch,
        rowPadding: touchRowPadding,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }).inline,
    ).toEqual(["add-project", "hosts", "schedules", "archived", "plugins", "settings"]);

    // Touch 370pt fits all 8 actions inline without overflow.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 369,
        controlSize: TOOLBAR_CONTROL_SIZES.touch,
        rowPadding: touchRowPadding,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }).overflow,
    ).toEqual([]);

    // Pointer 248pt (touchscreen laptop spec) fits all 8 actions inline without overflow.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 247,
        controlSize: TOOLBAR_CONTROL_SIZES.pointer,
        rowPadding: pointerRowPadding,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }).overflow,
    ).toEqual([]);
  });
});
