import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useMemo, type ReactNode } from "react";
import { Dimensions, Text } from "react-native";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { FloatingHeaderLayout } from "@/components/floating-header";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { ToastProvider } from "@/contexts/toast-context";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
} from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { KeyboardRawHeightProvider, type KeyboardRawHeightState } from "@/keyboard/shift";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import type { WorkspaceCompactHeaderTabs } from "@/screens/workspace/adaptive-workspace-chrome";
import type { OverflowableHeaderAction } from "@/screens/workspace/compact-workspace-header";
import { WorkspaceCenterHeader } from "@/screens/workspace/shell/workspace-center";
import { useKeyedSheetOpenState } from "@/screens/workspace/workspace-header-menu";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { VerticalBarSlotHost, type WindowLayout } from "@/window-layout";
import { WindowLayoutContext } from "@/window-layout/context";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import type { WorkspaceHeaderFields } from "./header-fields";
import { WorkspaceCompactHeader } from ".";

void i18n;
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const WORKSPACE = workspaceRef("srv-header", "ws-header");
const NEXT_WORKSPACE = workspaceRef("srv-header", "ws-next");
let headerRenders = 0;
const FIELDS: WorkspaceHeaderFields = {
  isLoading: false,
  // The header reads its title on every render, so this counts the header's own renders.
  get title() {
    headerRenders++;
    return "Fix login";
  },
  subtitle: "Project",
  isSubtitleDistinct: true,
  isGitCheckout: false,
  currentBranchName: null,
};
const PANE_TABS: WorkspaceCompactHeaderTabs = {
  tabs: [{ key: "draft-1", tabId: "draft-1", kind: "draft", target: draftTarget() }],
  activeTabKey: "draft-1",
  actions: { closeAbove: noop, closeBelow: noop, closeOthers: noop },
};
const NO_TERMINAL_IDS: string[] = [];
const PHONE = { width: 390, height: 844 };
const WIDE = { width: 1280, height: 800 };

/** A window with a trailing bar. Its bounds have to match the viewport, or it reads as stale. */
function windowWithBar(size: typeof PHONE): WindowLayout {
  return {
    bounds: { x: 0, y: 0, ...size },
    verticalBarEdge: "trailing",
    verticalBar: { x: 20, y: 20, width: 44, height: 400 },
    divisions: [],
  };
}
const PHONE_WINDOW = windowWithBar(PHONE);
const WIDE_WINDOW = windowWithBar(WIDE);

function draftTarget() {
  return { kind: "draft" as const, draftId: "draft-1" };
}

function noop() {}

const queryClient = new QueryClient();
const core = createCoreRegistries();
const models = new Map(
  [WORKSPACE, NEXT_WORKSPACE].map((ref) => [ref, createTestWorkspaceScreenModel(ref)]),
);
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const initialPanel = usePanelStore.getState();
const initialSessions = useSessionStore.getState();

// Panel presentation only hides window actions on a phone-sized window.
beforeEach(() => setViewport(PHONE));

async function setViewport({ width, height }: typeof PHONE) {
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window")).toMatchObject({ width, height });
}

afterEach(async () => {
  await act(async () => root.render(null));
  queryClient.clear();
  usePanelStore.setState(initialPanel, true);
  useSessionStore.setState(initialSessions, true);
});

const TOUCH_SOURCE = createNativePointerCapabilitiesSource();
const CLOSED_KB: KeyboardRawHeightState = { target: 0, reserved: 0 };

function WindowHost({
  layout,
  workspace,
  children,
}: {
  layout: WindowLayout;
  workspace: WorkspaceRef;
  children: ReactNode;
}) {
  return (
    <PortalProvider>
      <WindowLayoutContext.Provider value={layout}>
        <VerticalBarSlotHost />
        <Workspace workspace={workspace}>{children}</Workspace>
      </WindowLayoutContext.Provider>
    </PortalProvider>
  );
}

