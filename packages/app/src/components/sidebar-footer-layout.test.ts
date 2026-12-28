import { describe, expect, it } from "vitest";
import {
  resolveSidebarFooterLayout,
  resolveSidebarFooterMetrics,
  resolveSidebarFooterPadding,
  SIDEBAR_FOOTER_ACTIONS,
  sidebarFooterActions,
  WIDE_TOUCH_FOOTER_CLUSTER_OVERHEAD,
} from "@/components/sidebar-footer-layout";
import {
  iconSizeFor,
  TOOLBAR_CONTROL_SIZES,
  type ControlSizing,
} from "@/components/ui/control-geometry";
import {
  SIDEBAR_CONTENT_END_INSET,
  TRAILING_GLYPH_INSET,
} from "@/components/sidebar/sidebar-metrics";
import { DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store";
import { SPACING } from "@/styles/theme";

const TOUCH = TOOLBAR_CONTROL_SIZES.touch;
const POINTER = TOOLBAR_CONTROL_SIZES.pointer;
const LEADING_GLYPH_START = SPACING[4];
const TRAILING_GLYPH_CENTER_INSET = SPACING[2] + SIDEBAR_CONTENT_END_INSET + TRAILING_GLYPH_INSET;

function footerPadding(sizing: ControlSizing) {
  return resolveSidebarFooterPadding({
    leadingGlyphStart: LEADING_GLYPH_START,
    trailingGlyphCenterInset: TRAILING_GLYPH_CENTER_INSET,
    glyphSize: iconSizeFor("md")[sizing],
    buttonSize: TOOLBAR_CONTROL_SIZES[sizing],
  });
}

const TOUCH_PADDING = footerPadding("touch").rowPadding;
const POINTER_PADDING = footerPadding("pointer").rowPadding;
const ARBITRARY_PADDING = 8;

function layout(rowWidth: number, sizing: ControlSizing) {
  return resolveSidebarFooterLayout({
    rowWidth,
    controlSize: TOOLBAR_CONTROL_SIZES[sizing],
    rowPadding: sizing === "touch" ? TOUCH_PADDING : POINTER_PADDING,
    actions: SIDEBAR_FOOTER_ACTIONS,
  });
}

describe("sidebar footer layout", () => {
  it("keeps every action inline at the default width with pointer sizing, and moves Usage and Help on touch", () => {
    expect(layout(DEFAULT_SIDEBAR_WIDTH - 1, "pointer")).toEqual({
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
    expect(layout(DEFAULT_SIDEBAR_WIDTH - 1, "touch")).toEqual({
      inline: ["add-project", "hosts", "schedules", "archived", "plugins", "settings"],
      overflow: ["usage", "help"],
    });
    expect(
      resolveSidebarFooterLayout({
        rowWidth: DEFAULT_SIDEBAR_WIDTH - 1,
        controlSize: TOUCH,
        rowPadding: TOUCH_PADDING,
        actions: sidebarFooterActions({ usageItemShown: true }),
      }),
    ).toEqual({
      inline: ["add-project", "hosts", "schedules", "archived", "plugins", "help", "settings"],
      overflow: [],
    });
  });

  it("moves Usage, Plugins, and Help behind the caret at the minimum width with pointer sizing", () => {
    expect(layout(MIN_SIDEBAR_WIDTH - 1, "pointer")).toEqual({
      inline: ["add-project", "hosts", "schedules", "archived", "settings"],
      overflow: ["usage", "plugins", "help"],
    });
    expect(
      resolveSidebarFooterLayout({
        rowWidth: MIN_SIDEBAR_WIDTH - 1,
        controlSize: POINTER,
        rowPadding: POINTER_PADDING,
        actions: sidebarFooterActions({ usageItemShown: true }),
      }).overflow,
    ).toEqual(["plugins", "help"]);
  });

  it("keeps expected overflow splits across touch and pointer docked widths", () => {
    // 200pt min width (199pt inner) on touch keeps 3 core inline actions plus caret.
    expect(layout(MIN_SIDEBAR_WIDTH - 1, "touch")).toEqual({
      inline: ["add-project", "hosts", "settings"],
      overflow: ["usage", "schedules", "archived", "plugins", "help"],
    });
    // 268pt unfolded portrait (267pt inner) on touch keeps 4 core inline actions plus caret.
    expect(layout(267, "touch").inline).toEqual(["add-project", "hosts", "schedules", "settings"]);
    // 318.67pt unfolded landscape (317.67pt inner) on touch fits 6 core inline actions plus caret.
    expect(layout(317.67, "touch").inline).toEqual([
      "add-project",
      "hosts",
      "schedules",
      "archived",
      "plugins",
      "settings",
    ]);
    // 370pt (369pt inner) on touch fits all 8 actions inline without overflow.
    expect(layout(369, "touch").overflow).toEqual([]);
    // 248pt (247pt inner) on pointer (touchscreen laptop spec) fits all 8 actions inline.
    expect(layout(247, "pointer").overflow).toEqual([]);
  });

  it("keeps Settings and Add project inline longest", () => {
    // Three slots: two actions and the caret.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 3 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }),
    ).toEqual({
      inline: ["add-project", "settings"],
      overflow: ["usage", "hosts", "schedules", "archived", "plugins", "help"],
    });
    // Two slots: Settings and the caret.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 2 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }),
    ).toEqual({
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
        rowWidth: 8 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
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
        rowWidth: 9 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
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
        rowWidth: 4 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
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
    expect(
      resolveSidebarFooterLayout({
        rowWidth: TOUCH + 2 * ARBITRARY_PADDING - 10,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }),
    ).toEqual({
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
    const exact = 8 * TOUCH + 2 * ARBITRARY_PADDING;
    const atWidth = (rowWidth: number) =>
      resolveSidebarFooterLayout({
        rowWidth,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }).overflow;
    expect(atWidth(exact)).toEqual([]);
    // Browser layout rounds a little below the exact width.
    expect(atWidth(exact - 0.4)).toEqual([]);
    expect(atWidth(exact - 1)).toEqual(["usage", "help"]);
  });

  it("only places the actions it is given", () => {
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 3 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: ["add-project", "hosts", "settings"],
      }),
    ).toEqual({ inline: ["add-project", "hosts", "settings"], overflow: [] });
  });

  // Laying out against a guessed width would paint a clipped row for a frame on narrow sidebars.
  it("places nothing before the row has been measured", () => {
    for (const sizing of ["touch", "pointer"] as const) {
      expect(layout(0, sizing)).toEqual({ inline: [], overflow: [] });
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
  it.each([
    {
      sizing: "pointer" as const,
      expectedPadding: { left: 10, right: 8, rowPadding: 9 },
      expectedLeadingCenter: 24,
      expectedTrailingInset: 22,
    },
    {
      sizing: "touch" as const,
      expectedPadding: { left: 4, right: 0, rowPadding: 2 },
      expectedLeadingCenter: 26,
      expectedTrailingInset: 22,
    },
  ])(
    "places first and last glyphs on outer rails for $sizing sizing",
    ({ sizing, expectedPadding, expectedLeadingCenter, expectedTrailingInset }) => {
      const buttonSize = TOOLBAR_CONTROL_SIZES[sizing];
      const padding = footerPadding(sizing);

      expect(padding).toEqual(expectedPadding);
      expect(padding.left + buttonSize / 2).toBe(expectedLeadingCenter);
      expect(padding.right + buttonSize / 2).toBe(expectedTrailingInset);
    },
  );
});

describe("wide touch two-capsule sidebar footer layout", () => {
  const capsuleLayout = (rowWidth: number, pluginActions: readonly string[] = []) =>
    resolveSidebarFooterLayout({
      rowWidth,
      controlSize: 40,
      rowPadding: 16,
      clusterOverhead: WIDE_TOUCH_FOOTER_CLUSTER_OVERHEAD,
      actions: sidebarFooterActions({ usageItemShown: true }),
      pluginActions,
    });

  it("matches two 48pt capsule end allowances plus the 12pt minimum gap", () => {
    expect(WIDE_TOUCH_FOOTER_CLUSTER_OVERHEAD).toBe(28);
  });

  it("derives pitch, rail padding, and capsule overhead from the resolved toolbar style", () => {
    expect(
      resolveSidebarFooterMetrics({
        toolbarStyle: "pill",
        sizing: "touch",
        bareRowPadding: TOUCH_PADDING,
      }),
    ).toEqual({
      controlSize: 40,
      rowPadding: 16,
      clusterOverhead: WIDE_TOUCH_FOOTER_CLUSTER_OVERHEAD,
    });
    expect(
      resolveSidebarFooterMetrics({
        toolbarStyle: "bare-icon",
        sizing: "touch",
        bareRowPadding: TOUCH_PADDING,
      }),
    ).toEqual({
      controlSize: TOUCH,
      rowPadding: TOUCH_PADDING,
      clusterOverhead: 0,
    });
    expect(
      resolveSidebarFooterMetrics({
        toolbarStyle: "bare-icon",
        sizing: "pointer",
        bareRowPadding: POINTER_PADDING,
      }),
    ).toEqual({
      controlSize: POINTER,
      rowPadding: POINTER_PADDING,
      clusterOverhead: 0,
    });
  });

  it.each([
    [
      317.67,
      [],
      ["add-project", "hosts", "schedules", "archived", "settings"],
      ["plugins", "help"],
    ],
    [267, [], ["add-project", "hosts", "schedules", "settings"], ["archived", "plugins", "help"]],
    [199, [], ["add-project", "settings"], ["hosts", "schedules", "archived", "plugins", "help"]],
    [379, [], ["add-project", "hosts", "schedules", "archived", "plugins", "help", "settings"], []],
    [
      419,
      ["plugin:a:inbox", "plugin:b:env"],
      ["add-project", "hosts", "schedules", "archived", "plugins", "help", "settings"],
      ["plugin:a:inbox", "plugin:b:env"],
    ],
    [
      459,
      ["plugin:a:inbox", "plugin:b:env", "plugin:c:logs"],
      [
        "add-project",
        "hosts",
        "schedules",
        "archived",
        "plugins",
        "plugin:a:inbox",
        "help",
        "settings",
      ],
      ["plugin:b:env", "plugin:c:logs"],
    ],
  ])(
    "splits %dpt row across two 48pt capsules preserving KEEP_ORDER and plugin overflow",
    (rowWidth, plugins, inline, overflow) => {
      expect(capsuleLayout(rowWidth, plugins)).toEqual({ inline, overflow });
    },
  );
});
