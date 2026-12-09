import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Text, View } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { FloatingHeaderLayout } from "@/components/floating-header";
import { SidebarFooter } from "@/components/left-sidebar";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { AdaptiveWorkspaceChrome } from "@/screens/workspace/adaptive-workspace-chrome";
import {
  WorkspaceDesktopTabsRow,
  WorkspaceTabMeasurementScope,
} from "@/screens/workspace/workspace-desktop-tabs-row";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import { ShellLayoutProvider } from "./provider";
import type { ShellIntent } from "./types";
import { ViewportProvider } from "./viewport-provider";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const NOOP = () => {};
const FLOATING_SAFE_AREA = { top: 44, right: 0, bottom: 34, left: 0 };
const FAKE_COMPACT_HEADER_STYLE = { height: 44 + 8 + 56 } as const;
const FAKE_COMPACT_HEADER = <View style={FAKE_COMPACT_HEADER_STYLE} testID="fake-compact-header" />;
const TEST_LAUNCHER: NewTabLauncher = {
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  terminalDisabled: true,
  launch: NOOP,
};
const TEST_TABS = [
  {
    tab: {
      key: "tab-1",
      tabId: "tab-1",
      kind: "new_tab" as const,
      target: { kind: "new_tab" as const },
    },
    isActive: true,
    isCloseHovered: false,
    isClosingTab: false,
  },
];

async function setBrowserViewport(width: number, height: number) {
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window").width).toBe(width);
  await expect.poll(() => Dimensions.get("window").height).toBe(height);
}

function makeIntent(overrides: Partial<ShellIntent> = {}): ShellIntent {
  return {
    chromeEnabled: true,
    focusMode: false,
    leadingWantedDocked: true,
    leadingPreferredWidth: 320,
    trailingWantedOpen: false,
    trailingPreferredWidth: 320,
    trailingMinWidth: 240,
    centerMinWidth: 0,
    activeOverlay: "none",
    leadingSuspended: false,
    leadingSuspendedVisible: false,
    floatingHeaderEligible: true,
    hasTopLeftWindowControls: false,
    leadingUsageItemShown: false,
    consumesWideTopInset: true,
    ...overrides,
  };
}

const FOOTER_LABELS = {
  addProject: "Add project",
  hosts: "Hosts",
  settings: "Settings",
  searchHosts: "Search hosts",
  usage: "Usage",
};
const FOOTER_TEST_INTENT = makeIntent({
  leadingPreferredWidth: 200,
  touchPrimaryPointer: true,
  leadingUsageItemShown: false,
});

function SidebarFooterHarness({ queryClient }: { queryClient: QueryClient }) {
  return (
    <TabRailProviders queryClient={queryClient}>
      <ViewportProvider>
        <ShellLayoutProvider intent={FOOTER_TEST_INTENT} reconcileOverlayStore={false}>
          <SidebarFooter
            handleOpenProject={NOOP}
            handleSettings={NOOP}
            labels={FOOTER_LABELS}
            handleAddHost={NOOP}
            handleManageHosts={NOOP}
            handleOpenHostSettings={NOOP}
          />
        </ShellLayoutProvider>
      </ViewportProvider>
    </TabRailProviders>
  );
}

const COMPACT_HEADER_LABEL = <Text testID="sync-header-compact">compact</Text>;
const FULL_HEADER_LABEL = <Text testID="sync-header-full">full</Text>;

function SyncShellHarness({
  queryClient,
  usageItemShown,
}: {
  queryClient: QueryClient;
  usageItemShown: boolean;
}) {
  const intent = React.useMemo(
    () =>
      makeIntent({
        trailingWantedOpen: true,
        leadingUsageItemShown: usageItemShown,
      }),
    [usageItemShown],
  );
  return (
    <TabRailProviders queryClient={queryClient}>
      <ViewportProvider>
        <ShellLayoutProvider intent={intent}>
          <SidebarFooter
            handleOpenProject={NOOP}
            handleSettings={NOOP}
            labels={FOOTER_LABELS}
            handleAddHost={NOOP}
            handleManageHosts={NOOP}
            handleOpenHostSettings={NOOP}
          />
          <AdaptiveWorkspaceChrome compactHeader={COMPACT_HEADER_LABEL}>
            {FULL_HEADER_LABEL}
          </AdaptiveWorkspaceChrome>
        </ShellLayoutProvider>
      </ViewportProvider>
    </TabRailProviders>
  );
}

