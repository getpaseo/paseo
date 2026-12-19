import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SheetBottomInset } from "@/components/adaptive-modal-sheet";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { pluginWorkspaceLayoutSource } from "@/plugins/workspace-layout";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { seedSessionHosts, seedSessionWorkspaces } from "@/test/seed-session";
import { workspaceRef } from "@/workspace/ref";
import { pluginPanelRegistration } from "./panel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "panel-safe-area-server";
const WORKSPACE_ID = "panel-safe-area-workspace";
const WORKSPACE_KEY = `${SERVER_ID}:${WORKSPACE_ID}`;
const AGENT_ID = "panel-safe-area-agent";
const PLUGIN_ID = "panel-safe-area-plugin";
const FRAME_HEIGHT = 600;
const FILL_STYLE = { flex: 1, minHeight: 0 };
const BAR_STYLE = { padding: 12 };
const INSETS_48: EdgeInsets = { top: 24, right: 0, bottom: 48, left: 0 };
const INSETS_34: EdgeInsets = { top: 47, right: 0, bottom: 34, left: 0 };
const INSETS_0: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const noop = () => {};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function setHostRuntimeClient(serverId: string, client: DaemonClient | null) {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(serverId);
  if (!controller) throw new Error(`Missing controller for ${serverId}`);
  (
    controller as unknown as {
      updateSnapshot: (
        patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot({ client });
}

function createFakeClient() {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "panel-safe-area-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      ready: Promise.resolve({ subscriptionId: "events" }),
      subscribe: () => noop,
      release: async () => undefined,
    }),
  });
  return client;
}

function workspaceDescriptor(): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: WORKSPACE_ID,
    projectId: "project-1",
    projectDisplayName: "project",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    diffStat: null,
    scripts: [],
    statusEnteredAt: null,
    archivingAt: null,
  };
}

function agentDescriptor(): Agent {
  return {
    serverId: SERVER_ID,
    id: AGENT_ID,
    workspaceId: WORKSPACE_ID,
    provider: "codex",
    status: "idle",
    createdAt: new Date("2026-12-04T00:00:00.000Z"),
    updatedAt: new Date("2026-12-04T00:00:00.000Z"),
    lastUserMessageAt: null,
    lastActivityAt: new Date("2026-12-04T00:00:00.000Z"),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Test Agent",
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
    archivedAt: null,
    turn: { phase: "idle", cancellationRequestId: null },
  };
}

