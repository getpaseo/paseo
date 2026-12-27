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

  it("gives the tab count and its rounded frame one tone and size", () => {
    render(
      <ToolbarChrome toolbarStyle="pill">
        <ToolbarPill>
          <TabCountIcon count={120} />
        </ToolbarPill>
      </ToolbarChrome>,
    );
    act(() => UnistylesRuntime.setTheme("darkTeal"));
    const svg = host.querySelector("svg") as SVGSVGElement;
    const rect = svg.querySelector("rect") as SVGRectElement;
    expect(svg.getAttribute("width")).toBe("24");
    expect(svg.getAttribute("height")).toBe("24");
    expect(svg.getAttribute("stroke")).toBe(darkTheme.colors.foreground);
    expect(Number(rect.getAttribute("rx"))).toBeGreaterThanOrEqual(3);
    const label = svg.parentElement!.querySelector("[dir]") as HTMLElement;
    expect(label.textContent).toBe("99+");
    const swatch = document.createElement("span");
    swatch.style.color = darkTheme.colors.foreground;
    expect(getComputedStyle(label).color).toBe(swatch.style.color);
  });

  it.each([
    { label: "touch pill", size: 24 },
    { label: "desktop pointer", size: 16 },
  ])(
    "aligns TabCountIcon, sidebar-left, and sidebar-right frames with 0.00px bbox delta and centered counts at $label ($size)",
    ({ size }) => {
      for (const count of [1, 12, 120]) {
        render(
          <View style={FRAME_ROW_STYLE}>
            <View testID="tab-frame">
              <TabCountIcon count={count} size={size} />
            </View>
            <View testID="sidebar-left-frame">
              <Icon name="sidebar-left" size={size} />
            </View>
            <View testID="sidebar-right-frame">
              <Icon name="sidebar-right" size={size} />
            </View>
          </View>,
        );

        const tabRect = host.querySelector('[data-testid="tab-frame"] rect')!;
        const leftRect = host.querySelector('[data-testid="sidebar-left-frame"] rect')!;
        const rightRect = host.querySelector('[data-testid="sidebar-right-frame"] rect')!;

        for (const attr of ["x", "y", "width", "height", "rx"]) {
          expect(tabRect.getAttribute(attr)).toBe(leftRect.getAttribute(attr));
          expect(tabRect.getAttribute(attr)).toBe(rightRect.getAttribute(attr));
        }
        expect(Number(tabRect.getAttribute("rx"))).toBeGreaterThanOrEqual(3);

        const tabBox = tabRect.getBoundingClientRect();
        const leftBox = leftRect.getBoundingClientRect();
        const rightBox = rightRect.getBoundingClientRect();
        expect(Math.abs(tabBox.width - leftBox.width)).toBeLessThan(0.01);
        expect(Math.abs(tabBox.height - leftBox.height)).toBeLessThan(0.01);
        expect(Math.abs(tabBox.top - leftBox.top)).toBeLessThan(0.01);
        expect(Math.abs(tabBox.width - rightBox.width)).toBeLessThan(0.01);
        expect(Math.abs(tabBox.height - rightBox.height)).toBeLessThan(0.01);
        expect(Math.abs(tabBox.top - rightBox.top)).toBeLessThan(0.01);

        const label = host.querySelector('[data-testid="tab-frame"] [dir]') as HTMLElement;
        const labelBox = label.getBoundingClientRect();
        const tabCenterX = tabBox.left + tabBox.width / 2;
        const tabCenterY = tabBox.top + tabBox.height / 2;
        const labelCenterX = labelBox.left + labelBox.width / 2;
        const labelCenterY = labelBox.top + labelBox.height / 2;
        expect(Math.abs(labelCenterX - tabCenterX)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(labelCenterY - tabCenterY)).toBeLessThanOrEqual(0.5);
      }
    },
  );
});

const FRAME_ROW_STYLE = { flexDirection: "row", alignItems: "center", gap: 8 } as const;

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
      <>
        <View testID="box" style={ABSOLUTE}>
          <Glyph spec={ICONS["sidebar-left"]} size={24} color="#123456" />
        </View>
        <Glyph spec={ICONS["sidebar-right"]} size={24} color="#123456" />
        <Glyph spec={ICONS.tabs} size={24} color="#123456" />
      </>,
    );
    expect(seen.map((props) => props.name)).toEqual([
      "sidebar.leading",
      "sidebar.trailing",
      "square",
    ]);
    expect(seen[0]).toMatchObject({
      name: "sidebar.leading",
      resizeMode: "scaleAspectFit",
      tintColor: "#123456",
    });
    expect(host.querySelector("[data-icon], svg")).toBeNull();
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