const TAB_RAIL_INTENT = makeIntent({ trailingWantedOpen: true });

function TabRailProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CoreActionsProvider>
          <ToastProvider>
            <PortalProvider>{children}</PortalProvider>
          </ToastProvider>
        </CoreActionsProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

function TabRailShell({ showTabs }: { showTabs: boolean }) {
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={TAB_RAIL_INTENT} reconcileOverlayStore={false}>
        <NewTabLauncherProvider value={TEST_LAUNCHER}>
          <WorkspaceTabMeasurementScope>
            {showTabs ? (
              <WorkspaceDesktopTabsRow
                paneId="pane-1"
                isFocused
                ownsKeyboardShortcuts={false}
                tabs={TEST_TABS}
                normalizedServerId="srv"
                normalizedWorkspaceId="ws"
                setHoveredCloseTabKey={NOOP}
                onNavigateTab={NOOP}
                onCloseTab={NOOP}
                onCopyResumeCommand={NOOP}
                onCopyAgentId={NOOP}
                onCopyTerminalId={NOOP}
                onReloadAgent={NOOP}
                onRenameTab={NOOP}
                onCloseTabsToLeft={NOOP}
                onCloseTabsToRight={NOOP}
                onCloseOtherTabs={NOOP}
                onCreateNewTab={NOOP}
                onReorderTabs={NOOP}
                focusModeEnabled={false}
                onExitFocusMode={NOOP}
              />
            ) : (
              <View testID="compact-placeholder" />
            )}
          </WorkspaceTabMeasurementScope>
        </NewTabLauncherProvider>
      </ShellLayoutProvider>
    </ViewportProvider>
  );
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  await act(async () => root.render(null));
});

