import { describe, expect, it } from "vitest";
import Settings from "lucide-react-native/icons/settings";
import { iconInk } from "./internal/ink";
import { ICONS, nativeSymbol, type IconName, type IconSpec } from "./internal/registry";
import { APPLE_TOOLBAR_GLYPH_BOX, SYMBOL_EXTENTS, symbolFrame } from "./internal/symbol-optics";

const IOS_DEPLOYMENT_TARGET = 16.4;

describe("icon registry", () => {
  it("maps every chrome icon to its Lucide glyph and SF Symbol", () => {
    const symbols = Object.fromEntries(
      Object.keys(ICONS).map((name) => [name, nativeSymbol(ICONS[name as IconName], "27.2")]),
    );
    expect(symbols).toEqual({
      menu: "line.3.horizontal",
      "sidebar-left": "sidebar.leading",
      "sidebar-right": "sidebar.trailing",
      more: "ellipsis",
      back: "chevron.backward",
      close: "xmark",
      search: "magnifyingglass",
      settings: "gearshape",
      filter: "line.3.horizontal.decrease",
      hosts: "server.rack",
      plus: "plus",
      "add-project": "folder.badge.plus",
      schedules: "calendar.badge.clock",
      archive: "archivebox",
      plugins: "puzzlepiece.extension",
      help: "questionmark.circle",
      usage: "gauge.with.needle",
      "chevron-up": "chevron.up",
      desktopcomputer: "desktopcomputer",
      "chevron-right": "chevron.right",
      "add-shortcut": "plus.circle",
      "remove-shortcut": "minus.circle",
      browser: "safari",
      import: "square.and.arrow.down",
      terminal: "terminal",
      copy: "doc.on.doc",
      reopen: "arrow.uturn.backward",
      appearance: "circle.lefthalf.filled",
      chat: "bubble.left.and.bubble.right",
      keyboard: "keyboard",
      notifications: "bell",
      about: "info.circle",
      providers: "shippingbox",
      profiles: "person.crop.circle",
      tools: "wrench.and.screwdriver",
      projects: "folder",
      workspaces: "rectangle.stack",
      voice: "waveform",
      "usage-chart": "chart.bar",
      devices: "iphone",
      network: "network",
      tabs: "square",
    });
    for (const [name, spec] of Object.entries(ICONS)) {
      expect(spec.lucide, name).toBeTruthy();
    }
  });

  it("falls back to Lucide without a symbol or below its iOS version", () => {
    expect(nativeSymbol({ lucide: Settings }, "27.2")).toBeNull();
    const spec = { lucide: Settings, sfSymbol: "gearshape", minIosVersion: 17 } as const;
    expect(nativeSymbol(spec, "16.7.2")).toBeNull();
    expect(nativeSymbol(spec, "17.0")).toBe("gearshape");
    expect(nativeSymbol({ lucide: Settings, sfSymbol: "gearshape" }, "16.4")).toBe("gearshape");
    expect(nativeSymbol(ICONS.usage, String(IOS_DEPLOYMENT_TARGET))).toBeNull();
  });
});

describe("symbolFrame", () => {
  it("only admits symbols with a measured frame to the registry", () => {
    // @ts-expect-error -- `bolt` has no extent, so it would draw at no size.
    const unmeasured: IconSpec = { lucide: Settings, sfSymbol: "bolt" };
    expect(SYMBOL_EXTENTS).not.toHaveProperty(unmeasured.sfSymbol!);
    for (const { sfSymbol } of Object.values(ICONS)) {
      expect(SYMBOL_EXTENTS).toHaveProperty([sfSymbol]);
    }
  });

  it("draws every symbol at one point size, centred on its layout box", () => {
    for (const [symbol, extent] of Object.entries(SYMBOL_EXTENTS)) {
      const name = symbol as keyof typeof SYMBOL_EXTENTS;
      const full = symbolFrame(name, APPLE_TOOLBAR_GLYPH_BOX);
      expect(full.size).toBeCloseTo(extent);
      expect(full.size + full.margin * 2).toBeCloseTo(APPLE_TOOLBAR_GLYPH_BOX);
      const half = symbolFrame(name, APPLE_TOOLBAR_GLYPH_BOX / 2);
      expect(half.size).toBeCloseTo(extent / 2);
      expect(half.size + half.margin * 2).toBeCloseTo(APPLE_TOOLBAR_GLYPH_BOX / 2);
    }
  });
});

describe("iconInk", () => {
  it("draws foreground at 24 in a pill, whatever the glyph's bare size and tone", () => {
    expect(iconInk("pill", {})).toEqual({ size: 24, tone: "foreground" });
    expect(iconInk("pill", { bareSize: 18, bareTone: "extraMuted" })).toEqual({
      size: 24,
      tone: "foreground",
    });
  });

  it("draws muted at the header glyph size outside a pill", () => {
    for (const scope of ["default", "header-island"] as const) {
      expect(iconInk(scope, {})).toEqual({ size: 16, tone: "muted" });
      expect(iconInk(scope, { bareSize: 18, bareTone: "extraMuted" })).toEqual({
        size: 18,
        tone: "extraMuted",
      });
    }
  });

  it("lets an explicit size and tone win everywhere", () => {
    for (const scope of ["default", "header-island", "pill"] as const) {
      expect(iconInk(scope, { size: "sm", tone: "accentForeground", bareSize: 18 })).toEqual({
        size: "sm",
        tone: "accentForeground",
      });
    }
  });
});
