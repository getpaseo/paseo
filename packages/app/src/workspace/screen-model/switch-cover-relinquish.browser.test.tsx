import { setPanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, {
  act,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { CoreActionsProvider } from "@/core-actions";
import { DragProvider } from "@/dnd";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { SettledPanelContext, createSettledPanelStore } from "@/mobile-panels/settled-panel";
import {
  useWorkspaceSwitchControllerForTest,
  useWorkspaceSwitchDestination,
  WorkspaceSwitchDeck,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { WorkspaceTabs } from "@/screens/workspace/tabs";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { ShellLayoutProvider, useCenterChromeLayout } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import {
  collectAllTabs,
  DEFAULT_PANE_ID,
  findPaneById,
  FOCUSED_PANE_PLACEMENT,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import {
  WorkspaceProvider,
  WorkspaceScreenModelProvider,
  useWorkspaceRef,
  useWorkspaceScreenModel,
} from "@/workspace/context";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { useWorkspaceScreenModels } from "@/workspace/screen-model";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE_A = workspaceRef("srv-switch", "ws-a");
const WORKSPACE_B = workspaceRef("srv-switch", "ws-b");
const NOOP = () => {};
const SWITCH_OVERRIDES = {
  prepare: () => () => {},
  navigate: () => {},
};
const TEST_LAUNCHER: NewTabLauncher = {
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  launch: NOOP,
};
const SHELL_INTENT: ShellIntent = {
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
};
const PANE_CONTAINER_STYLE = { width: 800, padding: 8 } as const;
const ACTION_ROW_STYLE = { flexDirection: "row", gap: 8, paddingVertical: 4 } as const;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function resetLayoutStore() {
  useWorkspaceLayoutStore.setState({
    layoutMode: "split-panes",
    layoutByWorkspace: {},
    sheetsByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
    focusRestorationByWorkspace: {},
  });
}

function seedWorkspaceTabs() {
  const store = useWorkspaceLayoutStore.getState();
  for (const [workspace, files] of [
    [WORKSPACE_A, ["a-1.ts", "a-2.ts"]],
    [WORKSPACE_B, ["b-1.ts", "b-2.ts"]],
  ] as const) {
    for (const file of files) {
      store.openTab({
        workspaceKey: workspace.key,
        target: { kind: "file", path: file },
        intent: "new",
        placement: FOCUSED_PANE_PLACEMENT,
      });
    }
  }
}

beforeEach(() => {
  ensurePanelsRegistered();
  resetLayoutStore();
  seedWorkspaceTabs();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  resetLayoutStore();
});

function ShellTestProviders({
  settledStore,
  children,
}: {
  settledStore: ReturnType<typeof createSettledPanelStore>;
  children: ReactNode;
}) {
  return (
    <PortalProvider>
      <DragProvider>
        <ViewportProvider>
          <ShellLayoutProvider intent={SHELL_INTENT} reconcileOverlayStore={false}>
            <NewTabLauncherProvider value={TEST_LAUNCHER}>
              <SettledPanelContext.Provider value={settledStore}>
                <WorkspaceSwitchProvider bindNavigation={false} overrides={SWITCH_OVERRIDES}>
                  {children}
                </WorkspaceSwitchProvider>
              </SettledPanelContext.Provider>
            </NewTabLauncherProvider>
          </ShellLayoutProvider>
        </ViewportProvider>
      </DragProvider>
    </PortalProvider>
  );
}

function TestProviders({
  queryClient,
  settledStore,
  children,
}: {
  queryClient: QueryClient;
  settledStore: ReturnType<typeof createSettledPanelStore>;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CoreActionsProvider>
          <ToastProvider>
            <ShellTestProviders settledStore={settledStore}>{children}</ShellTestProviders>
          </ToastProvider>
        </CoreActionsProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

function WorkspaceTabRail({ label, isActive }: { label: string; isActive: boolean }) {
  const workspace = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const centerChrome = useCenterChromeLayout();
  const layout = useWorkspaceLayoutStore((state) => state.layoutByWorkspace[workspace.key] ?? null);

  const destination = useWorkspaceSwitchDestination(
    workspace.serverId,
    workspace.workspaceId,
    isActive,
  );
  useLayoutEffect(() => {
    if (!destination) return;
    destination.laidOut();
    destination.present({ kind: "waiting", reason: "local" });
  }, [destination]);

  const uiTabs = useMemo(() => (layout ? collectAllTabs(layout.root) : []), [layout]);
  const pane = useMemo(
    () => (layout ? findPaneById(layout.root, DEFAULT_PANE_ID) : null),
    [layout],
  );
  const paneState = useMemo(
    () => (pane ? deriveWorkspacePaneState({ pane, tabs: uiTabs }) : null),
    [pane, uiTabs],
  );
  const tabs = useMemo(() => (paneState?.tabs ?? []).map((tab) => tab.descriptor), [paneState]);

  const firstTabId = tabs[0]?.tabId ?? null;
  const handleSelectFirstTab = useCallback(() => {
    if (firstTabId) {
      commands.tabs.selectInPane(DEFAULT_PANE_ID, firstTabId);
    }
  }, [commands, firstTabId]);
  const handleNewTab = useCallback(() => {
    commands.tabs.openNewTab({ paneId: DEFAULT_PANE_ID });
  }, [commands]);

  return (
    <View role="region" aria-label={label} style={PANE_CONTAINER_STYLE}>
      <WorkspaceTabs
        paneId={DEFAULT_PANE_ID}
        isFocused={isActive}
        tabs={tabs}
        activeTabId={paneState?.activeTabId ?? null}
        focusModeEnabled={false}
        availableWidth={centerChrome.tabRailWidth}
      />
      <View style={ACTION_ROW_STYLE}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`New tab in ${label}`}
          onPress={handleNewTab}
        >
          <Text>New tab</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Select first tab in ${label}`}
          onPress={handleSelectFirstTab}
        >
          <Text>Select first</Text>
        </Pressable>
      </View>
    </View>
  );
}

function RetainedDeckView({
  settledStore,
}: {
  settledStore: ReturnType<typeof createSettledPanelStore>;
}) {
  const [active, setActive] = useState<WorkspaceRef>(WORKSPACE_B);
  const models = useWorkspaceScreenModels(active);
  const controller = useWorkspaceSwitchControllerForTest();
  const switchRevisionRef = useRef(0);

  const switchTo = useCallback(
    (target: WorkspaceRef) => {
      const nextRevision = ++switchRevisionRef.current;
      controller?.begin(
        { serverId: target.serverId, workspaceId: target.workspaceId },
        () => nextRevision,
      );
      settledStore.setState({ target: "agent", revision: nextRevision });
      setActive(target);
    },
    [controller, settledStore],
  );

  const switchToA = useCallback(() => switchTo(WORKSPACE_A), [switchTo]);
  const switchToB = useCallback(() => switchTo(WORKSPACE_B), [switchTo]);

  return (
    <WorkspaceSwitchDeck>
      <View style={ACTION_ROW_STYLE}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Switch to Workspace A"
          onPress={switchToA}
        >
          <Text>Switch to Workspace A</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Switch to Workspace B"
          onPress={switchToB}
        >
          <Text>Switch to Workspace B</Text>
        </Pressable>
      </View>
      {[
        { workspace: WORKSPACE_A, label: "Workspace A" },
        { workspace: WORKSPACE_B, label: "Workspace B" },
      ].map(({ workspace, label }) => (
        <WorkspaceProvider key={workspace.key} workspace={workspace}>
          <WorkspaceScreenModelProvider model={models.get(workspace)}>
            <WorkspaceTabRail label={label} isActive={active === workspace} />
          </WorkspaceScreenModelProvider>
        </WorkspaceProvider>
      ))}
    </WorkspaceSwitchDeck>
  );
}

async function renderDeck() {
  await page.viewport(1280, 800);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const settledStore = createSettledPanelStore({ target: "agent", revision: 0 });

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <TestProviders queryClient={queryClient} settledStore={settledStore}>
        <RetainedDeckView settledStore={settledStore} />
      </TestProviders>,
    );
  });
}

it("shows both initial tab labels and reflects a panel title change without a layout update", async () => {
  await renderDeck();
  const rail = page.getByRole("region", { name: "Workspace B", exact: true });
  const button = (name: string) => rail.getByRole("button", { name, exact: true });
  await expect.element(button("b-1.ts")).toBeVisible();
  await expect.element(button("b-2.ts")).toBeVisible();

  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_B.key];
  const tab = collectAllTabs(layout.root).find(
    ({ target }) => target.kind === "file" && target.path === "b-1.ts",
  );
  if (!tab) throw new Error("Missing b-1.ts tab");
  const identity = { workspace: WORKSPACE_B, tabId: tab.tabId };
  try {
    // Only the presentation resolver subscribes to this change.
    await act(async () => {
      setPanelInstanceAttributes(identity, { modified: false, title: "Renamed" });
    });
    await expect.element(button("Renamed")).toBeVisible();
    await expect.element(button("b-2.ts")).toBeVisible();
  } finally {
    await act(async () => {
      setPanelInstanceAttributes(identity, { modified: false });
    });
  }
});

/**
 * Calls the tab command behind a rail button. The cover takes every pointer, so a real click cannot
 * land; these cases check what a tab command does to the cover, not how a user reaches it.
 */
async function runTabCommand(target: ReturnType<typeof page.getByRole>) {
  await expect.element(target).toBeVisible();
  await act(async () => {
    (target.element() as HTMLElement).click();
  });
}

describe("WorkspaceScreenModel switch-cover relinquish", () => {
  it("relinquishes an opening switch cover on active workspace tab commands and ignores inactive retained workspaces", async () => {
    await renderDeck();
    const maskHost = () =>
      container!.querySelector<HTMLElement>('[data-testid="workspace-switch-mask"]')!;
    const indicatorHost = () =>
      container!.querySelector<HTMLElement>('[data-testid="workspace-switch-indicator-host"]')!;
    const workspaceA = page.getByRole("region", { name: "Workspace A", exact: true });
    const workspaceB = page.getByRole("region", { name: "Workspace B", exact: true });

    await expect.element(workspaceA.getByRole("button", { name: "a-1.ts" })).toBeVisible();
    await expect.element(workspaceB.getByRole("button", { name: "b-1.ts" })).toBeVisible();
    expect(getComputedStyle(indicatorHost()).opacity).toBe("0");

    // Start an opening switch cover for the active workspace (Workspace B).
    await page.getByRole("button", { name: "Switch to Workspace B", exact: true }).click();
    await expect.poll(() => getComputedStyle(maskHost()).opacity).toBe("1");
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");

    // Tab commands on INACTIVE retained Workspace A leave B's cover intact.
    await runTabCommand(workspaceA.getByRole("button", { name: "a-1.ts" }));
    await runTabCommand(
      workspaceA.getByRole("button", { name: "New tab in Workspace A", exact: true }),
    );
    await expect
      .element(workspaceA.getByRole("button", { name: "New tab", exact: true }).nth(1))
      .toBeVisible();
    await runTabCommand(workspaceA.getByRole("button", { name: "Close", exact: true }).last());
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");

    // 1. Revealing a tab in active Workspace B (`commands.tabs.reveal`) relinquishes the cover.
    await runTabCommand(workspaceB.getByRole("button", { name: "b-1.ts" }));
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("0");

    // 2. Opening a new tab in active Workspace B (`commands.tabs.openNewTab`) relinquishes the cover.
    await page.getByRole("button", { name: "Switch to Workspace B", exact: true }).click();
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");
    await runTabCommand(
      workspaceB.getByRole("button", { name: "New tab in Workspace B", exact: true }),
    );
    await expect
      .element(workspaceB.getByRole("button", { name: "New tab", exact: true }).nth(1))
      .toBeVisible();
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("0");

    // 3. Closing a tab in active Workspace B (`commands.tabs.close`) relinquishes the cover.
    await page.getByRole("button", { name: "Switch to Workspace B", exact: true }).click();
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");
    await runTabCommand(workspaceB.getByRole("button", { name: "Close", exact: true }).last());
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("0");

    // 4. Selecting a tab in pane in active Workspace B (`commands.tabs.selectInPane`) relinquishes the cover.
    await page.getByRole("button", { name: "Switch to Workspace B", exact: true }).click();
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");
    await runTabCommand(
      workspaceB.getByRole("button", { name: "Select first tab in Workspace B", exact: true }),
    );
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("0");

    // Switching active selection to previously inactive Workspace A enables relinquish on A's tabs.
    await page.getByRole("button", { name: "Switch to Workspace A", exact: true }).click();
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");
    await runTabCommand(workspaceA.getByRole("button", { name: "a-1.ts" }));
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("0");
  });
});
