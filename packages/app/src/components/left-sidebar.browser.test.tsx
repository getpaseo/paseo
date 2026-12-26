import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { LeftSidebar } from "@/components/left-sidebar";
import { SidebarModelProvider } from "@/components/sidebar/workspaces";
import { SidebarCalloutProvider } from "@/contexts/sidebar-callout-context";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { AddHostProvider } from "@/hosts/add-host";
import { i18n } from "@/i18n/i18next";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { TestNavigationRouter } from "@/navigation/route-location/testing";
import { defaultHostAppearance } from "@/hosts/appearance";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { ShellLayoutProvider, useShellLayout } from "@/shell-layout/provider";
import { RegionSlot } from "@/shell-layout/region-slot";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { WindowChromeProvider } from "@/utils/desktop-window";

// App sources compile against the classic JSX runtime, which expects React on the global.
vi.stubGlobal("React", React);

const SERVER_ID = "row-inset-host";
const WORKSPACE_ID = "ws-selected";
const ROW = `[data-testid="sidebar-workspace-row-${SERVER_ID}:${WORKSPACE_ID}"]`;
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const ROW_FILL = { flex: 1, flexDirection: "row" } as const;

const WORKSPACE: WorkspaceDescriptor = {
  id: WORKSPACE_ID,
  projectId: "row-inset-project",
  projectDisplayName: "Paseo",
  projectRootPath: "/repo/paseo",
  workspaceDirectory: "/repo/paseo",
  projectKind: "git",
  workspaceKind: "local_checkout",
  name: "Selected workspace",
  status: "done",
  statusEnteredAt: null,
  createdAt: null,
  lastUserMessageAt: null,
  archivingAt: null,
  diffStat: null,
  scripts: [],
  heartbeatCount: 0,
};

const HOST: HostProfile = {
  serverId: SERVER_ID,
  label: SERVER_ID,
  appearance: defaultHostAppearance(),
  lifecycle: {},
  connections: [],
  preferredConnectionId: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
};

const INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  leadingPreferredWidth: 320,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
};

function SidebarRegion() {
  const layout = useShellLayout();
  return (
    <View style={ROW_FILL}>
      <RegionSlot geometry={layout.leading} testID="leading-region-slot">
        <SidebarModelProvider active keyboardNavigationActive={false}>
          <LeftSidebar active />
        </SidebarModelProvider>
      </RegionSlot>
    </View>
  );
}

function AppProviders({
  queryClient,
  style,
  children,
}: {
  queryClient: QueryClient;
  style: { width: number; height: number };
  children: ReactNode;
}) {
  return (
    <GestureHandlerRootView style={style}>
      <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <SidebarProviders>{children}</SidebarProviders>
          </I18nextProvider>
        </QueryClientProvider>
      </SafeAreaInsetsContext.Provider>
    </GestureHandlerRootView>
  );
}

function SidebarProviders({ children }: { children: ReactNode }) {
  return (
    <CoreActionsProvider>
      <ToastProvider>
        <AddHostProvider>
          <SidebarCalloutProvider>
            <PortalProvider>{children}</PortalProvider>
          </SidebarCalloutProvider>
        </AddHostProvider>
      </ToastProvider>
    </CoreActionsProvider>
  );
}

/** A real shell over a real router that is on the selected workspace's route. */
function ShellProviders({ intent, children }: { intent: ShellIntent; children: ReactNode }) {
  return (
    <ViewportProvider>
      <WindowChromeProvider>
        <ShellLayoutProvider intent={intent}>
          <MobilePanelsProvider>
            <TestNavigationRouter initialPathname={`/h/${SERVER_ID}/workspace/${WORKSPACE_ID}`}>
              {children}
            </TestNavigationRouter>
          </MobilePanelsProvider>
        </ShellLayoutProvider>
      </WindowChromeProvider>
    </ViewportProvider>
  );
}

const hostRuntime = getHostRuntimeStore() as unknown as {
  setHostsAndSync: (hosts: HostProfile[]) => void;
  markHostRegistryLoaded: () => void;
};

const mounted: (() => void)[] = [];
const initialPanelState = usePanelStore.getState();

afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
  useSessionStore.setState({ sessions: {} });
  usePanelStore.setState(initialPanelState, true);
  hostRuntime.setHostsAndSync([]);
});

async function mountSidebar(input: {
  viewport: { width: number; height: number };
  intent: ShellIntent;
}) {
  const { width, height } = input.viewport;
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window").width).toBe(width);

  const container = document.createElement("div");
  container.style.cssText = `display:flex;width:${width}px;height:${height}px`;
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  hostRuntime.setHostsAndSync([HOST]);
  hostRuntime.markHostRegistryLoaded();
  useSessionStore.getState().initializeSession(SERVER_ID, null, 1);
  seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, WORKSPACE]]));
  useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
  root.render(
    <AppProviders queryClient={queryClient} style={input.viewport}>
      <ShellProviders intent={input.intent}>
        <SidebarRegion />
      </ShellProviders>
    </AppProviders>,
  );
  mounted.push(() => {
    root.unmount();
    container.remove();
    queryClient.clear();
  });

  await expect.poll(() => container.querySelector(ROW)?.getAttribute("aria-selected")).toBe("true");
  return container;
}

/** The space the eye sees on each side of the selected row's highlight. */
function selectedRowInsets(container: HTMLElement) {
  const box = (selector: string) => container.querySelector(selector)?.getBoundingClientRect();
  const row = box(ROW)!;
  const sidebar = box('[data-testid="agent-list-panel"]')!;
  const line = box('[data-testid="dock-divider-right"]');
  return {
    left: row.left - sidebar.left,
    // The sidebar's line lies over its right edge, so it is what the highlight stops short of.
    right: (line?.left ?? sidebar.right) - row.right,
    sidebarWidth: sidebar.width,
    hasLine: line !== undefined,
  };
}

describe("LeftSidebar selected row inset", () => {
  it.each([
    { width: 268, viewport: { width: 669, height: 951 } },
    { width: 318.67, viewport: { width: 951, height: 669 } },
  ])("is equal on both sides of a docked $width pt sidebar", async ({ width, viewport }) => {
    const container = await mountSidebar({
      viewport,
      intent: { ...INTENT, leadingPreferredWidth: width },
    });

    const insets = selectedRowInsets(container);
    expect(insets.hasLine).toBe(true);
    expect(insets.sidebarWidth).toBeCloseTo(width, 1);
    expect(insets.left).toBeCloseTo(8, 1);
    expect(insets.right).toBeCloseTo(8, 1);
  });

  it("is equal on both sides of an overlay sidebar, which draws no line", async () => {
    usePanelStore.getState().showMobileAgentList();
    const container = await mountSidebar({
      viewport: { width: 466, height: 678 },
      intent: { ...INTENT, leadingWantedDocked: false, activeOverlay: "leading" },
    });

    const insets = selectedRowInsets(container);
    expect(insets.hasLine).toBe(false);
    expect(insets.left).toBeCloseTo(8, 1);
    expect(insets.right).toBeCloseTo(8, 1);
  });
});