/** Mirrors the app: the window action host sits above the workspace providers. */
function App({
  layout,
  workspace,
  keyboard = CLOSED_KB,
  children,
}: {
  layout: WindowLayout;
  workspace: WorkspaceRef;
  keyboard?: KeyboardRawHeightState;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <CoreRegistriesProvider registries={core}>
        <PointerCapabilitiesProvider value={TOUCH_SOURCE}>
          <KeyboardRawHeightProvider value={keyboard}>
            <ToastProvider>
              <WindowHost layout={layout} workspace={workspace}>
                {children}
              </WindowHost>
            </ToastProvider>
          </KeyboardRawHeightProvider>
        </PointerCapabilitiesProvider>
      </CoreRegistriesProvider>
    </QueryClientProvider>
  );
}

function Workspace({ workspace, children }: { workspace: WorkspaceRef; children: ReactNode }) {
  return (
    <WorkspaceProvider workspace={workspace}>
      <WorkspaceScreenModelProvider model={models.get(workspace)!}>
        {children}
      </WorkspaceScreenModelProvider>
    </WorkspaceProvider>
  );
}

async function renderHeader({
  isFocused = true,
  headerVariant = "compact" as "compact" | "full",
  paneTabs = null as WorkspaceCompactHeaderTabs | null,
  explorerAction = null as OverflowableHeaderAction | null,
  layout = PHONE_WINDOW,
  keyboard = CLOSED_KB,
  workspace = WORKSPACE,
} = {}) {
  ensurePanelsRegistered();
  await act(async () =>
    root.render(
      <App layout={layout} workspace={workspace} keyboard={keyboard}>
        <WorkspaceCompactHeader
          headerVariant={headerVariant}
          isFocused={isFocused}
          fields={FIELDS}
          paneTabs={paneTabs}
          liveTerminalIds={NO_TERMINAL_IDS}
          explorerAction={explorerAction}
          inDesktopTitlebar={false}
          showWorkspaceSetup={false}
          onOpenSetupTab={noop}
          onReloadAgent={noop}
        />
      </App>,
    ),
  );
}

type PanelCommand = "showMobileAgent" | "showMobileAgentList" | "showMobileFileExplorer";

async function showPanel(command: PanelCommand) {
  await act(async () => usePanelStore.getState()[command]());
}

const EXPLORER_ACTION: OverflowableHeaderAction = {
  trigger: (
    <ToolbarButton label="Explorer" onPress={noop} testID="workspace-explorer-toggle">
      <Text>E</Text>
    </ToolbarButton>
  ),
  overflowMenuItem: (
    <DropdownMenuItem testID="workspace-bar-overflow-explorer" onSelect={noop}>
      Open Explorer
    </DropdownMenuItem>
  ),
};
const WIDE_MAIN_HEADER = <Text testID="wide-main">W</Text>;

function bottomTriggerOrder() {
  const bottom = container.querySelector('[data-testid="vertical-bar-bottom-groups"]')!;
  return Array.from(
    bottom.querySelectorAll(
      '[data-testid="workspace-tab-switcher-trigger"], [data-testid="workspace-explorer-toggle"], [data-testid="workspace-header-menu-trigger"]',
    ),
  ).map((el) => el.getAttribute("data-testid"));
}

it("draws the tab switcher in the vertical bar slot with ⋯ last, outside the workspace providers", async () => {
  await showPanel("showMobileAgent");
  await renderHeader({ paneTabs: PANE_TABS, explorerAction: EXPLORER_ACTION });

  const bar = page.getByTestId("vertical-bar-slot");
  await expect.element(bar.getByTestId("workspace-tab-switcher-trigger")).toBeVisible();
  await expect.element(bar.getByTestId("vertical-bar-navigation")).toBeVisible();
  expect(bottomTriggerOrder()).toEqual([
    "workspace-tab-switcher-trigger",
    "workspace-explorer-toggle",
    "workspace-header-menu-trigger",
  ]);
});

it("mounts unfolded landscape actions capsule at bottom without navigation and with desktop ⋯ last", async () => {
  await setViewport(WIDE);
  await showPanel("showMobileAgent");
  await renderHeader({
    headerVariant: "full",
    paneTabs: PANE_TABS,
    explorerAction: EXPLORER_ACTION,
    layout: WIDE_WINDOW,
  });

  expect(container.querySelector('[data-testid="vertical-bar-navigation"]')).toBeNull();
  expect(bottomTriggerOrder()).toEqual([
    "workspace-explorer-toggle",
    "workspace-header-menu-trigger",
  ]);
});

