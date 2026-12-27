import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { LucideProvider } from "lucide-react-native/context";
import { UnistylesRuntime, withUnistyles } from "react-native-unistyles";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mutedIconColorMapping,
  useIconButtonChromeGlyphSize,
} from "@/components/ui/icon-button-chrome";
import { ToolbarCapsule, ToolbarChrome } from "@/components/ui/toolbar-chrome";
import { i18n } from "@/i18n/i18next";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { MobileWorkspaceTabSwitcherTrigger } from "./tab-switcher";

void i18n;
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

// test-stubs/react-native-svg.ts drops Svg/Rect to null; render real SVG DOM elements so the
// browser test can inspect exact geometry attributes and measured bounding boxes.
vi.mock("react-native-svg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-native-svg")>()),
  default: ({
    children,
    width,
    height,
    viewBox,
    fill,
    stroke,
    strokeWidth,
    strokeLinecap,
    strokeLinejoin,
  }: Record<string, unknown>) =>
    React.createElement(
      "svg",
      {
        width,
        height,
        viewBox,
        fill,
        stroke,
        strokeWidth,
        strokeLinecap,
        strokeLinejoin,
      },
      children as React.ReactNode,
    ),
  Rect: ({
    x,
    y,
    width,
    height,
    rx,
    ry,
    fill,
    stroke,
    strokeWidth,
    strokeLinecap,
    strokeLinejoin,
  }: Record<string, unknown>) =>
    React.createElement("rect", {
      x,
      y,
      width,
      height,
      rx,
      ry,
      fill,
      stroke,
      strokeWidth,
      strokeLinecap,
      strokeLinejoin,
    }),
  Path: ({
    d,
    fill,
    stroke,
    strokeWidth,
    strokeLinecap,
    strokeLinejoin,
  }: Record<string, unknown>) =>
    React.createElement("path", {
      d,
      fill,
      stroke,
      strokeWidth,
      strokeLinecap,
      strokeLinejoin,
    }),
}));

// Reference PanelRight SVG matching lucide-react-native/icons/panel-right (24x24, rect 3,3 18x18 rx=2).
function PanelRightReference({
  size,
  color,
  strokeWidth = 1.75,
}: {
  size: number;
  color?: string;
  strokeWidth?: number;
}) {
  return React.createElement(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: color,
      strokeWidth,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "data-testid": "panel-right-reference",
    },
    React.createElement("rect", {
      x: 3,
      y: 3,
      width: 18,
      height: 18,
      rx: 2,
      fill: "none",
      stroke: color,
      strokeWidth,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
    React.createElement("path", { d: "M15 3v18" }),
  );
}

const ThemedPanelRightReference = withUnistyles(PanelRightReference);

function AdjacentPanelRightProbe({ strokeWidth }: { strokeWidth: number }) {
  const glyphSize = useIconButtonChromeGlyphSize("large");
  return (
    <ThemedPanelRightReference
      size={glyphSize}
      strokeWidth={strokeWidth}
      uniProps={mutedIconColorMapping}
    />
  );
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  await act(async () => root.render(null));
  UnistylesRuntime.setTheme("darkTeal");
});

const noop = () => {};

