import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarSurfaceProvider } from "@/components/sidebar-surface";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { SidebarModelProvider } from "./model-provider";
import { SidebarHeader } from "./sidebar-header";
import type { Header } from "./types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const THEMES = [
  { name: "darkTeal", theme: darkTheme },
  { name: "light", theme: lightTheme },
  { name: "darkPureBlack", theme: darkPureBlackTheme },
] as const;

const NOOP = () => {};

const PLAIN_PROJECT_HEADER: Header = {
  level: "group",
  title: "Alpha",
  label: "Alpha",
  mark: { kind: "icon", viewKey: "alpha", uri: null, status: "failed" },
  fold: { kind: "project", viewKey: "alpha" },
  collapsed: false,
  chevron: "trailing",
  displayMenu: false,
  create: null,
  menu: null,
  testID: "sidebar-header-alpha",
};

const MENU_PROJECT_HEADER: Header = {
  ...PLAIN_PROJECT_HEADER,
  menu: { viewKey: "alpha", hosts: [], projectName: "Alpha" },
};

function normalizeColor(value: string): string {
  const probe = document.createElement("div");
  probe.style.color = value;
  document.body.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return computed;
}

function HeaderSurfaceFixture({
  surface,
  header,
  isDragging,
}: {
  surface: "surface0" | "surfaceSidebar";
  header: Header;
  isDragging: boolean;
}) {
  return (
    <SidebarModelProvider active={false}>
      <SidebarSurfaceProvider surface={surface}>
        <SidebarHeader header={header} onToggleFold={NOOP} isDragging={isDragging} />
      </SidebarSurfaceProvider>
    </SidebarModelProvider>
  );
}

let mounted: { root: Root; container: HTMLDivElement }[] = [];
let initialThemeName: string | undefined;
let initialAdaptive = false;

beforeEach(() => {
  vi.stubGlobal("React", React);
  initialAdaptive = UnistylesRuntime.hasAdaptiveThemes;
  initialThemeName = UnistylesRuntime.themeName;
});

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  act(() => {
    if (initialAdaptive) {
      UnistylesRuntime.setAdaptiveThemes(true);
    } else if (initialThemeName) {
      UnistylesRuntime.setAdaptiveThemes(false);
      UnistylesRuntime.setTheme(initialThemeName as never);
    }
  });
});

function setTheme(name: "darkTeal" | "light" | "darkPureBlack") {
  act(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(name);
  });
}

describe.each(THEMES)("SidebarHeader surface precedence in $name", ({ name }) => {
  it("keeps hovered and dragging fill and badge cutout on the same selected token", () => {
    setTheme(name);
    const queryClient = new QueryClient();

    for (const withMenu of [false, true]) {
      const header = withMenu ? MENU_PROJECT_HEADER : PLAIN_PROJECT_HEADER;

      for (const surface of ["surface0", "surfaceSidebar"] as const) {
        // test-stubs/react-native-unistyles.ts evaluates StyleSheet.create once with lightTheme.
        const expectedHover = normalizeColor(
          surface === "surface0"
            ? lightTheme.colors.surfaceHover
            : lightTheme.colors.surfaceSidebarHover,
        );
        const expectedSelected = normalizeColor(
          surface === "surface0"
            ? lightTheme.colors.surfaceSelected
            : lightTheme.colors.surfaceSidebarSelected,
        );

        const renderHeader = (isDragging: boolean) => (
          <I18nextProvider i18n={i18n}>
            <QueryClientProvider client={queryClient}>
              <CoreRegistriesProvider>
                <ToastProvider>
                  <PortalProvider>
                    <HeaderSurfaceFixture
                      surface={surface}
                      header={header}
                      isDragging={isDragging}
                    />
                  </PortalProvider>
                </ToastProvider>
              </CoreRegistriesProvider>
            </QueryClientProvider>
          </I18nextProvider>
        );

        const container = document.createElement("div");
        container.style.cssText = "position:relative;width:320px;height:120px";
        document.body.appendChild(container);
        const root = createRoot(container);
        mounted.push({ root, container });

        act(() => {
          root.render(renderHeader(false));
        });

        const headerRow = container.querySelector(
          '[data-testid="sidebar-header-alpha"]',
        ) as HTMLElement;
        act(() => {
          headerRow.dispatchEvent(
            new PointerEvent("pointerover", {
              bubbles: true,
              pointerType: "mouse",
              isPrimary: true,
            }),
          );
        });

        const badgeWhileHovering = container.querySelector(
          '[data-testid="project-status-badge"]',
        ) as HTMLElement;
        const label = `withMenu=${withMenu} surface=${surface}`;
        expect(getComputedStyle(headerRow).backgroundColor, label).toBe(expectedHover);
        expect(getComputedStyle(badgeWhileHovering).backgroundColor, label).toBe(expectedHover);

        act(() => {
          root.render(renderHeader(true));
        });

        const headerWhileDragging = container.querySelector(
          '[data-testid="sidebar-header-alpha"]',
        ) as HTMLElement;
        const badgeWhileDragging = container.querySelector(
          '[data-testid="project-status-badge"]',
        ) as HTMLElement;
        expect(getComputedStyle(headerWhileDragging).backgroundColor, label).toBe(expectedSelected);
        expect(getComputedStyle(badgeWhileDragging).backgroundColor, label).toBe(expectedSelected);
      }
    }
  });
});