it("moves overflowed triggers into the workspace More menu when vertical bar height is tight", async () => {
  await setViewport(WIDE);
  await showPanel("showMobileAgent");
  const tightWideBar: WindowLayout = {
    bounds: { x: 0, y: 0, ...WIDE },
    verticalBarEdge: "trailing",
    verticalBar: { x: 1200, y: 124, width: 44, height: 400 },
    divisions: [],
  };
  await renderHeader({
    headerVariant: "full",
    paneTabs: PANE_TABS,
    layout: tightWideBar,
    keyboard: { target: 600, reserved: 600 },
    explorerAction: EXPLORER_ACTION,
  });

  expect(container.querySelector('[data-testid="workspace-explorer-toggle"]')).toBeNull();
  await act(async () => page.getByTestId("workspace-header-menu-trigger").click());
  await expect.element(page.getByTestId("workspace-bar-overflow-explorer")).toBeVisible();
});

function StableHeaderHarness({
  compact,
  headerVariant,
}: {
  compact: boolean;
  headerVariant: "compact" | "full";
}) {
  const compactHeader = useMemo(
    () => (
      <WorkspaceCompactHeader
        headerVariant={headerVariant}
        isFocused
        fields={FIELDS}
        paneTabs={PANE_TABS}
        liveTerminalIds={NO_TERMINAL_IDS}
        explorerAction={null}
        inDesktopTitlebar={false}
        showWorkspaceSetup={false}
        onOpenSetupTab={noop}
        onReloadAgent={noop}
      />
    ),
    [headerVariant],
  );
  const header = useMemo(
    () => (
      <WorkspaceCenterHeader
        hideCompactHeader={false}
        compactHeader={compactHeader}
        mainHeader={headerVariant === "full" ? WIDE_MAIN_HEADER : null}
        tabs={null}
      />
    ),
    [compactHeader, headerVariant],
  );
  return (
    <FloatingHeaderLayout floating={compact} headerHeight={70} header={header}>
      {() => <Text>Body</Text>}
    </FloatingHeaderLayout>
  );
}

it("keeps one stable WorkspaceCompactHeader root across compact <-> wide flips, preserving visible anchored state in compact variant and closing cleanly when unfolding to full header", async () => {
  ensurePanelsRegistered();
  await showPanel("showMobileAgent");
  const NARROW_WIDE = { width: 680, height: 800 };
  const NARROW_WIDE_WINDOW = windowWithBar(NARROW_WIDE);
  const renderStable = (
    compact: boolean,
    headerVariant: "compact" | "full",
    layout: WindowLayout,
  ) =>
    act(async () =>
      root.render(
        <App layout={layout} workspace={WORKSPACE}>
          <StableHeaderHarness compact={compact} headerVariant={headerVariant} />
        </App>,
      ),
    );

  // 1. Crossing floating: true -> false while headerVariant stays "compact" preserves both the
  // trigger anchor DOM node and a visible, selectable open switcher.
  await setViewport(NARROW_WIDE);
  await renderStable(true, "compact", NARROW_WIDE_WINDOW);
  const trigger = page.getByTestId("workspace-tab-switcher-trigger");
  const mountedTrigger = trigger.element() as HTMLElement;
  await act(async () => mountedTrigger.click());
  const newAgent = page.getByTestId("workspace-tab-switcher-new-agent");
  await expect.element(newAgent).toBeVisible();

  await renderStable(false, "compact", NARROW_WIDE_WINDOW);
  expect(trigger.element()).toBe(mountedTrigger);
  expect(mountedTrigger.getBoundingClientRect().width).toBeGreaterThan(0);
  await expect.element(newAgent).toBeVisible();

  // 2. Unfolding to a full header (where WorkspaceTabs replaces the switcher trigger) closes the
  // open switcher cleanly instead of leaving an unanchored opacity-0 popover, without remounting.
  await setViewport(WIDE);
  await renderStable(false, "full", WIDE_WINDOW);
  await expect.element(page.getByTestId("wide-main")).toBeVisible();
  await expect.element(newAgent).not.toBeInTheDocument();

  // Folding back to compact keeps the switcher cleanly closed rather than popping back open.
  await setViewport(PHONE);
  await renderStable(true, "compact", PHONE_WINDOW);
  await expect.element(newAgent).not.toBeInTheDocument();
});

