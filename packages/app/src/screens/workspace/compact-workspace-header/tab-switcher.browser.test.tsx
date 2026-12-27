import { PortalProvider } from "@gorhom/portal";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  iconButtonChromeGlyphSize,
  type IconButtonChromeSize,
} from "@/components/ui/icon-button-chrome";
import { ToolbarCapsule, ToolbarChrome } from "@/components/ui/toolbar-chrome";
import { i18n } from "@/i18n/i18next";
import { useWorkspaceExplorerControls } from "@/screens/workspace/explorer-sidebar/controls";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { MobileWorkspaceTabSwitcherTrigger } from "./tab-switcher";

void i18n;
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const WORKSPACE = workspaceRef("srv-tab-switcher", "ws-tab-switcher");
const MODEL = createTestWorkspaceScreenModel(WORKSPACE);
const noop = () => {};

function HeaderActionPair({ tabCount = 1, open = false }: { tabCount?: number; open?: boolean }) {
  const explorer = useWorkspaceExplorerControls();
  return (
    <ToolbarCapsule floating={false}>
      <MobileWorkspaceTabSwitcherTrigger tabCount={tabCount} open={open} onOpen={noop} />
      {explorer.compactAction?.trigger}
    </ToolbarCapsule>
  );
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  await act(async () => root.render(null));
  UnistylesRuntime.setTheme("darkTeal");
});

async function renderPair({
  toolbarStyle,
  bareChromeScope = "header-island",
  tabCount = 1,
  open = false,
}: {
  toolbarStyle: "pill" | "bare-icon";
  bareChromeScope?: "default" | "header-island";
  tabCount?: number;
  open?: boolean;
}) {
  await act(async () => {
    root.render(
      <PortalProvider>
        <WorkspaceProvider workspace={WORKSPACE}>
          <WorkspaceScreenModelProvider model={MODEL}>
            <ToolbarChrome toolbarStyle={toolbarStyle} bareChromeScope={bareChromeScope}>
              <HeaderActionPair tabCount={tabCount} open={open} />
            </ToolbarChrome>
          </WorkspaceScreenModelProvider>
        </WorkspaceProvider>
      </PortalProvider>,
    );
  });
}

describe("MobileWorkspaceTabSwitcherTrigger", () => {
  it.each([
    {
      label: "pill capsule",
      toolbarStyle: "pill" as const,
      expectedChromeSize: "floating" as IconButtonChromeSize,
    },
    {
      label: "pointer narrow header island",
      toolbarStyle: "bare-icon" as const,
      expectedChromeSize: "large" as IconButtonChromeSize,
    },
  ])(
    "matches the production Explorer sidebar-right glyph size, color, and rounded frame geometry in $label",
    async ({ toolbarStyle, expectedChromeSize }) => {
      const expectedSize = iconButtonChromeGlyphSize(
        expectedChromeSize,
        expectedChromeSize === "floating",
      );
      await renderPair({ toolbarStyle, tabCount: 1 });

      const switcherSvg = container.querySelector(
        '[data-testid="workspace-tab-switcher-trigger"] svg',
      );
      const explorerSvg = container.querySelector('[data-testid="workspace-explorer-toggle"] svg');
      expect(switcherSvg).not.toBeNull();
      expect(explorerSvg).not.toBeNull();

      expect(switcherSvg!.getAttribute("width")).toBe(String(expectedSize));
      expect(switcherSvg!.getAttribute("height")).toBe(String(expectedSize));
      expect(explorerSvg!.getAttribute("width")).toBe(String(expectedSize));
      expect(explorerSvg!.getAttribute("height")).toBe(String(expectedSize));
      expect(switcherSvg!.getAttribute("stroke")).toBe(explorerSvg!.getAttribute("stroke"));

      const switcherRect = switcherSvg!.querySelector("rect")!;
      const explorerRect = explorerSvg!.querySelector("rect")!;
      expect(Number(switcherRect.getAttribute("rx"))).toBeGreaterThanOrEqual(3);
      for (const attr of ["x", "y", "width", "height", "rx"]) {
        expect(switcherRect.getAttribute(attr)).toBe(explorerRect.getAttribute(attr));
      }

      const switcherRectBox = switcherRect.getBoundingClientRect();
      const explorerRectBox = explorerRect.getBoundingClientRect();
      expect(Math.abs(switcherRectBox.width - explorerRectBox.width)).toBeLessThan(0.01);
      expect(Math.abs(switcherRectBox.height - explorerRectBox.height)).toBeLessThan(0.01);
      expect(Math.abs(switcherRectBox.top - explorerRectBox.top)).toBeLessThan(0.01);

      const iconContainer = switcherSvg!.parentElement!.getBoundingClientRect();
      expect(Math.abs(iconContainer.width - expectedSize)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(iconContainer.height - expectedSize)).toBeLessThanOrEqual(0.5);
    },
  );

  it("formats single-digit, double-digit, and overflow counts cleanly", async () => {
    for (const [count, expected] of [
      [1, "1"],
      [12, "12"],
      [99, "99"],
      [100, "99+"],
    ] as const) {
      await renderPair({ toolbarStyle: "pill", tabCount: count });
      const trigger = container.querySelector('[data-testid="workspace-tab-switcher-trigger"]');
      expect(trigger?.textContent).toBe(expected);
    }
  });

  it("applies open/active chrome styling and aria-expanded when open", async () => {
    await renderPair({ toolbarStyle: "pill", tabCount: 3, open: false });
    const trigger = container.querySelector(
      '[data-testid="workspace-tab-switcher-trigger"]',
    ) as HTMLElement;
    const closedBg = getComputedStyle(trigger).backgroundColor;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await renderPair({ toolbarStyle: "pill", tabCount: 3, open: true });
    const openBg = getComputedStyle(trigger).backgroundColor;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(openBg).not.toBe(closedBg);
    expect(openBg).not.toBe("rgba(0, 0, 0, 0)");
  });

  it("matches Explorer sidebar-right color across Default Dark, Light, and Pure Black", async () => {
    const themes = [
      { name: "darkTeal", expected: darkTheme.colors.foreground },
      { name: "light", expected: lightTheme.colors.foreground },
      { name: "darkPureBlack", expected: darkPureBlackTheme.colors.foreground },
    ] as const;

    for (const { name, expected } of themes) {
      await act(async () => {
        UnistylesRuntime.setTheme(name);
      });
      await renderPair({ toolbarStyle: "pill", tabCount: 1 });
      const switcherSvg = container.querySelector(
        '[data-testid="workspace-tab-switcher-trigger"] svg',
      );
      const explorerSvg = container.querySelector('[data-testid="workspace-explorer-toggle"] svg');
      expect(switcherSvg?.getAttribute("stroke")).toBe(expected);
      expect(explorerSvg?.getAttribute("stroke")).toBe(expected);
    }
  });
});
