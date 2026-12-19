import { APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS } from "@/hooks/use-settings/storage";
import { pluginScreensHostKey, rememberPluginContributionHost } from "@/plugins/contribution-host";
import { PluginNavigateProvider } from "@/plugins/navigation";
import { installTestPlugins } from "@/plugins/testing";
import { buildDeterministicWorkspaceTabId } from "@/workspace-tabs/identity";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, Profiler, useCallback, useMemo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Text, View } from "react-native";
import { Gesture, GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FloatingHeaderLayout } from "@/components/floating-header";
import { LeftSidebar, SidebarFooter } from "@/components/left-sidebar";
import { EditingTextInput } from "@/components/ui/text-input";
import { SidebarModelProvider } from "@/components/sidebar/workspaces";
import { SidebarCalloutProvider } from "@/contexts/sidebar-callout-context";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { AddHostProvider } from "@/hosts/add-host";
import {
  filePanelChoiceListenerCount,
  registerMarkdownTabWithTwoChoices,
} from "@/file-panels/testing";
import { i18n } from "@/i18n/i18next";
import { MobilePanelOverlay } from "@/mobile-panels/presentation";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { renderThemedStackScreenLayout } from "@/navigation/themed-stack";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { AdaptiveWorkspaceChrome } from "@/screens/workspace/adaptive-workspace-chrome";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { WorkspaceCenterColumn } from "@/screens/workspace/workspace-center-column";
import { WindowLayoutSurface } from "@/window-layout/surface";
import { WorkspaceDesktopTabsRow } from "@/screens/workspace/workspace-desktop-tabs-row";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { type MobilePanelView, usePanelStore } from "@/stores/panel-store";
import { WindowChromeProvider } from "@/utils/desktop-window";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import {
  ShellLayoutFreezeBoundary,
  ShellLayoutProvider,
  useEffectiveOverlay,
  useGetLeadingPresentation,
  useIsLeadingDocked,
  useShellLayout,
} from "./provider";
import { useWorkspaceRowPress } from "../../modules/paseo-press-feedback";
import { CenterSlot, RegionSlot } from "./region-slot";
import type { ShellIntent } from "./types";
import { ZERO_SAFE_AREA_INSETS } from "./viewport-model";
import { ViewportProvider } from "./viewport-provider";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const NOOP = () => {};
const recordedPluginRoutes: string[] = [];
const RECORD_PLUGIN_ROUTE = (route: string) => {
  recordedPluginRoutes.push(route);
};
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
const SIBLING_TEST_TABS = [
  {
    tab: {
      key: "tab-2",
      tabId: "tab-2",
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
  schedules: "Schedules",
  archived: "Archived",
  settings: "Settings",
  searchHosts: "Search hosts",
  usage: "Usage",
};
const FOOTER_TEST_INTENT = makeIntent({
  leadingPreferredWidth: 200,
  touchPrimaryPointer: true,
  leadingUsageItemShown: false,
});

function SidebarFooterHarness({
  queryClient,
  intent = FOOTER_TEST_INTENT,
  onNavigate,
}: {
  queryClient: QueryClient;
  intent?: ShellIntent;
  onNavigate?: (route: string) => void;
}) {
  const harnessStyle = useMemo(
    () => ({
      width: intent.leadingPreferredWidth,
      height: 384,
      justifyContent: "flex-end" as const,
      backgroundColor: "#f8f8f8",
    }),
    [intent.leadingPreferredWidth],
  );
  return (
    <TabRailProviders queryClient={queryClient}>
      <PluginNavigateProvider navigate={onNavigate}>
        <ViewportProvider>
          <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
            <View testID="footer-harness" style={harnessStyle}>
              <SidebarFooter
                handleOpenProject={NOOP}
                handleSchedules={NOOP}
                handleArchived={NOOP}
                handleSettings={NOOP}
                labels={FOOTER_LABELS}
                handleAddHost={NOOP}
                handleManageHosts={NOOP}
                handleOpenHostSettings={NOOP}
              />
            </View>
          </ShellLayoutProvider>
        </ViewportProvider>
      </PluginNavigateProvider>
    </TabRailProviders>
  );
}

const COMPACT_HEADER_LABEL = <Text testID="sync-header-compact">compact</Text>;
const FULL_HEADER_LABEL = <Text testID="sync-header-full">full</Text>;

function SyncShellHarness({ queryClient }: { queryClient: QueryClient }) {
  const intent = React.useMemo(() => makeIntent({ trailingWantedOpen: true }), []);
  return (
    <TabRailProviders queryClient={queryClient}>
      <ViewportProvider>
        <ShellLayoutProvider intent={intent}>
          <SidebarFooter
            handleOpenProject={NOOP}
            handleSchedules={NOOP}
            handleArchived={NOOP}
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

function SingleTabRail({
  paneId,
  tabs,
}: {
  paneId: string;
  tabs: React.ComponentProps<typeof WorkspaceDesktopTabsRow>["tabs"];
}) {
  return (
    <WorkspaceDesktopTabsRow
      paneId={paneId}
      isFocused
      ownsKeyboardShortcuts={false}
      tabs={tabs}
      workspace={workspaceRef("srv", "ws")}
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
  );
}

function TabRailShell({
  showTabs,
  tabs = TEST_TABS,
}: {
  showTabs: boolean;
  tabs?: React.ComponentProps<typeof WorkspaceDesktopTabsRow>["tabs"];
}) {
  const [model] = React.useState(() => createTestWorkspaceScreenModel(workspaceRef("srv", "ws")));
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={TAB_RAIL_INTENT} reconcileOverlayStore={false}>
        <NewTabLauncherProvider value={TEST_LAUNCHER}>
          <WorkspaceScreenModelProvider model={model}>
            {showTabs ? (
              <>
                <SingleTabRail paneId="pane-1" tabs={tabs} />
                <SingleTabRail paneId="pane-2" tabs={SIBLING_TEST_TABS} />
              </>
            ) : (
              <View testID="compact-placeholder" />
            )}
          </WorkspaceScreenModelProvider>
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

  it("renders wide plugin footer icons with PluginIcon, label, badge tones, active state, openScreen, and openPopover", async () => {
    await setBrowserViewport(1000, 700);
    const host = "sample-host";
    const plugin = "sample-footer";
    const queryClient = new QueryClient();
    recordedPluginRoutes.length = 0;
    const wideIntent = makeIntent({
      leadingPreferredWidth: 340,
      touchPrimaryPointer: false,
    });
    const bundle = `(function(require) {
      const React = require("react");
      const { Pressable, Text, View } = require("react-native");
      const ui = require("@getpaseo/plugin/client/ui");
      function CustomGlyph({ size, color }) {
        return React.createElement(Text, { testID: "custom-glyph", style: { fontSize: size, color } }, "*");
      }
      function QuickPopover({ close, openScreen }) {
        return React.createElement(
          View,
          { testID: "quick-tools-popover" },
          React.createElement(Text, null, "Quick tools popover"),
          React.createElement(
            Pressable,
            {
              accessibilityRole: "button",
              onPress: () => {
                close();
                openScreen({ screenId: "details" });
              },
            },
            React.createElement(Text, null, "Go to details"),
          ),
        );
      }
      return { default: function(client) {
        client.addScreen({ id: "details", title: "Details", Component() { return null; } });
        const stopInbox = client.addSidebarFooterIcon({
          id: "inbox",
          title: "Review queue",
          Component({ openScreen }) {
            return React.createElement(ui.SidebarFooterIcon, {
              icon: "Inbox",
              label: "Review queue (3)",
              active: true,
              badge: { text: "3", tone: "warning" },
              onPress: () => openScreen({ screenId: "details" }),
            });
          },
        });
        const stopSvg = client.addSidebarFooterIcon({
          id: "svg-alerts",
          title: "Alerts",
          Component({ openPopover }) {
            return React.createElement(ui.SidebarFooterIcon, {
              icon: { svg: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /></svg>' },
              badge: { text: "!", tone: "danger", accessibilityLabel: "1 error" },
              onPress: () => openPopover(QuickPopover),
            });
          },
        });
        const stopCustom = client.addSidebarFooterIcon({
          id: "custom-tools",
          title: "Custom tools",
          Component({ openPopover }) {
            return React.createElement(ui.SidebarFooterIcon, {
              icon: CustomGlyph,
              badge: { text: "2", tone: "default" },
              onPress: () => openPopover(QuickPopover),
            });
          },
        });
        return () => {
          stopCustom();
          stopSvg();
          stopInbox();
        };
      } };
    })`;
    let installed: ReturnType<typeof installTestPlugins> | undefined;
    try {
      await act(async () => {
        installed = installTestPlugins([{ id: plugin, clientBundle: bundle }], host);
        root.render(
          <SidebarFooterHarness
            queryClient={queryClient}
            intent={wideIntent}
            onNavigate={RECORD_PLUGIN_ROUTE}
          />,
        );
      });
      const inbox = page.getByRole("button", { name: "Review queue (3), 3" });
      const alerts = page.getByRole("button", { name: "Alerts, 1 error" });
      await expect.element(inbox).toBeVisible();
      await expect.element(alerts).toBeVisible();
      expect(inbox.element().getAttribute("aria-selected")).toBe("true");
      expect(alerts.element().getAttribute("aria-selected")).toBe("false");
      await expect.element(page.getByRole("button", { name: "Custom tools, 2" })).toBeVisible();
      await expect.element(page.getByTestId("custom-glyph")).toBeVisible();

      await inbox.click();
      expect(recordedPluginRoutes).toEqual([
        expect.stringContaining("/h/sample-host/plugin/sample-footer/surface/details"),
      ]);

      await alerts.click();
      await expect.element(page.getByText("Quick tools popover")).toBeVisible();
    } finally {
      await act(async () => {
        installed?.clear();
      });
      queryClient.clear();
    }
  });

  it("fits two separate footer icon registrations without overflow at exact budget", async () => {
    await setBrowserViewport(1000, 700);
    const host = "exact-fit-host";
    const plugin = "exact-fit-footer";
    const queryClient = new QueryClient();
    // 241px sidebar = 240px rowWidth, 16px horizontal padding, 0.5px tolerance, 28px controls -> 8 slots:
    // 6 core actions + 2 plugin footer icons fit inline without an overflow button.
    const exactIntent = makeIntent({
      leadingPreferredWidth: 241,
      touchPrimaryPointer: false,
    });
    const bundle = `(function(require) {
      const React = require("react");
      const ui = require("@getpaseo/plugin/client/ui");
      return { default: function(client) {
        const stopFirst = client.addSidebarFooterIcon({
          id: "first",
          title: "First icon",
          Component() {
            return React.createElement(ui.SidebarFooterIcon, { icon: "Inbox", onPress: () => {} });
          },
        });
        const stopSecond = client.addSidebarFooterIcon({
          id: "second",
          title: "Second icon",
          Component() {
            return React.createElement(ui.SidebarFooterIcon, { icon: "Bell", onPress: () => {} });
          },
        });
        return () => {
          stopSecond();
          stopFirst();
        };
      } };
    })`;
    let installed: ReturnType<typeof installTestPlugins> | undefined;
    try {
      await act(async () => {
        installed = installTestPlugins([{ id: plugin, clientBundle: bundle }], host);
        root.render(<SidebarFooterHarness queryClient={queryClient} intent={exactIntent} />);
      });
      await expect.element(page.getByRole("button", { name: "First icon" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Second icon" })).toBeVisible();
      await expect.element(page.getByTestId("sidebar-footer-overflow")).not.toBeInTheDocument();
    } finally {
      await act(async () => {
        installed?.clear();
      });
      queryClient.clear();
    }
  });

  it("rejects rendering multiple SidebarFooterIcons from a single registration inside SurfaceErrorBoundary", async () => {
    await setBrowserViewport(1000, 700);
    const host = "greedy-host";
    const plugin = "greedy-footer";
    const queryClient = new QueryClient();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(NOOP);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(NOOP);
    const wideIntent = makeIntent({
      leadingPreferredWidth: 320,
      touchPrimaryPointer: false,
    });
    const bundle = `(function(require) {
      const React = require("react");
      const ui = require("@getpaseo/plugin/client/ui");
      return { default: function(client) {
        const stopValid = client.addSidebarFooterIcon({
          id: "valid",
          title: "Valid icon",
          Component() {
            return React.createElement(ui.SidebarFooterIcon, { icon: "Inbox", onPress: () => {} });
          },
        });
        const stopGreedy = client.addSidebarFooterIcon({
          id: "greedy",
          title: "Greedy icon",
          Component() {
            return React.createElement(
              React.Fragment,
              null,
              React.createElement(ui.SidebarFooterIcon, { icon: "Search", label: "Greedy one", onPress: () => {} }),
              React.createElement(ui.SidebarFooterIcon, { icon: "Wrench", label: "Greedy two", onPress: () => {} }),
            );
          },
        });
        return () => {
          stopGreedy();
          stopValid();
        };
      } };
    })`;
    let installed: ReturnType<typeof installTestPlugins> | undefined;
    try {
      await act(async () => {
        installed = installTestPlugins([{ id: plugin, clientBundle: bundle }], host);
        root.render(
          <SidebarFooterHarness
            queryClient={queryClient}
            intent={wideIntent}
            onNavigate={RECORD_PLUGIN_ROUTE}
          />,
        );
      });
      await expect.element(page.getByRole("button", { name: "Valid icon" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Greedy one" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Greedy two" }))
        .not.toBeInTheDocument();
    } finally {
      await act(async () => {
        installed?.clear();
      });
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      queryClient.clear();
    }
  });

  it("keeps core icons inline on narrow overflow while plugin icons overflow first with keyboard activation and popover", async () => {
    await setBrowserViewport(1000, 700);
    const host = "sample-host";
    const plugin = "sample-footer";
    const queryClient = new QueryClient();
    recordedPluginRoutes.length = 0;
    // 230px with 28px pointer controls and 8px padding -> 7 slots (6 inline + caret):
    // all 6 core icons (add-project, hosts, schedules, archived, help, settings) stay inline while plugin icons overflow.
    const narrowIntent = makeIntent({
      leadingPreferredWidth: 230,
      touchPrimaryPointer: false,
    });
    const bundle = `(function(require) {
      const React = require("react");
      const { Text, View } = require("react-native");
      const ui = require("@getpaseo/plugin/client/ui");
      function PopoverBody() {
        return React.createElement(View, { testID: "overflow-popover" }, React.createElement(Text, null, "Overflow popover"));
      }
      return { default: function(client) {
        client.addScreen({ id: "details", title: "Details", Component() { return null; } });
        const stopEnv = client.addSidebarFooterIcon({
          id: "environment",
          title: "Quick tools",
          Component({ openScreen }) {
            return React.createElement(ui.SidebarFooterIcon, {
              icon: "SlidersHorizontal",
              label: "Tools (2)",
              active: true,
              badge: { text: "2" },
              onPress: () => openScreen({ screenId: "details" }),
            });
          },
        });
        const stopPop = client.addSidebarFooterIcon({
          id: "pop",
          title: "Inspect",
          Component({ openPopover }) {
            return React.createElement(ui.SidebarFooterIcon, {
              icon: "Wrench",
              onPress: () => openPopover(PopoverBody),
            });
          },
        });
        return () => {
          stopPop();
          stopEnv();
        };
      } };
    })`;
    let installed: ReturnType<typeof installTestPlugins> | undefined;
    try {
      await act(async () => {
        installed = installTestPlugins([{ id: plugin, clientBundle: bundle }], host);
        root.render(
          <SidebarFooterHarness
            queryClient={queryClient}
            intent={narrowIntent}
            onNavigate={RECORD_PLUGIN_ROUTE}
          />,
        );
      });

      // Core icons remain inline while plugin icons overflow.
      await expect.element(page.getByTestId("sidebar-hosts-trigger")).toBeVisible();
      await expect.element(page.getByTestId("sidebar-schedules")).toBeVisible();
      await expect.element(page.getByTestId("sidebar-archived")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Tools (2), 2" }))
        .not.toBeInTheDocument();

      const overflow = page.getByTestId("sidebar-footer-overflow");
      await overflow.click();
      const environment = page.getByRole("menuitem", { name: "Tools (2), 2" });
      await expect.element(environment).toBeVisible();
      expect(environment.element().getAttribute("aria-checked")).toBeNull();
      (environment.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      expect(recordedPluginRoutes).toEqual([
        expect.stringContaining("/h/sample-host/plugin/sample-footer/surface/details"),
      ]);
      await expect.element(environment).not.toBeInTheDocument();

      // Open overflow again and trigger openPopover from the overflowed menu item.
      await overflow.click();
      await page.getByRole("menuitem", { name: "Inspect" }).click();
      await expect.element(page.getByText("Overflow popover")).toBeVisible();

      // When Help also overflows alongside plugin icons, plugin icons stay before Help in row order.
      const tighterIntent = makeIntent({ leadingPreferredWidth: 185, touchPrimaryPointer: false });
      await act(async () => {
        root.render(
          <SidebarFooterHarness key="tighter" queryClient={queryClient} intent={tighterIntent} />,
        );
      });
      await page.getByTestId("sidebar-footer-overflow").click();
      const overflowInspect = page.getByRole("menuitem", { name: "Inspect" });
      const overflowHelp = page.getByTestId("sidebar-help");
      await expect.element(overflowInspect).toBeVisible();
      await expect.element(overflowHelp).toBeVisible();
      expect(overflowInspect.element().getBoundingClientRect().top).toBeLessThan(
        overflowHelp.element().getBoundingClientRect().top,
      );
    } finally {
      await act(async () => {
        installed?.clear();
      });
      queryClient.clear();
    }
  });

  it.each(["row", "icon"] as const)(
    "lays out a mixed-version footer item when the %s host comes first",
    async (first: "row" | "icon") => {
      await setBrowserViewport(1000, 700);
      const queryClient = new QueryClient();
      const intent = makeIntent({ leadingPreferredWidth: 320 });
      const plugin = `synthetic-footer-${first}-first`;
      const other = first === "row" ? "icon" : "row";
      const hosts = { [first]: `a-${first}`, [other]: `z-${other}` };
      const sections = {
        row: "addSidebarFooterItem",
        icon: "addSidebarFooterIcon",
      };
      const components = { row: "SidebarRow", icon: "SidebarFooterIcon" };
      const titles = { row: "Quick tools (row)", icon: "Quick tools (icon)" };
      const bottomLine = page.getByTestId("sidebar-footer-bottom-line");
      async function assertPlacement(kind: "row" | "icon") {
        const alternate = kind === "row" ? "icon" : "row";
        const button = page.getByRole("button", { name: titles[kind] });
        await expect.element(button).toBeVisible();
        await expect
          .element(page.getByRole("button", { name: titles[alternate] }))
          .not.toBeInTheDocument();
        expect(bottomLine.element().contains(button.element())).toBe(kind === "icon");
      }
      const entries = ([first, other] as const).map((kind) => ({
        id: plugin,
        host: hosts[kind],
        clientBundle: `(function(require) {
          const React = require("react");
          const ui = require("@getpaseo/plugin/client/ui");
          return { default(client) {
            return client.${sections[kind]}({
              id: "tools", title: ${JSON.stringify(titles[kind])},
              Component() {
                return React.createElement(ui.${components[kind]}, {
                  icon: "SlidersHorizontal", onPress() {},
                });
              },
            });
          } };
        })`,
      }));
      let installed: ReturnType<typeof installTestPlugins> | undefined;
      try {
        await act(async () => {
          installed = installTestPlugins(entries);
          root.render(<SidebarFooterHarness queryClient={queryClient} intent={intent} />);
        });
        await assertPlacement(first);
        await act(async () =>
          rememberPluginContributionHost(pluginScreensHostKey(plugin), hosts[other]),
        );
        await assertPlacement(other);
        await act(async () =>
          rememberPluginContributionHost(pluginScreensHostKey(plugin), hosts[first]),
        );
        await assertPlacement(first);
      } finally {
        await act(async () => {
          installed?.clear();
        });
        queryClient.clear();
      }
    },
  );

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

  it("updates SidebarFooter, AdaptiveWorkspaceChrome, and overlay targets across 600px resizes", async () => {
    await setBrowserViewport(1280, 800);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      sidebarFooterItems: [{ key: "usage", visible: false }],
    });

    await act(async () => {
      root.render(<SyncShellHarness queryClient={queryClient} />);
    });

    expect(container.querySelector('[data-testid="sync-header-full"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-header-compact"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-usage-icon"]')).not.toBeNull();

    // Showing the Usage sidebar row removes the duplicate footer icon while keeping the full header.
    await act(async () => {
      queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
        ...DEFAULT_APP_SETTINGS,
        sidebarFooterItems: [{ key: "usage", visible: true }],
      });
    });
    expect(container.querySelector('[data-testid="sidebar-usage-icon"]')).toBeNull();
    expect(container.querySelector('[data-testid="sync-header-full"]')).not.toBeNull();

    // Crossing below 600px switches AdaptiveWorkspaceChrome to compact synchronously.
    await setBrowserViewport(480, 800);
    await expect
      .poll(() => container.querySelector('[data-testid="sync-header-compact"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sync-header-full"]')).toBeNull();

    // Widening back above 600px drops stale compact file-explorer overlay via single reconcile owner.
    act(() => {
      usePanelStore.getState().showMobileFileExplorer();
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("file-explorer");

    await setBrowserViewport(1280, 800);
    await expect
      .poll(() => container.querySelector('[data-testid="sync-header-full"]'))
      .not.toBeNull();
    await expect.poll(() => usePanelStore.getState().mobilePanel.target).toBe("agent");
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

  it("adds no file panel listeners for agent tabs and keeps Open with on the file tab", async () => {
    ensurePanelsRegistered();
    await setBrowserViewport(1280, 800);
    const queryClient = new QueryClient();
    const path = "notes.md";
    let file: ReturnType<typeof registerMarkdownTabWithTwoChoices> | undefined;
    const renderTabs = async (agentIds: string[]) => {
      const tabs: React.ComponentProps<typeof WorkspaceDesktopTabsRow>["tabs"] = [
        {
          ...TEST_TABS[0]!,
          tab: {
            key: "notes",
            tabId: "notes",
            kind: "file",
            target: { kind: "file", path },
          },
        },
        ...agentIds.map((agentId) => ({
          ...TEST_TABS[0]!,
          isActive: false,
          tab: {
            key: agentId,
            tabId: agentId,
            kind: "agent" as const,
            target: { kind: "agent" as const, agentId },
          },
        })),
      ];
      await act(async () =>
        root.render(
          <TabRailProviders queryClient={queryClient}>
            <TabRailShell showTabs tabs={tabs} />
          </TabRailProviders>,
        ),
      );
    };
    try {
      await renderTabs(["a"]);
      await expect.element(page.getByTestId("workspace-tab-agent_a")).toBeVisible();
      const listeners = filePanelChoiceListenerCount();
      await renderTabs(["a", "b", "c"]);
      await expect.element(page.getByTestId("workspace-tab-agent_c")).toBeVisible();
      expect(filePanelChoiceListenerCount()).toBe(listeners);
      const chip = page.getByTestId(
        `workspace-tab-${buildDeterministicWorkspaceTabId({ kind: "file", path })}`,
      );
      await act(async () => {
        chip.element().dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: 80,
            clientY: 20,
          }),
        );
      });
      const openWith = page.getByTestId("workspace-tab-context-notes-open-with");
      expect(openWith.query()).toBeNull();
      await act(async () => {
        file = registerMarkdownTabWithTwoChoices(
          { workspace: workspaceRef("srv", "ws"), tabId: "notes" },
          path,
        );
      });
      await expect.element(openWith).toBeVisible();
      await openWith.click();
      await page.getByTestId("workspace-tab-context-notes-open-with-plugin:dashboard/rich").click();
      expect(file?.choice.getSnapshot().chosenPanelId).toBe("plugin:dashboard/rich");
    } finally {
      await act(async () => root.render(null));
      await file?.unregister();
      queryClient.clear();
    }
  });

  it("renders WorkspaceDesktopTabsRow chips on Frame 1 from ShellLayout tabRailWidth across compact<->full toggles", async () => {
    ensurePanelsRegistered();
    await setBrowserViewport(1280, 800);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    // Initial mount measures the label text once and caches it on the workspace screen model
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
    await expect
      .poll(() => container.querySelector('[data-testid="workspace-tab-tab-2"]'))
      .not.toBeNull();

    // Unmount tab rails (as in portrait compact mode)
    await act(async () => {
      root.render(
        <TabRailProviders queryClient={queryClient}>
          <TabRailShell showTabs={false} />
        </TabRailProviders>,
      );
    });
    expect(container.querySelector('[data-testid="workspace-tab-tab-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="workspace-tab-tab-2"]')).toBeNull();

    // Remount sibling tab rails (rotating back to landscape): both panes' chips paint IMMEDIATELY
    // on Frame 1 using ShellLayout.center.chrome.tabRailWidth without sibling cache clobbering!
    await act(async () => {
      root.render(
        <TabRailProviders queryClient={queryClient}>
          <TabRailShell showTabs />
        </TabRailProviders>,
      );
    });
    expect(container.querySelector('[data-testid="workspace-tab-tab-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="workspace-tab-tab-2"]')).not.toBeNull();
  });

  it("keeps the next close button clickable when a tab disappears under a still pointer", async () => {
    ensurePanelsRegistered();
    await setBrowserViewport(1280, 800);
    const queryClient = new QueryClient();
    const model = createTestWorkspaceScreenModel(workspaceRef("srv", "ws"));
    const tabs = ["first", "second", "active"].map((key) => ({
      tab: { key, tabId: key, kind: "new_tab" as const, target: { kind: "new_tab" as const } },
      isCloseHovered: false,
      isClosingTab: false,
      isActive: key === "active",
    }));
    const renderTabs = (start: number) =>
      act(async () => {
        root.render(
          <TabRailProviders queryClient={queryClient}>
            <ViewportProvider>
              <ShellLayoutProvider intent={TAB_RAIL_INTENT} reconcileOverlayStore={false}>
                <NewTabLauncherProvider value={TEST_LAUNCHER}>
                  <WorkspaceScreenModelProvider model={model}>
                    <SingleTabRail paneId="pane-1" tabs={tabs.slice(start)} />
                  </WorkspaceScreenModelProvider>
                </NewTabLauncherProvider>
              </ShellLayoutProvider>
            </ViewportProvider>
          </TabRailProviders>,
        );
      });

    try {
      await renderTabs(0);
      const first = page.getByTestId("workspace-new-tab-close-first");
      await expect.element(first).toBeInTheDocument();
      const { x, y, width, height } = first.element().getBoundingClientRect();
      const clientX = x + width / 2;
      const clientY = y + height / 2;
      // A real mouse move lets Chromium synthesize a second pointerover on layout.
      // Send only the events before the close to reproduce a missed boundary event.
      const pointer = { bubbles: true, pointerType: "mouse", clientX, clientY };
      const tab = page.getByTestId("workspace-tab-first").element();
      await act(async () => {
        tab.dispatchEvent(new PointerEvent("pointerover", pointer));
        tab.dispatchEvent(new PointerEvent("pointermove", pointer));
      });
      const hit = () => document.elementFromPoint(clientX, clientY);
      expect(first.element().contains(hit())).toBe(true);

      await renderTabs(1);
      await expect.element(page.getByTestId("workspace-tab-first")).not.toBeInTheDocument();
      const second = page.getByTestId("workspace-new-tab-close-second");
      // A locator click would move the mouse and hide the bug.
      await expect.poll(() => second.element().contains(hit())).toBe(true);
    } finally {
      model.dispose();
      queryClient.clear();
    }
  });
});

const SHELL_ROW_STYLE = { flexDirection: "row", height: 600 } as const;
const SHELL_BODY_STYLE = { flex: 1 } as const;

function overlayForPanelTarget(mobilePanelTarget: MobilePanelView): ShellIntent["activeOverlay"] {
  if (mobilePanelTarget === "agent-list") return "leading";
  if (mobilePanelTarget === "file-explorer") return "trailing";
  return "none";
}

function LeadingShellProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <GestureHandlerRootView style={SHELL_BODY_STYLE}>
      <AddHostProvider>
        <SidebarCalloutProvider>
          <TabRailProviders queryClient={queryClient}>
            <ViewportProvider>
              <WindowChromeProvider>{children}</WindowChromeProvider>
            </ViewportProvider>
          </TabRailProviders>
        </SidebarCalloutProvider>
      </AddHostProvider>
    </GestureHandlerRootView>
  );
}

function PersistentLeadingShell({
  queryClient,
  trailingOpen,
}: {
  queryClient: QueryClient;
  trailingOpen: boolean;
}) {
  const mobilePanelTarget = usePanelStore((state) => state.mobilePanel.target);
  const intent = React.useMemo(
    () =>
      makeIntent({
        leadingWantedDocked: true,
        trailingWantedOpen: trailingOpen,
        activeOverlay: overlayForPanelTarget(mobilePanelTarget),
      }),
    [mobilePanelTarget, trailingOpen],
  );
  return (
    <LeadingShellProviders queryClient={queryClient}>
      <ShellLayoutProvider intent={intent}>
        <MobilePanelsProvider>
          <PersistentLeadingRegion />
        </MobilePanelsProvider>
      </ShellLayoutProvider>
    </LeadingShellProviders>
  );
}

function PersistentLeadingRegion() {
  const layout = useShellLayout();
  return (
    <View style={SHELL_ROW_STYLE}>
      <RegionSlot geometry={layout.leading} testID="leading-region-slot">
        <SidebarModelProvider active keyboardNavigationActive={false}>
          <LeftSidebar active />
        </SidebarModelProvider>
      </RegionSlot>
      <View style={SHELL_BODY_STYLE} testID="shell-center-placeholder" />
    </View>
  );
}

function CenterColumnDraftShell({
  floating,
  trailingOpen,
}: {
  floating: boolean;
  trailingOpen: boolean;
}) {
  const intent = React.useMemo(
    () => makeIntent({ trailingWantedOpen: trailingOpen, floatingHeaderEligible: floating }),
    [floating, trailingOpen],
  );
  return (
    <PortalProvider>
      <SafeAreaInsetsContext.Provider value={FLOATING_SAFE_AREA}>
        <ViewportProvider>
          <WindowChromeProvider>
            <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
              <CenterColumnWithDraft floating={floating} />
            </ShellLayoutProvider>
          </WindowChromeProvider>
        </ViewportProvider>
      </SafeAreaInsetsContext.Provider>
    </PortalProvider>
  );
}

function CenterColumnWithDraft({ floating }: { floating: boolean }) {
  const layout = useShellLayout();
  const header = React.useMemo(
    () => (
      <AdaptiveWorkspaceChrome compactHeader={COMPACT_HEADER_LABEL}>
        {FULL_HEADER_LABEL}
      </AdaptiveWorkspaceChrome>
    ),
    [],
  );
  return (
    <WorkspaceCenterColumn
      corners={layout.chromeCorners.center}
      header={header}
      floating={!layout.canDockSidebars && floating}
      headerHeight={layout.center.chrome.headerHeight}
      shouldPaintPaneSurface={false}
    >
      <EditingTextInput testID="center-draft-input" initialValue="unsent phase 3 draft" />
    </WorkspaceCenterColumn>
  );
}

const THEMED_STACK_ROW_STYLE = {
  flexDirection: "row" as const,
  width: "100%" as const,
  height: 600,
};
const THEMED_STACK_HOST_STYLE = { flex: 1, minWidth: 0, minHeight: 0 };
const THEMED_STACK_SUBPANE_STYLE = { width: 240, minHeight: 0 };
const THEMED_STACK_FILL_STYLE = { flex: 1, width: "100%" as const };
const THEMED_STACK_NESTED_SCREENS = ["h/[serverId]"] as const;
const THEMED_STACK_OWNED_APPEARANCE = ["workspace/[workspaceId]/index"] as const;

describe("Phase 3 persistent RegionSlot, LeftSidebar, WorkspaceCenterColumn, and viewport snap", () => {
  it("keeps real LeftSidebar mounted in RegionSlot without unmounting across 480 <-> 800 <-> 1280px", async () => {
    const initialPanelState = usePanelStore.getState();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hostRuntime = getHostRuntimeStore() as unknown as {
      hostRegistryLoaded: boolean;
      markHostRegistryLoaded: () => void;
    };
    const previousRegistryLoaded = hostRuntime.hostRegistryLoaded;
    hostRuntime.markHostRegistryLoaded();

    try {
      await setBrowserViewport(1280, 800);
      await act(async () => {
        root.render(<PersistentLeadingShell queryClient={queryClient} trailingOpen={false} />);
      });

      const slot = container.querySelector<HTMLElement>('[data-testid="leading-region-slot"]');
      const footer = container.querySelector<HTMLElement>('[data-testid="sidebar-footer"]');
      const listScroll = container.querySelector<HTMLElement>(
        '[data-testid="sidebar-project-workspace-list-scroll"]',
      );
      const topScrim = container.querySelector<HTMLElement>('[data-testid="sidebar-top-scrim"]');
      const firstHeaderTitle = container.querySelector<HTMLElement>(
        '[data-testid="sidebar-workspaces-section-header-title"]',
      );
      expect(slot).not.toBeNull();
      expect(footer).not.toBeNull();
      expect(listScroll).not.toBeNull();
      expect(topScrim).not.toBeNull();
      expect(firstHeaderTitle).not.toBeNull();
      expect(topScrim!.getBoundingClientRect().height).toBe(16);
      expect(getComputedStyle(topScrim!).pointerEvents).toBe("none");
      // Resting section header sits completely clear of the top dissolve scrim at scroll y = 0.
      expect(firstHeaderTitle!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        topScrim!.getBoundingClientRect().bottom,
      );
      expect(getComputedStyle(slot!).position).toBe("relative");
      expect(slot!.getBoundingClientRect().height).toBe(600);
      expect(footer!.getBoundingClientRect().height).toBeGreaterThan(0);

      // Narrow to 800px with Explorer open -> leading yields to overlay in place (no unmount)
      await setBrowserViewport(800, 1280);
      await act(async () => {
        root.render(<PersistentLeadingShell queryClient={queryClient} trailingOpen={true} />);
      });
      await expect.poll(() => getComputedStyle(slot!).position).toBe("absolute");
      expect(container.querySelector('[data-testid="leading-region-slot"]')).toBe(slot);
      expect(container.querySelector('[data-testid="sidebar-footer"]')).toBe(footer);
      expect(container.querySelector('[data-testid="sidebar-project-workspace-list-scroll"]')).toBe(
        listScroll,
      );
      expect(container.querySelector('[data-testid="sidebar-top-scrim"]')).not.toBeNull();

      // Fold across 600px to 480px compact -> workspace list stays mounted in exact same RegionSlot
      // while phone chrome swaps the desktop footer for floating controls.
      await setBrowserViewport(480, 800);
      await expect
        .poll(() => container.querySelector('[data-testid="sidebar-close"]'))
        .not.toBeNull();
      expect(container.querySelector('[data-testid="leading-region-slot"]')).toBe(slot);
      expect(container.querySelector('[data-testid="sidebar-project-workspace-list-scroll"]')).toBe(
        listScroll,
      );
      expect(container.querySelector('[data-testid="sidebar-top-scrim"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-floating-controls"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="sidebar-footer"]')).toBeNull();
      expect(getComputedStyle(slot!).position).toBe("absolute");

      // Unfold back to 1280px -> switches back to relative dock in place without remounting list
      await setBrowserViewport(1280, 800);
      await expect.poll(() => getComputedStyle(slot!).position).toBe("relative");
      expect(container.querySelector('[data-testid="sidebar-close"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-floating-controls"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-footer"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="sidebar-top-scrim"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="leading-region-slot"]')).toBe(slot);
      expect(container.querySelector('[data-testid="sidebar-project-workspace-list-scroll"]')).toBe(
        listScroll,
      );
    } finally {
      hostRuntime.hostRegistryLoaded = previousRegistryLoaded;
      usePanelStore.setState(initialPanelState, true);
    }
  });

  it("keeps WorkspaceCenterColumn mounted and preserves unsent draft across floating, compact, and full chrome", async () => {
    await setBrowserViewport(480, 800);
    await act(async () => {
      root.render(<CenterColumnDraftShell floating trailingOpen={false} />);
    });

    const input = container.querySelector<HTMLInputElement>('[data-testid="center-draft-input"]');
    expect(input).not.toBeNull();
    expect(input!.value).toBe("unsent phase 3 draft");
    expect(container.querySelector('[data-testid="floating-header"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-header-compact"]')).not.toBeNull();

    // 800px with Explorer open -> non-floating compact header, exact same input DOM node
    await setBrowserViewport(800, 1280);
    await act(async () => {
      root.render(<CenterColumnDraftShell floating trailingOpen={true} />);
    });
    await expect.poll(() => container.querySelector('[data-testid="floating-header"]')).toBeNull();
    expect(container.querySelector('[data-testid="sync-header-compact"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="center-draft-input"]')).toBe(input);
    expect(input!.value).toBe("unsent phase 3 draft");

    // 1280px landscape -> full header, exact same input DOM node
    await setBrowserViewport(1280, 800);
    await expect
      .poll(() => container.querySelector('[data-testid="sync-header-full"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="center-draft-input"]')).toBe(input);
    expect(input!.value).toBe("unsent phase 3 draft");

    // Back to 480px floating compact -> exact same input DOM node & draft intact
    await setBrowserViewport(480, 800);
    await expect
      .poll(() => container.querySelector('[data-testid="floating-header"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="center-draft-input"]')).toBe(input);
    expect(input!.value).toBe("unsent phase 3 draft");
  });

  it("snaps an open overlay immediately to docked ShellLayout with zero animation delay when ViewportSnapshot widens", async () => {
    const initialPanelState = usePanelStore.getState();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await setBrowserViewport(480, 800);
      await act(async () => {
        usePanelStore.getState().openDesktopAgentList();
        usePanelStore.getState().showMobileAgentList();
        root.render(<PersistentLeadingShell queryClient={queryClient} trailingOpen={false} />);
      });

      await expect
        .poll(() => container.querySelector('[data-testid="agent-list-backdrop"]'))
        .not.toBeNull();

      // Widening to 1280px docks leading immediately and snaps the overlay closed synchronously
      await setBrowserViewport(1280, 800);
      await expect
        .poll(() => container.querySelector('[data-testid="agent-list-backdrop"]'))
        .toBeNull();
      expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
      const slot = container.querySelector<HTMLElement>('[data-testid="leading-region-slot"]');
      expect(getComputedStyle(slot!).position).toBe("relative");
    } finally {
      usePanelStore.setState(initialPanelState, true);
    }
  });

  it("does not rerender retained offscreen workspaces inside ShellLayoutFreezeBoundary on shell resize", async () => {
    await setBrowserViewport(1280, 800);
    let focusedCommits = 0;
    let retainedCommits = 0;

    function FrozenWorkspaceSample({ id }: { id: "a" | "b" }) {
      const closeGesture = useMemo(() => Gesture.Pan().enabled(false), []);
      const compactHeader = useMemo(() => <View testID={`ws-${id}-compact`} />, [id]);
      const surfaceStyle = useMemo(() => ({ flex: 1 }), []);
      return (
        <WindowLayoutSurface compact={false} style={surfaceStyle}>
          <AdaptiveWorkspaceChrome compactHeader={compactHeader}>
            <View testID={`ws-${id}-full`} />
          </AdaptiveWorkspaceChrome>
          <MobilePanelOverlay panel="file-explorer" closeGesture={closeGesture}>
            <View testID={`ws-${id}-explorer-overlay`} />
          </MobilePanelOverlay>
        </WindowLayoutSurface>
      );
    }

    function WorkspaceDeckFreezeHarness({ activeId }: { activeId: "a" | "b" }) {
      const intent = useMemo(() => makeIntent({ leadingWantedDocked: true }), []);
      const onWorkspaceARender = useCallback(() => {
        focusedCommits += 1;
      }, []);
      const onWorkspaceBRender = useCallback(() => {
        retainedCommits += 1;
      }, []);
      const paneA = useMemo(
        () => (
          <View>
            <Profiler id="workspace-a" onRender={onWorkspaceARender}>
              <FrozenWorkspaceSample id="a" />
            </Profiler>
          </View>
        ),
        [onWorkspaceARender],
      );
      const paneB = useMemo(
        () => (
          <View>
            <Profiler id="workspace-b" onRender={onWorkspaceBRender}>
              <FrozenWorkspaceSample id="b" />
            </Profiler>
          </View>
        ),
        [onWorkspaceBRender],
      );
      const deck = useMemo(
        () => (
          <>
            <ShellLayoutFreezeBoundary frozen={activeId !== "a"}>{paneA}</ShellLayoutFreezeBoundary>
            <ShellLayoutFreezeBoundary frozen={activeId !== "b"}>{paneB}</ShellLayoutFreezeBoundary>
          </>
        ),
        [activeId, paneA, paneB],
      );
      return (
        <GestureHandlerRootView>
          <SafeAreaInsetsContext.Provider value={ZERO_SAFE_AREA_INSETS}>
            <ViewportProvider>
              <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
                <MobilePanelsProvider>
                  <CenterSlot>{deck}</CenterSlot>
                </MobilePanelsProvider>
              </ShellLayoutProvider>
            </ViewportProvider>
          </SafeAreaInsetsContext.Provider>
        </GestureHandlerRootView>
      );
    }

    await act(async () => {
      root.render(<WorkspaceDeckFreezeHarness activeId="a" />);
    });
    expect(container.querySelector('[data-testid="ws-a-full"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ws-b-full"]')).not.toBeNull();

    const focusedBeforeResize = focusedCommits;
    const retainedBeforeResize = retainedCommits;

    // Resize repeatedly across 600px while workspace B is retained offscreen.
    await setBrowserViewport(800, 1280);
    await setBrowserViewport(480, 800);
    await expect.poll(() => container.querySelector('[data-testid="ws-a-compact"]')).not.toBeNull();

    expect(focusedCommits).toBeGreaterThan(focusedBeforeResize);
    // Retained offscreen workspace skipped every shell-resize rerender.
    expect(retainedCommits).toBe(retainedBeforeResize);
    expect(container.querySelector('[data-testid="ws-b-full"]')).not.toBeNull();

    // Switching focus to workspace B unfreezes it immediately to the settled 480px compact header.
    await act(async () => {
      root.render(<WorkspaceDeckFreezeHarness activeId="b" />);
    });
    expect(container.querySelector('[data-testid="ws-b-compact"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="ws-b-full"]')).toBeNull();
  });

  it("sizes leaf screens through ThemedStack screenLayout without unmounting or over-pinning sub-panes across resizes", async () => {
    function ThemedStackScreenLayoutBody({ route }: { route: "schedules" | "workspace" }) {
      const layout = useShellLayout();
      const leadingStyle = useMemo(
        () => ({ width: layout.leading.placement === "dock" ? layout.leading.width : 0 }),
        [layout.leading.placement, layout.leading.width],
      );
      const screenContent = useMemo(() => {
        if (route === "schedules") {
          return renderThemedStackScreenLayout({
            routeName: "schedules",
            nestedNavigatorScreens: THEMED_STACK_NESTED_SCREENS,
            content: (
              <View testID="themed-screen-root" style={THEMED_STACK_FILL_STYLE}>
                <EditingTextInput testID="themed-screen-draft" initialValue="schedules draft" />
              </View>
            ),
          });
        }
        return renderThemedStackScreenLayout({
          routeName: "h/[serverId]",
          nestedNavigatorScreens: THEMED_STACK_NESTED_SCREENS,
          content: renderThemedStackScreenLayout({
            routeName: "workspace/[workspaceId]/index",
            screenOwnedAppearance: THEMED_STACK_OWNED_APPEARANCE,
            content: (
              <View testID="themed-screen-root" style={THEMED_STACK_FILL_STYLE}>
                <EditingTextInput testID="themed-screen-draft" initialValue="workspace draft" />
                <View style={THEMED_STACK_SUBPANE_STYLE}>
                  <CenterSlot testID="nested-subpane-slot">
                    <View testID="nested-subpane-body" style={THEMED_STACK_FILL_STYLE} />
                  </CenterSlot>
                </View>
              </View>
            ),
          }),
        });
      }, [route]);

      return (
        <View style={THEMED_STACK_ROW_STYLE}>
          <RegionSlot geometry={layout.leading} testID="themed-leading-slot">
            <View style={leadingStyle} />
          </RegionSlot>
          <View style={THEMED_STACK_HOST_STYLE}>{screenContent}</View>
        </View>
      );
    }

    function ThemedStackScreenLayoutHarness({
      route,
      trailingOpen,
    }: {
      route: "schedules" | "workspace";
      trailingOpen: boolean;
    }) {
      const intent = useMemo(
        () =>
          makeIntent({
            leadingWantedDocked: true,
            leadingPreferredWidth: 320,
            trailingWantedOpen: trailingOpen,
            trailingPreferredWidth: 320,
          }),
        [trailingOpen],
      );
      return (
        <SafeAreaInsetsContext.Provider value={ZERO_SAFE_AREA_INSETS}>
          <ViewportProvider>
            <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
              <ThemedStackScreenLayoutBody route={route} />
            </ShellLayoutProvider>
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>
      );
    }

    await setBrowserViewport(1280, 800);
    await act(async () => {
      root.render(<ThemedStackScreenLayoutHarness route="workspace" trailingOpen={false} />);
    });

    const initialInput = container.querySelector<HTMLInputElement>(
      '[data-testid="themed-screen-draft"]',
    );
    const screenRoot = container.querySelector<HTMLElement>('[data-testid="themed-screen-root"]');
    const subpaneBody = container.querySelector<HTMLElement>('[data-testid="nested-subpane-body"]');
    expect(initialInput).not.toBeNull();
    expect(Math.round(screenRoot!.getBoundingClientRect().width)).toBe(960);
    expect(Math.round(subpaneBody!.getBoundingClientRect().width)).toBe(240);

    // 800px with leading docked -> screen settles to 480px; sub-pane stays 240px; DOM node preserved.
    await setBrowserViewport(800, 1280);
    await expect.poll(() => Math.round(screenRoot!.getBoundingClientRect().width)).toBe(480);
    expect(container.querySelector('[data-testid="themed-screen-draft"]')).toBe(initialInput);
    expect(Math.round(subpaneBody!.getBoundingClientRect().width)).toBe(240);

    // 800px with Explorer open -> leading yields to overlay, screen expands to 800px without remount.
    await act(async () => {
      root.render(<ThemedStackScreenLayoutHarness route="workspace" trailingOpen={true} />);
    });
    await expect.poll(() => Math.round(screenRoot!.getBoundingClientRect().width)).toBe(800);
    expect(container.querySelector('[data-testid="themed-screen-draft"]')).toBe(initialInput);
    expect(Math.round(subpaneBody!.getBoundingClientRect().width)).toBe(240);

    // Fold across 600px to 480px compact and unfold back to 1280px -> exact settled widths, same DOM node.
    await setBrowserViewport(480, 800);
    await expect.poll(() => Math.round(screenRoot!.getBoundingClientRect().width)).toBe(480);
    expect(container.querySelector('[data-testid="themed-screen-draft"]')).toBe(initialInput);

    await setBrowserViewport(1280, 800);
    await expect.poll(() => Math.round(screenRoot!.getBoundingClientRect().width)).toBe(960);
    expect(container.querySelector('[data-testid="themed-screen-draft"]')).toBe(initialInput);

    // Non-workspace leaf screen (schedules) also tracks settled widths without unmounting across resizes.
    await act(async () => {
      root.render(<ThemedStackScreenLayoutHarness route="schedules" trailingOpen={false} />);
    });
    const schedulesInput = container.querySelector<HTMLInputElement>(
      '[data-testid="themed-screen-draft"]',
    );
    const schedulesRoot = container.querySelector<HTMLElement>(
      '[data-testid="themed-screen-root"]',
    );
    expect(schedulesInput?.value).toBe("schedules draft");
    expect(Math.round(schedulesRoot!.getBoundingClientRect().width)).toBe(960);

    await setBrowserViewport(480, 800);
    await expect.poll(() => Math.round(schedulesRoot!.getBoundingClientRect().width)).toBe(480);
    expect(container.querySelector('[data-testid="themed-screen-draft"]')).toBe(schedulesInput);
  });
});

describe("ShellLayout subscription isolation (R2 + R3)", () => {
  it("does not re-render useIsLeadingDocked consumers on overlay <-> hidden while useGetLeadingPresentation stays current", async () => {
    await setBrowserViewport(1280, 800);

    let dockConsumerRenders = 0;
    let latestDocked = false;
    let latestGetter: (() => string) | null = null;

    const MemoDockConsumer = React.memo(function MemoDockConsumer() {
      dockConsumerRenders += 1;
      latestDocked = useIsLeadingDocked();
      latestGetter = useGetLeadingPresentation();
      return <Text testID="dock-state">{latestDocked ? "dock" : "non-dock"}</Text>;
    });

    function Harness({
      chromeEnabled,
      leadingWantedDocked,
    }: {
      chromeEnabled: boolean;
      leadingWantedDocked: boolean;
    }) {
      const intent = useMemo(
        () =>
          makeIntent({
            chromeEnabled,
            leadingWantedDocked,
            activeOverlay: chromeEnabled && !leadingWantedDocked ? "leading" : "none",
          }),
        [chromeEnabled, leadingWantedDocked],
      );
      const children = useMemo(() => <MemoDockConsumer />, []);
      return (
        <ViewportProvider>
          <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
            {children}
          </ShellLayoutProvider>
        </ViewportProvider>
      );
    }

    await act(async () => {
      root.render(<Harness chromeEnabled leadingWantedDocked={false} />);
    });
    expect(dockConsumerRenders).toBe(1);
    expect(latestDocked).toBe(false);
    expect(latestGetter!()).toBe("overlay");

    // overlay -> hidden: boolean docked remains false -> 0 re-renders, imperative getter updates.
    await act(async () => {
      root.render(<Harness chromeEnabled={false} leadingWantedDocked={false} />);
    });
    expect(dockConsumerRenders).toBe(1);
    expect(latestGetter!()).toBe("hidden");

    // hidden -> overlay: boolean docked remains false -> 0 re-renders, imperative getter updates.
    await act(async () => {
      root.render(<Harness chromeEnabled leadingWantedDocked={false} />);
    });
    expect(dockConsumerRenders).toBe(1);
    expect(latestGetter!()).toBe("overlay");

    // overlay -> dock: boolean docked flips false -> true -> 1 re-render.
    await act(async () => {
      root.render(<Harness chromeEnabled leadingWantedDocked />);
    });
    expect(dockConsumerRenders).toBe(2);
    expect(latestDocked).toBe(true);
    expect(latestGetter!()).toBe("dock");

    // dock -> overlay: boolean docked flips true -> false -> 1 re-render.
    await act(async () => {
      root.render(<Harness chromeEnabled leadingWantedDocked={false} />);
    });
    expect(dockConsumerRenders).toBe(3);
    expect(latestDocked).toBe(false);
    expect(latestGetter!()).toBe("overlay");
  });

  it("does not re-render useWorkspaceRowPress consumers on overlay <-> hidden transitions while re-rendering on dock <-> overlay", async () => {
    await setBrowserViewport(1280, 800);

    let rowRenderCount = 0;
    let latestDelayPressIn: number | undefined;
    let navigated = 0;
    let latestPress: ReturnType<typeof useWorkspaceRowPress> | null = null;

    const MemoRowConsumer = React.memo(function MemoRowConsumer() {
      rowRenderCount += 1;
      const press = useWorkspaceRowPress({
        onPress: () => {
          navigated += 1;
        },
        selected: false,
      });
      latestDelayPressIn = press.delayPressIn;
      latestPress = press;
      return <View testID="row-press-probe">{press.feedback}</View>;
    });

    function Harness({
      chromeEnabled,
      leadingWantedDocked,
    }: {
      chromeEnabled: boolean;
      leadingWantedDocked: boolean;
    }) {
      const intent = useMemo(
        () =>
          makeIntent({
            chromeEnabled,
            leadingWantedDocked,
            activeOverlay: chromeEnabled && !leadingWantedDocked ? "leading" : "none",
          }),
        [chromeEnabled, leadingWantedDocked],
      );
      const children = useMemo(() => <MemoRowConsumer />, []);
      return (
        <ViewportProvider>
          <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
            {children}
          </ShellLayoutProvider>
        </ViewportProvider>
      );
    }

    await act(async () => {
      root.render(<Harness chromeEnabled leadingWantedDocked={false} />);
    });
    expect(rowRenderCount).toBe(1);
    expect(latestDelayPressIn).toBeUndefined();

    // overlay -> hidden: docked stays false, so the row must not re-render.
    await act(async () => {
      root.render(<Harness chromeEnabled={false} leadingWantedDocked={false} />);
    });
    expect(rowRenderCount).toBe(1);

    // Calling handlePress on hidden native/web behavior reads current "hidden" presentation imperatively:
    // mouse press-down must not open a hidden sidebar.
    const fakeMouseEvent = {
      nativeEvent: { button: 0 },
    } as unknown as Parameters<NonNullable<typeof latestPress>["onPressIn"]>[0];
    expect(latestPress!.onPressIn(fakeMouseEvent)).toBe(false);
    expect(navigated).toBe(0);

    // hidden -> overlay: still not docked, so still 0 extra renders.
    await act(async () => {
      root.render(<Harness chromeEnabled leadingWantedDocked={false} />);
    });
    expect(rowRenderCount).toBe(1);

    // overlay -> dock: docked flips false -> true, so the row re-renders once with delayPressIn=0.
    await act(async () => {
      root.render(<Harness chromeEnabled leadingWantedDocked />);
    });
    expect(rowRenderCount).toBe(2);
    expect(latestDelayPressIn).toBe(0);
    expect(latestPress!.onPressIn(fakeMouseEvent)).toBe(true);
    expect(navigated).toBe(1);
  });

  it("does not re-render structural useShellLayout consumers when effectiveOverlay toggles", async () => {
    await setBrowserViewport(480, 800);

    let structuralRenderCount = 0;
    let overlayRenderCount = 0;
    const observedOverlays: string[] = [];

    const MemoStructuralConsumer = React.memo(function MemoStructuralConsumer() {
      structuralRenderCount += 1;
      const layout = useShellLayout();
      return <Text testID="structural-placement">{layout.leading.placement}</Text>;
    });

    const MemoOverlayConsumer = React.memo(function MemoOverlayConsumer() {
      overlayRenderCount += 1;
      const overlay = useEffectiveOverlay();
      observedOverlays.push(overlay);
      return <Text testID="overlay-target">{overlay}</Text>;
    });

    function Harness({ activeOverlay }: { activeOverlay: ShellIntent["activeOverlay"] }) {
      const intent = useMemo(
        () =>
          makeIntent({
            leadingWantedDocked: false,
            activeOverlay,
          }),
        [activeOverlay],
      );
      const children = useMemo(
        () => (
          <>
            <MemoStructuralConsumer />
            <MemoOverlayConsumer />
          </>
        ),
        [],
      );
      return (
        <ViewportProvider>
          <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
            {children}
          </ShellLayoutProvider>
        </ViewportProvider>
      );
    }

    await act(async () => {
      root.render(<Harness activeOverlay="none" />);
    });
    expect(structuralRenderCount).toBe(1);
    expect(overlayRenderCount).toBe(1);

    await act(async () => {
      root.render(<Harness activeOverlay="leading" />);
    });
    expect(observedOverlays).toEqual(["none", "leading"]);
    expect(overlayRenderCount).toBe(2);
    expect(structuralRenderCount).toBe(1);

    await act(async () => {
      root.render(<Harness activeOverlay="none" />);
    });
    expect(observedOverlays).toEqual(["none", "leading", "none"]);
    expect(overlayRenderCount).toBe(3);
    expect(structuralRenderCount).toBe(1);
  });
});