it("updates window actions on panel changes without rendering the header", async () => {
  const menu = page.getByTestId("workspace-header-menu-trigger");
  await showPanel("showMobileAgent");
  await renderHeader({ headerVariant: "full" });
  await expect.element(menu).toBeVisible();
  const rendersBeforePanelChanges = headerRenders;
  await showPanel("showMobileAgentList");
  await expect.element(menu).not.toBeVisible();
  await showPanel("showMobileAgent");
  await expect.element(menu).toBeVisible();
  await showPanel("showMobileFileExplorer");
  await expect.element(menu).not.toBeVisible();
  expect(headerRenders).toBe(rendersBeforePanelChanges);

  // A wide window draws the actions whichever panel the phone layout last had open.
  await setViewport(WIDE);
  await renderHeader({ headerVariant: "full", layout: WIDE_WINDOW });
  await expect.element(menu).toBeVisible();
  const rendersBeforeFocusChange = headerRenders;
  await renderHeader({ headerVariant: "full", layout: WIDE_WINDOW, isFocused: false });
  await expect.element(menu).not.toBeVisible();
  // The counter moves when the header does render, so the equality above measured something.
  expect(headerRenders).toBeGreaterThan(rendersBeforeFocusChange);
});

it("keeps its tab switcher mounted and closed when rebound to another workspace", async () => {
  // A wide window opens the switcher as a popover, which needs no sheet host.
  await setViewport(WIDE);
  await showPanel("showMobileAgent");
  await renderHeader({ paneTabs: PANE_TABS, layout: WIDE_WINDOW });
  const switcherAction = page.getByTestId("workspace-tab-switcher-new-agent");
  // The harness has no app layout, so the header overlaps the window bar: click the node.
  const trigger = page.getByTestId("workspace-tab-switcher-trigger");
  await act(async () => (trigger.element() as HTMLElement).click());
  await expect.element(switcherAction).toBeInTheDocument();

  const mounted = trigger.element();

  await renderHeader({ paneTabs: PANE_TABS, layout: WIDE_WINDOW, workspace: NEXT_WORKSPACE });
  await expect.element(switcherAction).not.toBeInTheDocument();
  expect(trigger.element()).toBe(mounted);
});

it("keeps its menu button mounted and closed when rebound to another workspace", async () => {
  await showPanel("showMobileAgent");
  await renderHeader({ paneTabs: PANE_TABS });
  const menu = page.getByTestId("workspace-header-menu-trigger");
  await act(async () => menu.click());
  await expect.element(menu).toHaveAttribute("aria-expanded", "true");

  const mounted = menu.element();

  await renderHeader({ paneTabs: PANE_TABS, workspace: NEXT_WORKSPACE });
  await expect.element(menu).toHaveAttribute("aria-expanded", "false");
  expect(menu.element()).toBe(mounted);
});

