import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ExplorerFrame } from "@/screens/workspace/explorer-sidebar/frame";
import { makeShellIntent } from "@/screens/workspace/explorer-sidebar/testing";
import { ShellLayoutProvider, ViewportContext, type ViewportSnapshot } from "@/shell-layout";
import type { PluginSidebarNavItem, SidebarPlace } from "@/sidebar-nav";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { darkPureBlackTheme, darkTheme, lightTheme, type Theme } from "@/styles/theme";
import { UsageSidebarRoot } from "@/usage";
import { SidebarSurfaceProvider, useSidebarSurface } from "./sidebar-surface";
import { PhoneFloatingControls } from "./sidebar/phone/internal/floating-controls";
import { ProjectStatusIndicator } from "./sidebar/project-leading-visual";
import { SidebarListScroll, SidebarListTopScrimProvider } from "./sidebar/sidebar-list-scroll";
import { SidebarModelProvider } from "./sidebar/workspaces";
import { SidebarHeader } from "./sidebar/workspaces/internal/sidebar-header";
import type { Header } from "./sidebar/workspaces/internal/types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// test-stubs/react-native-svg.ts drops SVG children to null; render the real gradient tags so
// EdgeFade's withUnistyles-resolved stopColor is observable in the DOM without mocking EdgeFade.
vi.mock("react-native-svg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-native-svg")>()),
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("svg", null, children),
  Defs: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("defs", null, children),
  LinearGradient: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("linearGradient", null, children),
  Rect: () => React.createElement("rect"),
  Stop: ({ stopColor, stopOpacity }: { stopColor?: string; stopOpacity?: number }) =>
    React.createElement("stop", { stopColor, stopOpacity }),
}));

const THEMES = [
  { name: "darkTeal", theme: darkTheme },
  { name: "light", theme: lightTheme },
  { name: "darkPureBlack", theme: darkPureBlackTheme },
] as const;

const NOOP = () => {};
const NOOP_ACTIONS = {
  closeSidebar: NOOP,
  onAddProject: NOOP,
  onSettings: NOOP,
  onAddHost: NOOP,
  onManageHosts: NOOP,
  onOpenHostSettings: NOOP,
};
const EMPTY_MORE_PLACE: SidebarPlace<PluginSidebarNavItem<"footer">> = {
  id: "more",
  title: "More",
  info: undefined,
  entries: [],
};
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

function normalizeColor(value: string): string {
  const probe = document.createElement("div");
  probe.style.color = value;
  document.body.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return computed;
}

function makeViewport(input: {
  width: number;
  height: number;
  verticalBarEdge: "none" | "leading" | "trailing";
  rightInset?: number;
  leftInset?: number;
}): ViewportSnapshot {
  const left = input.leftInset ?? 0;
  const right = input.rightInset ?? 0;
  return {
    width: input.width,
    height: input.height,
    safeArea: { top: 26, right, bottom: 26, left },
    topBand: null,
    divisions: [],
    verticalBarEdge: input.verticalBarEdge,
    verticalBar:
      input.verticalBarEdge === "none"
        ? null
        : { x: input.width - 70, y: 124, width: 44, height: 470 },
    occlusions: [],
    fontScale: 1,
    windowLayout: null,
  };
}

function SurfaceProbe() {
  const surface = useSidebarSurface();
  return <View testID="sidebar-surface-probe" accessibilityLabel={surface} />;
}

function findPanelBackground(el: Element): string {
  let current: Element | null = el;
  while (current) {
    if (current instanceof HTMLElement) {
      const bg = getComputedStyle(current).backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
        return bg;
      }
    }
    current = current.parentElement;
  }
  return "";
}

function readGradientStopColor(container: Element, testID: string): string {
  const host = container.querySelector(`[data-testid="${testID}"]`);
  const stop = host?.querySelector("stop");
  const color = stop?.getAttribute("stop-color") ?? "";
  return color ? normalizeColor(color) : "";
}

let mounted: { root: Root; container: HTMLDivElement }[] = [];
let initialThemeName: string | undefined;
let initialAdaptive = false;