describe("MobileWorkspaceTabSwitcherTrigger SVG icon", () => {
  it.each([
    {
      label: "touch pill capsule",
      toolbarStyle: "pill" as const,
      bareChromeScope: "header-island" as const,
      strokeWidth: 1.75,
    },
    {
      label: "pointer narrow header island",
      toolbarStyle: "bare-icon" as const,
      bareChromeScope: "header-island" as const,
      strokeWidth: 1.75,
    },
  ])(
    "renders an SVG rect matching the adjacent PanelRight icon in $label",
    async ({ toolbarStyle, bareChromeScope, strokeWidth }) => {
      await act(async () => {
        root.render(
          <LucideProvider strokeWidth={strokeWidth}>
            <ToolbarChrome toolbarStyle={toolbarStyle} bareChromeScope={bareChromeScope}>
              <ToolbarCapsule floating={false}>
                <MobileWorkspaceTabSwitcherTrigger tabCount={1} onOpen={noop} />
                <AdjacentPanelRightProbe strokeWidth={strokeWidth} />
              </ToolbarCapsule>
            </ToolbarChrome>
          </LucideProvider>,
        );
      });

      const trigger = container.querySelector('[data-testid="workspace-tab-switcher-trigger"]');
      const switcherSvg = trigger?.querySelector("svg");
      const switcherRect = trigger?.querySelector("rect");
      const panelRightSvg = container.querySelector('[data-testid="panel-right-reference"]');
      const panelRightRect = panelRightSvg?.querySelector("rect");

      expect(switcherSvg).not.toBeNull();
      expect(switcherRect).not.toBeNull();
      expect(panelRightSvg).not.toBeNull();
      expect(panelRightRect).not.toBeNull();

      for (const attr of ["width", "height", "viewBox", "stroke", "stroke-width"]) {
        expect(switcherSvg!.getAttribute(attr)).toBe(panelRightSvg!.getAttribute(attr));
      }
      for (const attr of [
        "x",
        "y",
        "width",
        "height",
        "rx",
        "stroke",
        "stroke-width",
        "stroke-linecap",
        "stroke-linejoin",
        "fill",
      ]) {
        expect(switcherRect!.getAttribute(attr)).toBe(panelRightRect!.getAttribute(attr));
      }

      const switcherSvgBox = switcherSvg!.getBoundingClientRect();
      const panelRightSvgBox = panelRightSvg!.getBoundingClientRect();
      expect(Math.abs(switcherSvgBox.width - panelRightSvgBox.width)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(switcherSvgBox.height - panelRightSvgBox.height)).toBeLessThanOrEqual(0.5);

      const switcherRectBox = switcherRect!.getBoundingClientRect();
      const panelRightRectBox = panelRightRect!.getBoundingClientRect();
      expect(Math.abs(switcherRectBox.width - panelRightRectBox.width)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(switcherRectBox.height - panelRightRectBox.height)).toBeLessThanOrEqual(0.5);
    },
  );

  it("formats single-digit, double-digit, and overflow counts cleanly", async () => {
    for (const [count, expected] of [
      [1, "1"],
      [12, "12"],
      [99, "99"],
      [100, "99+"],
    ] as const) {
      await act(async () => {
        root.render(
          <LucideProvider strokeWidth={1.75}>
            <ToolbarChrome toolbarStyle="pill">
              <ToolbarCapsule floating={false}>
                <MobileWorkspaceTabSwitcherTrigger tabCount={count} onOpen={noop} />
              </ToolbarCapsule>
            </ToolbarChrome>
          </LucideProvider>,
        );
      });
      const trigger = container.querySelector('[data-testid="workspace-tab-switcher-trigger"]');
      expect(trigger?.textContent).toBe(expected);
    }
  });

  it("applies open/active chrome styling and aria-expanded when open", async () => {
    const renderWithOpen = async (open: boolean) => {
      await act(async () => {
        root.render(
          <LucideProvider strokeWidth={1.75}>
            <ToolbarChrome toolbarStyle="pill">
              <ToolbarCapsule floating={false}>
                <MobileWorkspaceTabSwitcherTrigger tabCount={3} open={open} onOpen={noop} />
              </ToolbarCapsule>
            </ToolbarChrome>
          </LucideProvider>,
        );
      });
    };

    await renderWithOpen(false);
    const trigger = container.querySelector(
      '[data-testid="workspace-tab-switcher-trigger"]',
    ) as HTMLElement;
    const closedBg = getComputedStyle(trigger).backgroundColor;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await renderWithOpen(true);
    const openBg = getComputedStyle(trigger).backgroundColor;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(openBg).not.toBe(closedBg);
    expect(openBg).not.toBe("rgba(0, 0, 0, 0)");
  });

  it("tracks theme foregroundMuted across Default Dark, Light, and Pure Black", async () => {
    const themes = [
      { name: "darkTeal", expected: darkTheme.colors.foregroundMuted },
      { name: "light", expected: lightTheme.colors.foregroundMuted },
      { name: "darkPureBlack", expected: darkPureBlackTheme.colors.foregroundMuted },
    ] as const;

    for (const { name, expected } of themes) {
      await act(async () => {
        UnistylesRuntime.setTheme(name);
        root.render(
          <LucideProvider strokeWidth={1.75}>
            <ToolbarChrome toolbarStyle="pill">
              <ToolbarCapsule floating={false}>
                <MobileWorkspaceTabSwitcherTrigger tabCount={1} onOpen={noop} />
              </ToolbarCapsule>
            </ToolbarChrome>
          </LucideProvider>,
        );
      });
      const rect = container.querySelector('[data-testid="workspace-tab-switcher-trigger"] rect');
      expect(rect?.getAttribute("stroke")).toBe(expected);
    }
  });
});