it("keeps tab switcher and mobile menu content unmounted while closed across workspace switches, preserving the closed scripts attention dot and single-pass switch renders", async () => {
  await showPanel("showMobileAgent");

  let switcherOptionMapCalls = 0;
  const makeTrackedPaneTabs = (draftId: string): WorkspaceCompactHeaderTabs => {
    const tabs: WorkspaceCompactHeaderTabs["tabs"] = [
      {
        key: draftId,
        tabId: draftId,
        kind: "draft",
        target: { kind: "draft", draftId },
      },
    ];
    // `MobileWorkspaceTabSwitcher` maps `tabs` into Combobox options on mount; the closed trigger
    // only reads `tabs.length`. Wrapping `.map` (non-enumerable) avoids React dev prop-diffing.
    const originalMap = tabs.map.bind(tabs);
    Object.defineProperty(tabs, "map", {
      value: (...args: Parameters<typeof tabs.map>) => {
        switcherOptionMapCalls += 1;
        return originalMap(...args);
      },
    });
    return {
      tabs,
      activeTabKey: draftId,
      actions: { closeAbove: noop, closeBelow: noop, closeOthers: noop },
    };
  };

  const modelA = models.get(WORKSPACE)!;
  const modelB = models.get(NEXT_WORKSPACE)!;
  let activeScriptSubscriptionsA = 0;
  const originalSubscribeA = modelA.scripts.subscribe.bind(modelA.scripts);
  const subscribeSpyA = vi.spyOn(modelA.scripts, "subscribe").mockImplementation((listener) => {
    activeScriptSubscriptionsA += 1;
    const unsubscribe = originalSubscribeA(listener);
    return () => {
      activeScriptSubscriptionsA -= 1;
      unsubscribe();
    };
  });
  const subscribeSpyB = vi.spyOn(modelB.scripts, "subscribe");

  try {
    // Seed an unhealthy running service on WORKSPACE so the closed trigger must show the dot.
    act(() => {
      useSessionStore.setState((state) => ({
        ...state,
        sessions: {
          ...state.sessions,
          [WORKSPACE.serverId]: {
            ...state.sessions[WORKSPACE.serverId],
            workspaces: new Map([
              [
                WORKSPACE.workspaceId,
                {
                  id: WORKSPACE.workspaceId,
                  name: "Fix login",
                  workspaceDirectory: "/tmp/ws-header",
                  scripts: [
                    {
                      scriptName: "api",
                      command: "npm run api",
                      type: "service",
                      lifecycle: "running",
                      health: "unhealthy",
                      port: 3000,
                      terminalId: null,
                      exitCode: null,
                      tunnel: null,
                    },
                  ],
                },
              ],
              [
                NEXT_WORKSPACE.workspaceId,
                {
                  id: NEXT_WORKSPACE.workspaceId,
                  name: "Next workspace",
                  workspaceDirectory: "/tmp/ws-next",
                  scripts: [],
                },
              ],
            ]),
          } as never,
        },
      }));
    });

    const tabsA = makeTrackedPaneTabs("draft-a");
    const tabsB = makeTrackedPaneTabs("draft-b");

    await renderHeader({ paneTabs: tabsA, workspace: WORKSPACE });

    // Attention dot must render while closed without mounting menu hooks or Combobox.
    await expect.element(page.getByTestId("workspace-header-menu-attention")).toBeVisible();
    expect(switcherOptionMapCalls).toBe(0);
    expect(subscribeSpyA).not.toHaveBeenCalled();
    expect(
      queryClient.getQueryCache().findAll({ queryKey: ["daemon-config", WORKSPACE.serverId] }),
    ).toHaveLength(0);
    expect(
      queryClient.getQueryCache().findAll({ queryKey: ["tunnel-providers", WORKSPACE.serverId] }),
    ).toHaveLength(0);

    // Switching workspaces while both sheets are closed must not mount Combobox or menu hooks,
    // and must render WorkspaceCompactHeader only once (no render-phase useKeyedState retry).
    const rendersBeforeSwitch = headerRenders;
    await renderHeader({ paneTabs: tabsB, workspace: NEXT_WORKSPACE });
    expect(headerRenders - rendersBeforeSwitch).toBe(1);
    expect(container.querySelector('[data-testid="workspace-header-menu-attention"]')).toBeNull();
    expect(switcherOptionMapCalls).toBe(0);
    expect(subscribeSpyB).not.toHaveBeenCalled();
    expect(
      queryClient.getQueryCache().findAll({ queryKey: ["daemon-config", WORKSPACE.serverId] }),
    ).toHaveLength(0);

    // Opening the menu on WORKSPACE mounts its full content (including scripts row & workspace actions).
    await setViewport(WIDE);
    await renderHeader({ paneTabs: tabsA, workspace: WORKSPACE, layout: WIDE_WINDOW });
    expect(switcherOptionMapCalls).toBe(0);
    expect(subscribeSpyA).not.toHaveBeenCalled();

    const menuTrigger = page.getByTestId("workspace-header-menu-trigger");
    await act(async () => (menuTrigger.element() as HTMLElement).click());
    await expect.element(page.getByTestId("workspace-header-menu")).toBeVisible();
    await expect.element(page.getByTestId("workspace-header-scripts")).toBeVisible();
    await expect.element(page.getByTestId("workspace-header-copy-path")).toBeVisible();
    expect(subscribeSpyA).toHaveBeenCalled();
    expect(activeScriptSubscriptionsA).toBeGreaterThan(0);

    // Dismissing the menu on the same workspace unmounts its content and detaches script observers.
    await act(async () => (menuTrigger.element() as HTMLElement).click());
    await expect.element(page.getByTestId("workspace-header-menu")).not.toBeInTheDocument();
    await expect.poll(() => activeScriptSubscriptionsA).toBe(0);

    // Opening the tab switcher mounts Combobox and renders its actions.
    const tabTrigger = page.getByTestId("workspace-tab-switcher-trigger");
    await act(async () => (tabTrigger.element() as HTMLElement).click());
    await expect.element(page.getByTestId("workspace-tab-switcher-new-agent")).toBeVisible();
    expect(switcherOptionMapCalls).toBeGreaterThan(0);

    // Dismissing the tab switcher on the same workspace unmounts Combobox so tab updates stop
    // mapping options even without leaving the workspace.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await expect
      .element(page.getByTestId("workspace-tab-switcher-new-agent"))
      .not.toBeInTheDocument();
    const mapCallsAfterSameWorkspaceClose = switcherOptionMapCalls;
    const tabsA2 = makeTrackedPaneTabs("draft-a-2");
    await renderHeader({ paneTabs: tabsA2, workspace: WORKSPACE, layout: WIDE_WINDOW });
    expect(switcherOptionMapCalls).toBe(mapCallsAfterSameWorkspaceClose);

    // Reopening and switching to NEXT_WORKSPACE also unmounts cleanly.
    await act(async () => (tabTrigger.element() as HTMLElement).click());
    await expect.element(page.getByTestId("workspace-tab-switcher-new-agent")).toBeVisible();
    const mapCallsBeforeSecondSwitch = switcherOptionMapCalls;
    const subscribesBeforeSecondSwitch = subscribeSpyB.mock.calls.length;
    await renderHeader({ paneTabs: tabsB, workspace: NEXT_WORKSPACE, layout: WIDE_WINDOW });
    await expect
      .element(page.getByTestId("workspace-tab-switcher-new-agent"))
      .not.toBeInTheDocument();
    expect(switcherOptionMapCalls).toBe(mapCallsBeforeSecondSwitch);
    expect(subscribeSpyB.mock.calls.length).toBe(subscribesBeforeSecondSwitch);
  } finally {
    subscribeSpyA.mockRestore();
    subscribeSpyB.mockRestore();
  }
});

it("unmounts keyed sheet state when sheet-initiated dismissal batches close and release together", async () => {
  let latest: ReturnType<typeof useKeyedSheetOpenState> | null = null;
  function Probe({ stateKey }: { stateKey: string }) {
    latest = useKeyedSheetOpenState(stateKey);
    return null;
  }

  await act(async () => root.render(<Probe stateKey="ws-1" />));
  expect(latest).toMatchObject({ open: false, mounted: false });

  await act(async () => latest!.setOpen(true));
  expect(latest).toMatchObject({ open: true, mounted: true });

  // Simulate native swipe-down dismissal: handleSheetDismiss calls onClose then onDismissed in one batch.
  await act(async () => {
    latest!.setOpen(false);
    latest!.release();
  });
  expect(latest).toMatchObject({ open: false, mounted: false });

  // A stale release arriving after an immediate reopen must keep the open sheet mounted.
  await act(async () => {
    latest!.setOpen(true);
    latest!.release();
  });
  expect(latest).toMatchObject({ open: true, mounted: true });
});