describe("Phase 2 ShellLayout Frame-1 rendering", () => {
  it("renders AdaptiveWorkspaceChrome with exact Frame-1 headerVariant and zero ping-pong on 800px Explorer toggle", async () => {
    await setBrowserViewport(800, 1280);

    const renderedVariants: string[] = [];
    function Probe({ kind }: { kind: "compact" | "full" }) {
      renderedVariants.push(kind);
      return <Text testID={`header-${kind}`}>{kind}</Text>;
    }

    function Shell({ trailingOpen }: { trailingOpen: boolean }) {
      const intent = makeIntent({ trailingWantedOpen: trailingOpen });
      const compactHeader = React.useMemo(() => <Probe kind="compact" />, []);
      return (
        <ViewportProvider>
          <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
            <AdaptiveWorkspaceChrome compactHeader={compactHeader}>
              <Probe kind="full" />
            </AdaptiveWorkspaceChrome>
          </ShellLayoutProvider>
        </ViewportProvider>
      );
    }

    await act(async () => {
      root.render(<Shell trailingOpen={false} />);
    });
    // 800 - 320 = 480 < 500 -> compact immediately on Frame 1 (never flashes full first!)
    expect(renderedVariants).toEqual(["compact"]);
    expect(container.querySelector('[data-testid="header-compact"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="header-full"]')).toBeNull();

    // Toggling Explorer open yields leading (320 -> overlay) and opens trailing (320 -> dock),
    // keeping center at 480px compact with ZERO full/compact ping-pong!
    await act(async () => {
      root.render(<Shell trailingOpen={true} />);
    });
    expect(renderedVariants).not.toContain("full");
    expect(container.querySelector('[data-testid="header-compact"]')).not.toBeNull();

    // Widening to 1280px landscape -> center becomes 640px >= 500 -> full immediately!
    await setBrowserViewport(1280, 800);
    await expect.poll(() => container.querySelector('[data-testid="header-full"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="header-compact"]')).toBeNull();
  });

  it("renders real SidebarFooter inline buttons and overflow trigger on Frame 1 without an empty rowWidth=0 pass", async () => {
    await setBrowserViewport(600, 800);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(<SidebarFooterHarness queryClient={queryClient} />);
    });

    // At 200px wide on touch (44px controls, 1px right border -> 199px), Frame 1 immediately
    // renders add-project, hosts, overflow trigger, and settings without waiting for onLayout.
    expect(container.querySelector('[data-testid="sidebar-add-project"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-hosts-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-footer-overflow"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-settings"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-usage-icon"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-help"]')).toBeNull();
  });

  it("mounts FloatingHeaderLayout with deterministic Frame-1 topOverlayInset (never bounces from 0)", async () => {
    await setBrowserViewport(420, 800);

    const observedInsets: number[] = [];
    const intent = makeIntent({ floatingHeaderEligible: true });

    await act(async () => {
      root.render(
        <PortalProvider>
          <SafeAreaInsetsContext.Provider value={FLOATING_SAFE_AREA}>
            <ViewportProvider>
              <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
                <FloatingHeaderLayout floating header={FAKE_COMPACT_HEADER}>
                  {(topOverlayInset) => {
                    observedInsets.push(topOverlayInset);
                    return <View testID="floating-body" />;
                  }}
                </FloatingHeaderLayout>
              </ShellLayoutProvider>
            </ViewportProvider>
          </SafeAreaInsetsContext.Provider>
        </PortalProvider>,
      );
    });

    // Frame 1 immediately receives 108 (44 + 8 + 56), never 0!
    expect(observedInsets[0]).toBe(108);
    expect(observedInsets.every((inset) => inset === 108)).toBe(true);
  });

  it("updates SidebarFooter, AdaptiveWorkspaceChrome, layoutMode, and overlay targets across 600px resizes", async () => {
    await setBrowserViewport(1280, 800);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(<SyncShellHarness queryClient={queryClient} usageItemShown={false} />);
    });

    expect(container.querySelector('[data-testid="sync-header-full"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-header-compact"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-usage-icon"]')).not.toBeNull();
    expect(useWorkspaceLayoutStore.getState().layoutMode).toBe("split-panes");

    // Showing the Usage sidebar row removes the duplicate footer icon while keeping the full header.
    await act(async () => {
      root.render(<SyncShellHarness queryClient={queryClient} usageItemShown={true} />);
    });
    expect(container.querySelector('[data-testid="sidebar-usage-icon"]')).toBeNull();
    expect(container.querySelector('[data-testid="sync-header-full"]')).not.toBeNull();

    // Crossing below 600px switches AdaptiveWorkspaceChrome to compact and updates layoutMode synchronously.
    await setBrowserViewport(480, 800);
    await expect.poll(() => useWorkspaceLayoutStore.getState().layoutMode).toBe("compact");
    expect(container.querySelector('[data-testid="sync-header-compact"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-header-full"]')).toBeNull();

    // Widening back above 600px drops stale compact file-explorer overlay and restores split-panes.
    act(() => {
      usePanelStore.getState().showMobileFileExplorer();
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("file-explorer");

    await setBrowserViewport(1280, 800);
    await expect.poll(() => useWorkspaceLayoutStore.getState().layoutMode).toBe("split-panes");
    expect(container.querySelector('[data-testid="sync-header-full"]')).not.toBeNull();
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.immediate).toBe(true);

    // Portrait with agent-list overlay open -> landscape with docked sidebar drops agent-list
    // with immediate: true so MobilePanelsProvider snaps instead of animating from stale anchor.
    await setBrowserViewport(480, 800);
    act(() => {
      usePanelStore.getState().openDesktopAgentList();
      usePanelStore.getState().showMobileAgentList();
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");

    await setBrowserViewport(1280, 800);
    await expect.poll(() => usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.immediate).toBe(true);
    act(() => {
      usePanelStore.getState().closeDesktopAgentList();
    });
  });

  it("reconciles stale leading overlay target and bumps revision when leading docks", async () => {
    await setBrowserViewport(800, 1280);
    act(() => {
      usePanelStore.getState().showMobileAgentList();
    });
    const openedRevision = usePanelStore.getState().mobilePanel.revision;
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");

    const overlayIntent = makeIntent({
      leadingWantedDocked: true,
      trailingWantedOpen: true,
      activeOverlay: "leading",
    });
    await act(async () => {
      root.render(
        <ViewportProvider>
          <ShellLayoutProvider intent={overlayIntent}>
            <View />
          </ShellLayoutProvider>
        </ViewportProvider>,
      );
    });
    // At 800px with trailing open, leading is an overlay so agent-list stays active
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");

    // Closing trailing lets leading dock -> stale agent-list overlay is dropped & revision bumped
    const dockedIntent = makeIntent({
      leadingWantedDocked: true,
      trailingWantedOpen: false,
      activeOverlay: "leading",
    });
    await act(async () => {
      root.render(
        <ViewportProvider>
          <ShellLayoutProvider intent={dockedIntent}>
            <View />
          </ShellLayoutProvider>
        </ViewportProvider>,
      );
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.revision).toBeGreaterThan(openedRevision);
  });

  it("retains compact agent-list overlay target while suspended behind Settings (chromeEnabled=false)", async () => {
    await setBrowserViewport(420, 800);
    act(() => {
      usePanelStore.getState().showMobileAgentList();
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");

    const openWorkspaceIntent = makeIntent({
      chromeEnabled: true,
      activeOverlay: "leading",
      leadingSuspended: false,
    });
    await act(async () => {
      root.render(
        <ViewportProvider>
          <ShellLayoutProvider intent={openWorkspaceIntent}>
            <View />
          </ShellLayoutProvider>
        </ViewportProvider>,
      );
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");

    // Entering Settings suppresses chrome (chromeEnabled=false) while suspending the compact sidebar:
    // agent-list must stay retained so navigating Back restores the open sidebar.
    const suspendedSettingsIntent = makeIntent({
      chromeEnabled: false,
      activeOverlay: "leading",
      leadingSuspended: true,
      leadingSuspendedVisible: false,
    });
    await act(async () => {
      root.render(
        <ViewportProvider>
          <ShellLayoutProvider intent={suspendedSettingsIntent}>
            <View />
          </ShellLayoutProvider>
        </ViewportProvider>,
      );
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");
  });

  it("renders WorkspaceDesktopTabsRow chips on Frame 1 from ShellLayout tabRailWidth across compact<->full toggles", async () => {
    ensurePanelsRegistered();
    await setBrowserViewport(1280, 800);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    // Initial mount measures the label text once and caches it inside WorkspaceTabMeasurementScope
    await act(async () => {
      root.render(
        <TabRailProviders queryClient={queryClient}>
          <TabRailShell showTabs />
        </TabRailProviders>,
      );
    });
    await expect
      .poll(() => container.querySelector('[data-testid="workspace-tab-tab-1"]'))
      .not.toBeNull();

    // Unmount tab rail (as in portrait compact mode)
    await act(async () => {
      root.render(
        <TabRailProviders queryClient={queryClient}>
          <TabRailShell showTabs={false} />
        </TabRailProviders>,
      );
    });
    expect(container.querySelector('[data-testid="workspace-tab-tab-1"]')).toBeNull();

    // Remount tab rail (rotating back to landscape): tab chip paints IMMEDIATELY on Frame 1
    // using ShellLayout.center.chrome.tabRailWidth without waiting for any container onLayout!
    await act(async () => {
      root.render(
        <TabRailProviders queryClient={queryClient}>
          <TabRailShell showTabs />
        </TabRailProviders>,
      );
    });
    expect(container.querySelector('[data-testid="workspace-tab-tab-1"]')).not.toBeNull();
  });
});
