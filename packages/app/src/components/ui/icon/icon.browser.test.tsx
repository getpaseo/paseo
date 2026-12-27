import React, { act, type ReactNode } from "react";
import Bell from "lucide-react-native/icons/bell";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolbarChrome, ToolbarPill } from "@/components/ui/toolbar-chrome";
import { FloatingCapsule } from "@/components/ui/floating-action-button";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { Icon, TabCountIcon } from ".";
import { ICONS } from "./internal/registry";
import { createSymbolGlyph, type SymbolViewAdapterProps } from "./internal/symbol-glyph";

const THEMES = [
  ["light", lightTheme],
  ["darkTeal", darkTheme],
  ["darkPureBlack", darkPureBlackTheme],
] as const;

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  UnistylesRuntime.setTheme("light");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  UnistylesRuntime.setTheme("light");
  vi.unstubAllGlobals();
});

const render = (node: ReactNode) => act(() => root.render(node));
const glyph = (name: string) => host.querySelector(`[data-icon="${name}"]`)!;
const ink = (name: string) => ({
  size: glyph(name).getAttribute("size"),
  color: glyph(name).getAttribute("color"),
});

/** Leaves another theme for `name`, so the mounted icons have to repaint to pass. */
function switchTheme(name: (typeof THEMES)[number][0]) {
  act(() => UnistylesRuntime.setTheme(name === "light" ? "darkTeal" : "light"));
  act(() => UnistylesRuntime.setTheme(name));
}

describe("Icon chrome inheritance", () => {
  it.each(THEMES)("takes the pill's size and foreground, then repaints on %s", (name, theme) => {
    render(
      <ToolbarChrome toolbarStyle="pill">
        <ToolbarPill>
          <Icon name="settings" />
          <Icon name="close" bareSize={18} bareTone="extraMuted" />
          <Icon source={Bell} />
          <Icon source="search" />
          <Icon name="plus" size={20} tone="accentForeground" />
        </ToolbarPill>
      </ToolbarChrome>,
    );
    switchTheme(name);
    const inherited = { size: "24", color: theme.colors.foreground };
    expect(ink("Settings")).toEqual(inherited);
    expect(ink("X")).toEqual(inherited);
    expect(ink("Bell")).toEqual(inherited);
    expect(ink("Search")).toEqual(inherited);
    expect(ink("Plus")).toEqual({ size: "20", color: theme.colors.accentForeground });
  });

  it.each(THEMES)("stays a muted 16 bare icon on pointer chrome in %s", (name, theme) => {
    render(
      <ToolbarChrome toolbarStyle="bare-icon" bareChromeScope="header-island">
        <ToolbarPill>
          <Icon name="settings" />
          <Icon name="close" bareSize={18} bareTone="extraMuted" />
        </ToolbarPill>
      </ToolbarChrome>,
    );
    switchTheme(name);
    expect(ink("Settings")).toEqual({ size: "16", color: theme.colors.foregroundMuted });
    expect(ink("X")).toEqual({ size: "18", color: theme.colors.foregroundExtraMuted });
  });

  it("inherits from a FloatingCapsule that no ToolbarChrome surrounds", () => {
    render(
      <FloatingCapsule>
        <Icon name="search" />
      </FloatingCapsule>,
    );
    expect(ink("Search")).toEqual({ size: "24", color: lightTheme.colors.foreground });
  });

  it("gives the tab count and its frame one tone and size", () => {
    render(
      <ToolbarChrome toolbarStyle="pill">
        <ToolbarPill>
          <TabCountIcon count={120} />
        </ToolbarPill>
      </ToolbarChrome>,
    );
    act(() => UnistylesRuntime.setTheme("darkTeal"));
    expect(ink("Square")).toEqual({ size: "24", color: darkTheme.colors.foreground });
    const label = glyph("Square").parentElement!.querySelector("[dir]") as HTMLElement;
    expect(label.textContent).toBe("99+");
    const swatch = document.createElement("span");
    swatch.style.color = darkTheme.colors.foreground;
    expect(getComputedStyle(label).color).toBe(swatch.style.color);
  });
});

const ABSOLUTE = { position: "absolute" } as const;
const PLUGIN_GLYPH = { lucide: Bell };

describe("iOS symbol glyph", () => {
  const seen: SymbolViewAdapterProps[] = [];
  const SymbolView = (props: SymbolViewAdapterProps) => {
    seen.push(props);
    return (
      <View testID="symbol" style={[{ width: props.size, height: props.size }, props.style]} />
    );
  };

  beforeEach(() => {
    seen.length = 0;
  });

  it("draws the SF Symbol aspect-fit, tinted, in a size-by-size layout box", () => {
    const Glyph = createSymbolGlyph({ SymbolView, iosVersion: "27.2" });
    render(
      <View testID="box" style={ABSOLUTE}>
        <Glyph spec={ICONS["sidebar-left"]} size={24} color="#123456" />
      </View>,
    );
    expect(seen[0]).toMatchObject({
      name: "sidebar.leading",
      resizeMode: "scaleAspectFit",
      tintColor: "#123456",
    });
    expect(host.querySelector("[data-icon]")).toBeNull();
    const box = host.querySelector('[data-testid="box"]')!.getBoundingClientRect();
    const symbol = host.querySelector('[data-testid="symbol"]')!.getBoundingClientRect();
    expect([box.width, box.height]).toEqual([24, 24]);
    expect(symbol.width).toBeGreaterThan(24);
    expect(symbol.left + symbol.width / 2).toBeCloseTo(box.left + 12, 1);
    expect(symbol.top + symbol.height / 2).toBeCloseTo(box.top + 12, 1);
  });

  it("renders Lucide without mounting SymbolView when no symbol is usable", () => {
    const Glyph = createSymbolGlyph({ SymbolView, iosVersion: "16.4" });
    render(
      <>
        <Glyph spec={ICONS.usage} size={24} color="#123456" />
        <Glyph spec={PLUGIN_GLYPH} size={24} color="#123456" />
      </>,
    );
    expect(seen).toEqual([]);
    expect(ink("CircleGauge")).toEqual({ size: "24", color: "#123456" });
    expect(ink("Bell")).toEqual({ size: "24", color: "#123456" });
  });
});