beforeEach(() => {
  vi.stubGlobal("React", React);
  initialAdaptive = UnistylesRuntime.hasAdaptiveThemes;
  initialThemeName = UnistylesRuntime.themeName;
  useWorkspaceLayoutStore.setState({ explorerSidebarWidthByWorkspace: {} });
  useWorkspaceLayoutStore.getState().showExplorerSidebar("ws-surface");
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

function mount(node: React.ReactElement) {
  const container = document.createElement("div");
  container.style.cssText = "position:relative;width:951px;height:669px";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted.push({ root, container });
  return container;
}

function SidebarSurfaceFixture({ surface }: { surface: "surface0" | "surfaceSidebar" }) {
  const hoverBackdrop = surface === "surface0" ? "surfaceHover" : "surfaceSidebarHover";
  const selectedBackdrop = surface === "surface0" ? "surfaceSelected" : "surfaceSidebarSelected";
  return (
    <SidebarSurfaceProvider surface={surface}>
      <View testID="badge-base">
        <ProjectStatusIndicator
          iconDataUri={null}
          displayName="Alpha"
          projectViewKey="alpha"
          statusBucket="failed"
          backdrop={surface}
        />
      </View>
      <View testID="badge-hover">
        <ProjectStatusIndicator
          iconDataUri={null}
          displayName="Beta"
          projectViewKey="beta"
          statusBucket="failed"
          backdrop={hoverBackdrop}
        />
      </View>
      <View testID="badge-selected">
        <ProjectStatusIndicator
          iconDataUri={null}
          displayName="Gamma"
          projectViewKey="gamma"
          statusBucket="failed"
          backdrop={selectedBackdrop}
        />
      </View>
      <SidebarListTopScrimProvider height={16}>
        <SidebarListScroll testID="list">
          <View />
        </SidebarListScroll>
      </SidebarListTopScrimProvider>
      <PhoneFloatingControls more={EMPTY_MORE_PLACE} actions={NOOP_ACTIONS} bottomSafeArea={0} />
    </SidebarSurfaceProvider>
  );
}

describe.each(THEMES)(
  "sidebar surface in $name",
  ({ name, theme }: { name: "darkTeal" | "light" | "darkPureBlack"; theme: Theme }) => {
    it("paints ExplorerFrame surface0 when overlay or touching a trailing vertical bar, and surfaceSidebar when docked without a trailing bar", () => {
      setTheme(name);

      const cases = [
        {
          label: "folded portrait overlay",
          viewport: makeViewport({
            width: 466,
            height: 678,
            verticalBarEdge: "trailing",
            rightInset: 84,
          }),
          expectedSurface: "surface0",
          expectedColor: normalizeColor(theme.colors.surface0),
        },
        {
          label: "unfolded landscape docked touching trailing bar",
          viewport: makeViewport({
            width: 951,
            height: 669,
            verticalBarEdge: "trailing",
            rightInset: 84,
          }),
          expectedSurface: "surface0",
          expectedColor: normalizeColor(theme.colors.surface0),
        },
        {
          label: "desktop docked without vertical bar",
          viewport: makeViewport({ width: 1280, height: 800, verticalBarEdge: "none" }),
          expectedSurface: "surfaceSidebar",
          expectedColor: normalizeColor(theme.colors.surfaceSidebar),
        },
      ];

      for (const testCase of cases) {
        const container = mount(
          <ViewportContext.Provider value={testCase.viewport}>
            <ShellLayoutProvider
              intent={makeShellIntent({ leadingWantedDocked: true, trailingWantedOpen: true })}
              reconcileOverlayStore={false}
            >
              <MobilePanelsProvider>
                <ExplorerFrame isWorkspaceActive persistenceKey="ws-surface">
                  <SurfaceProbe />
                </ExplorerFrame>
              </MobilePanelsProvider>
            </ShellLayoutProvider>
          </ViewportContext.Provider>,
        );
        const probe = container.querySelector('[data-testid="sidebar-surface-probe"]');
        expect(probe?.getAttribute("aria-label"), testCase.label).toBe(testCase.expectedSurface);
        expect(findPanelBackground(probe!), testCase.label).toBe(testCase.expectedColor);
      }
    });

    it("matches knockout badge and EdgeFade scrims to the active sidebar surface role", () => {
      setTheme(name);
      const queryClient = new QueryClient();

      for (const surface of ["surface0", "surfaceSidebar"] as const) {
        const expectedBase = normalizeColor(
          surface === "surface0" ? theme.colors.surface0 : theme.colors.surfaceSidebar,
        );
        // test-stubs/react-native-unistyles.ts evaluates StyleSheet.create once with lightTheme,
        // while withUnistyles (ExplorerFrame, EdgeFade) tracks UnistylesRuntime.setTheme live.
        const expectedBadgeBase = normalizeColor(
          surface === "surface0" ? lightTheme.colors.surface0 : lightTheme.colors.surfaceSidebar,
        );
        const expectedBadgeHover = normalizeColor(
          surface === "surface0"
            ? lightTheme.colors.surfaceHover
            : lightTheme.colors.surfaceSidebarHover,
        );
        const expectedBadgeSelected = normalizeColor(
          surface === "surface0"
            ? lightTheme.colors.surfaceSelected
            : lightTheme.colors.surfaceSidebarSelected,
        );

        const container = mount(
          <I18nextProvider i18n={i18n}>
            <QueryClientProvider client={queryClient}>
              <CoreRegistriesProvider>
                <PortalProvider>
                  <UsageSidebarRoot>
                    <SidebarSurfaceFixture surface={surface} />
                  </UsageSidebarRoot>
                </PortalProvider>
              </CoreRegistriesProvider>
            </QueryClientProvider>
          </I18nextProvider>,
        );

        const baseBadge = container.querySelector(
          '[data-testid="badge-base"] [data-testid="project-status-badge"]',
        ) as HTMLElement;
        const hoverBadge = container.querySelector(
          '[data-testid="badge-hover"] [data-testid="project-status-badge"]',
        ) as HTMLElement;
        const selectedBadge = container.querySelector(
          '[data-testid="badge-selected"] [data-testid="project-status-badge"]',
        ) as HTMLElement;

        expect(getComputedStyle(baseBadge).backgroundColor).toBe(expectedBadgeBase);
        expect(getComputedStyle(hoverBadge).backgroundColor).toBe(expectedBadgeHover);
        expect(getComputedStyle(selectedBadge).backgroundColor).toBe(expectedBadgeSelected);
        expect(readGradientStopColor(container, "sidebar-top-scrim")).toBe(expectedBase);
        expect(readGradientStopColor(container, "sidebar-floating-bar-scrim")).toBe(expectedBase);
      }
    });

    it("keeps hovered and dragging SidebarHeader fill and badge cutout on the same selected token", () => {
      setTheme(name);
      const queryClient = new QueryClient();

      for (const withMenu of [false, true]) {
        const header = withMenu ? MENU_PROJECT_HEADER : PLAIN_PROJECT_HEADER;

        for (const surface of ["surface0", "surfaceSidebar"] as const) {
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
          expect(getComputedStyle(headerWhileDragging).backgroundColor, label).toBe(
            expectedSelected,
          );
          expect(getComputedStyle(badgeWhileDragging).backgroundColor, label).toBe(
            expectedSelected,
          );
        }
      }
    });
  },
);