function installPanelPlugin(context: "workspace" | "agent") {
  const client = createFakeClient();
  setHostRuntimeClient(SERVER_ID, client);
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  const registrationCall =
    context === "agent"
      ? `client.addAgentPanel({ id: "decision", title: "Decision", icon: "File", Component: Placeholder });`
      : `client.addWorkspacePanel({ id: "decision", title: "Decision", icon: "File", Component: Placeholder });`;
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      {
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function(require) {
          const React = require("react");
          const { Text } = require("react-native");
          function Placeholder() { return React.createElement(Text, null, "placeholder"); }
          return { default: function(client) {
            ${registrationCall}
            return function() {};
          }};
        })`,
      },
    ],
    { client, audio: { play: async () => 0 } },
  );
  const plugin = pluginRegistry.getSnapshot().find((p) => p.id === PLUGIN_ID);
  if (!plugin) throw new Error("Failed to install panel plugin");
  plugin.workspacePanels[0] = {
    ...plugin.workspacePanels[0]!,
    Component: function ProbePanel() {
      const insets = useSafeAreaInsets();
      return (
        <View style={FILL_STYLE}>
          <View style={FILL_STYLE}>
            <Text testID="panel-descendant-insets">{`${insets.top}|${insets.bottom}`}</Text>
          </View>
          <View testID="panel-bottom-bar" style={BAR_STYLE}>
            <Text>Submit</Text>
          </View>
        </View>
      );
    },
  };
  return plugin;
}

function buildPaneValue(tab: ReturnType<typeof collectAllTabs>[number]): PaneContextValue {
  return {
    workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
    host: "main",
    tabId: tab.tabId,
    target: tab.target,
    state: tab.state,
    panelRevision: 1,
    openTab: noop,
    openPreferredTarget: noop,
    closeCurrentTab: noop,
    retargetCurrentTab: noop,
    setCurrentTabState: noop,
    openFileInWorkspace: noop,
    openImportSheet: noop,
  };
}

function mountPanel(tabId: string, insets: EdgeInsets, options?: { insideSheet?: boolean }) {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
  const tab = layout ? collectAllTabs(layout.root).find((c) => c.tabId === tabId) : undefined;
  if (!tab) throw new Error(`Missing tab ${tabId}`);
  const PanelComponent = pluginPanelRegistration.component;
  const paneValue = buildPaneValue(tab);

  container = document.createElement("div");
  container.style.width = "390px";
  container.style.height = `${FRAME_HEIGHT}px`;
  container.style.display = "flex";
  container.style.flexDirection = "column";
  document.body.appendChild(container);
  root = createRoot(container);

  const panelNode = (
    <CoreRegistriesProvider>
      <PaneProvider value={paneValue}>
        <PaneFocusProvider
          value={createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true })}
        >
          <PanelComponent />
        </PaneFocusProvider>
      </PaneProvider>
    </CoreRegistriesProvider>
  );
  const body = options?.insideSheet ? (
    <SheetBottomInset style={FILL_STYLE} testID="sheet-body">
      {panelNode}
    </SheetBottomInset>
  ) : (
    panelNode
  );
  act(() =>
    root?.render(
      <SafeAreaInsetsContext.Provider value={insets}>{body}</SafeAreaInsetsContext.Provider>,
    ),
  );
  return container;
}

function queryEl(host: HTMLElement, testID: string): HTMLElement {
  const el = host.querySelector(`[data-testid="${testID}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing element ${testID}`);
  return el;
}

describe("PluginPanel bottom safe-area inset (browser)", () => {
  beforeEach(async () => {
    await vi.waitFor(() => expect(useWorkspaceLayoutStore.persist.hasHydrated()).toBe(true));
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    useWorkspaceLayoutStore.setState({
      layoutMode: "split-panes",
      sheetsByWorkspace: {},
      layoutByWorkspace: {},
      splitSizesByWorkspace: {},
      explorerSidebarPaneIdByWorkspace: {},
      sidePaneIdByWorkspace: {},
      hiddenAgentIdsByWorkspace: {},
      pinnedAgentIdsByWorkspace: {},
      focusRestorationByWorkspace: {},
      panelRevisionByWorkspace: {},
    });
    seedSessionHosts([SERVER_ID]);
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
    seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, workspaceDescriptor()]]));
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    seedSessionHosts([]);
  });

  it.each([
    { label: "48", insets: INSETS_48 },
    { label: "34", insets: INSETS_34 },
  ])("pads workspace panel bottom=$label and clears layout below bottom bar", ({ insets }) => {
    const plugin = installPanelPlugin("workspace");
    const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
      panelId: "decision",
    });
    const host = mountPanel(opened.tabId, insets);

    const frameRect = host.getBoundingClientRect();
    const boundary = queryEl(host, "plugin-panel-safe-area");
    const barRect = queryEl(host, "panel-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(boundary).paddingBottom).toBe(`${insets.bottom}px`);
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom - insets.bottom + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - insets.bottom - 1);
    expect(queryEl(host, "panel-descendant-insets").textContent).toBe(`${insets.top}|0`);
  });

  it("pads agent panel and zeroes descendant bottom inset", () => {
    useSessionStore.getState().setAgents(SERVER_ID, new Map([[AGENT_ID, agentDescriptor()]]));
    const plugin = installPanelPlugin("agent");
    const opened = pluginWorkspaceLayoutSource(plugin)
      .layout(WORKSPACE_ID)
      .open({
        panelId: "decision",
        params: { agentId: AGENT_ID },
      });
    const host = mountPanel(opened.tabId, INSETS_48);

    const frameRect = host.getBoundingClientRect();
    const boundary = queryEl(host, "plugin-panel-safe-area");
    const barRect = queryEl(host, "panel-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(boundary).paddingBottom).toBe("48px");
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom - 48 + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 48 - 1);
    expect(queryEl(host, "panel-descendant-insets").textContent).toBe("24|0");
  });

  it("offers Allow on a declined plugin's panel through the shared blocked state", async () => {
    const plugin = installPanelPlugin("workspace");
    const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
      panelId: "decision",
    });
    const host = mountPanel(opened.tabId, INSETS_0);
    expect(queryEl(host, "panel-bottom-bar")).toBeInstanceOf(HTMLElement);

    await act(async () => {
      pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });

    expect(queryEl(host, "plugin-blocked-state")).toBeInstanceOf(HTMLElement);
    await act(async () => {
      queryEl(host, "plugin-blocked-allow").click();
    });
    expect(pluginExecutionApprovals.getEffectiveDecision(SERVER_ID, PLUGIN_ID)).toBe("approved");
  });

  it("does not double-pad when nested inside SheetBottomInset", () => {
    const plugin = installPanelPlugin("workspace");
    const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
      panelId: "decision",
    });
    const host = mountPanel(opened.tabId, INSETS_48, { insideSheet: true });

    const frameRect = host.getBoundingClientRect();
    const sheet = queryEl(host, "sheet-body");
    const boundary = queryEl(host, "plugin-panel-safe-area");
    const barRect = queryEl(host, "panel-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(sheet).paddingBottom).toBe("48px");
    expect(getComputedStyle(boundary).paddingBottom).toBe("0px");
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom - 48 + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 48 - 1);
    expect(queryEl(host, "panel-descendant-insets").textContent).toBe("24|0");
  });

  it("adds no bottom padding when insets.bottom is 0", () => {
    const plugin = installPanelPlugin("workspace");
    const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
      panelId: "decision",
    });
    const host = mountPanel(opened.tabId, INSETS_0);

    const frameRect = host.getBoundingClientRect();
    const boundary = queryEl(host, "plugin-panel-safe-area");
    const barRect = queryEl(host, "panel-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(boundary).paddingBottom).toBe("0px");
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 1);
    expect(queryEl(host, "panel-descendant-insets").textContent).toBe("0|0");
  });
});
