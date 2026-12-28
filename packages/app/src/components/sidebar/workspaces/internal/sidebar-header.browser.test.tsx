import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { SidebarSurfaceProvider } from "@/components/sidebar-surface";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { toCssColor } from "@/test/highlight-dom";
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

const ALPHA_HOST = { serverId: "srv", projectId: "alpha", iconWorkingDir: "/repo/alpha" };

const CREATABLE_PROJECT_HEADER: Header = {
  ...MENU_PROJECT_HEADER,
  create: {
    kind: "inProject",
    fallbackHost: ALPHA_HOST,
    connectedHosts: [ALPHA_HOST],
    displayName: "Alpha",
    testID: "sidebar-project-new-worktree-alpha",
    ghostTestID: "sidebar-project-ghost-alpha",
  },
};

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

const queryClient = new QueryClient();

function HeaderProviders({ children }: PropsWithChildren) {
  return (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <ToastProvider>
            <PortalProvider>{children}</PortalProvider>
          </ToastProvider>
        </CoreRegistriesProvider>
      </QueryClientProvider>
    </I18nextProvider>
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

function createHeaderRoot() {
  const container = document.createElement("div");
  container.style.cssText = "position:relative;width:320px;height:120px";
  document.body.appendChild(container);
  const entry = { root: createRoot(container), container };
  mounted.push(entry);
  return entry;
}

function setTheme(name: "darkTeal" | "light" | "darkPureBlack") {
  act(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(name);
  });
}

describe.each(THEMES)("SidebarHeader surface precedence in $name", ({ name, theme }) => {
  it("keeps hovered and dragging fill and badge cutout on the same selected token", () => {
    setTheme(name);

    for (const withMenu of [false, true]) {
      const header = withMenu ? MENU_PROJECT_HEADER : PLAIN_PROJECT_HEADER;

      for (const surface of ["surface0", "surfaceSidebar"] as const) {
        const expectedHover = toCssColor(
          document.body,
          surface === "surface0" ? theme.colors.surfaceHover : theme.colors.surfaceSidebarHover,
        );
        const expectedSelected = toCssColor(
          document.body,
          surface === "surface0"
            ? theme.colors.surfaceSelected
            : theme.colors.surfaceSidebarSelected,
        );

        const { root, container } = createHeaderRoot();
        const renderHeader = (isDragging: boolean) => (
          <HeaderProviders>
            <HeaderSurfaceFixture surface={surface} header={header} isDragging={isDragging} />
          </HeaderProviders>
        );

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

describe("SidebarHeader new workspace button", () => {
  it("mounts once the pointer reaches the header", async () => {
    const { root, container } = createHeaderRoot();
    act(() => {
      root.render(
        <HeaderProviders>
          <HeaderSurfaceFixture
            surface="surfaceSidebar"
            header={CREATABLE_PROJECT_HEADER}
            isDragging={false}
          />
        </HeaderProviders>,
      );
    });
    const createButton = () =>
      container.querySelector('[aria-label="Create a new workspace for Alpha"]');
    expect(createButton()).toBeNull();

    await act(() =>
      userEvent.hover(container.querySelector('[data-testid="sidebar-header-alpha"]')!),
    );

    expect(createButton()).not.toBeNull();
  });
});
