import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, cleanup, render } from "@testing-library/react";
import React from "react";
import { Text, View } from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
} from "@/panels/pane-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { Markdown } from "@/plugins/react-native/markdown";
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
import {
  expectClearsBottomInset,
  expectConsumesBottomInsetOnce,
  expectPreservesZeroBottomInset,
} from "@/test/safe-area-inset";
import { workspaceRef } from "@/workspace/ref";
import { pluginPanelRegistration } from "./panel";
import { testPane } from "@/test/pane";
import { catalogFixture } from "@/plugins/catalog-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "panel-safe-area-server";
const WORKSPACE_ID = "panel-safe-area-workspace";
const WORKSPACE_KEY = `${SERVER_ID}:${WORKSPACE_ID}`;
const AGENT_ID = "panel-safe-area-agent";
const PLUGIN_ID = "panel-safe-area-plugin";
const FILL_STYLE = { flex: 1, minHeight: 0 };
const BAR_STYLE = { padding: 12 };
const INSETS_48: EdgeInsets = { top: 24, right: 0, bottom: 48, left: 0 };
const INSETS_34: EdgeInsets = { top: 47, right: 0, bottom: 34, left: 0 };
const INSETS_0: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const noop = () => {};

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
      catalogFixture({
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
      }),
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

function buildPane(tab: ReturnType<typeof collectAllTabs>[number]) {
  return testPane({
    workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
    tabId: tab.tabId,
    target: tab.target,
    state: tab.state,
    panelRevision: 1,
  });
}

function createPanelProbe(tabId: string) {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
  const tab = layout ? collectAllTabs(layout.root).find((c) => c.tabId === tabId) : undefined;
  if (!tab) throw new Error(`Missing tab ${tabId}`);
  const PanelComponent = pluginPanelRegistration.component;
  const pane = buildPane(tab);

  return {
    renderSubject: () => (
      <CoreRegistriesProvider>
        <PaneProvider {...pane}>
          <PaneFocusProvider
            value={createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true })}
          >
            <PanelComponent />
          </PaneFocusProvider>
        </PaneProvider>
      </CoreRegistriesProvider>
    ),
    barTestID: "panel-bottom-bar",
    descendantTestID: "panel-descendant-insets",
  };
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
    cleanup();
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    seedSessionHosts([]);
  });

  it.each([
    { label: "48", insets: INSETS_48 },
    { label: "34", insets: INSETS_34 },
  ])(
    "clears workspace panel bottom=$label relative to zero inset and zeroes descendant bottom inset",
    ({ insets }) => {
      const plugin = installPanelPlugin("workspace");
      const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
        panelId: "decision",
      });
      expectClearsBottomInset({
        ...createPanelProbe(opened.tabId),
        insets,
        expectedDescendantInsets: `${insets.top}|0`,
      });
    },
  );

  it("clears agent panel bottom inset relative to zero inset and zeroes descendant bottom inset", () => {
    useSessionStore.getState().setAgents(SERVER_ID, new Map([[AGENT_ID, agentDescriptor()]]));
    const plugin = installPanelPlugin("agent");
    const opened = pluginWorkspaceLayoutSource(plugin)
      .layout(WORKSPACE_ID)
      .open({
        panelId: "decision",
        params: { agentId: AGENT_ID },
      });
    expectClearsBottomInset({
      ...createPanelProbe(opened.tabId),
      insets: INSETS_48,
      expectedDescendantInsets: "24|0",
    });
  });

  it("puts the code blocks of an agent panel in that agent", async () => {
    useSessionStore.getState().setAgents(SERVER_ID, new Map([[AGENT_ID, agentDescriptor()]]));
    const plugin = installPanelPlugin("agent");
    plugin.codeBlockRenderers.push({
      id: "chart",
      languages: ["chart"],
      render: (input) => (
        <Text testID="chart">
          {input.context === "agent" ? `${input.workspaceId}:${input.agentId}` : input.context}
        </Text>
      ),
    });
    plugin.workspacePanels[0] = {
      ...plugin.workspacePanels[0]!,
      Component: () => <Markdown>{"```chart\na,b\n```"}</Markdown>,
    };
    const opened = pluginWorkspaceLayoutSource(plugin)
      .layout(WORKSPACE_ID)
      .open({ panelId: "decision", params: { agentId: AGENT_ID } });

    const view = render(createPanelProbe(opened.tabId).renderSubject());

    expect((await view.findByTestId("chart")).textContent).toBe(`${WORKSPACE_ID}:${AGENT_ID}`);
  });

  it("offers Allow on a declined plugin's panel through the shared blocked state", async () => {
    const plugin = installPanelPlugin("workspace");
    const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
      panelId: "decision",
    });
    const probe = createPanelProbe(opened.tabId);
    const view = render(
      <SafeAreaInsetsContext.Provider value={INSETS_0}>
        {probe.renderSubject()}
      </SafeAreaInsetsContext.Provider>,
    );
    expect(view.getByTestId("panel-bottom-bar")).toBeInstanceOf(HTMLElement);

    await act(async () => {
      pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });

    expect(view.getByTestId("plugin-blocked-state")).toBeInstanceOf(HTMLElement);
    await act(async () => {
      view.getByTestId("plugin-blocked-allow").click();
    });
    expect(pluginExecutionApprovals.getEffectiveDecision(SERVER_ID, PLUGIN_ID)).toBe("approved");
  });

  it("consumes bottom safe-area inset once when nested inside SheetBottomInset", () => {
    const plugin = installPanelPlugin("workspace");
    const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
      panelId: "decision",
    });
    expectConsumesBottomInsetOnce({
      ...createPanelProbe(opened.tabId),
      insets: INSETS_48,
      expectedDescendantInsets: "24|0",
    });
  });

  it("preserves zero bottom inset for descendants when insets.bottom is 0", () => {
    const plugin = installPanelPlugin("workspace");
    const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
      panelId: "decision",
    });
    expectPreservesZeroBottomInset({
      ...createPanelProbe(opened.tabId),
      expectedDescendantInsets: "0|0",
    });
  });
});
