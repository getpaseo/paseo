import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { getFilePanelChoice } from "@/file-panels/choice/registry";
import { filePanelRegistration } from "@/panels/file-panel";
import { PaneFocusProvider, PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { registerPanel } from "@/panels/panel-registry";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { pluginPanelRegistration } from "@/plugins/workspace-panels/panel";
import { readTabTitle } from "@/panels/tab-title";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { RetainedPanelActivity } from "@/components/retained-panel";
import {
  WorkspaceTabPresentationResolver,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { seedSessionHosts, seedSessionWorkspaces } from "@/test/seed-session";
import { workspaceRef } from "@/workspace/ref";

void i18n;
registerPanel(pluginPanelRegistration);
registerPanel(filePanelRegistration);

const SERVER_ID = "tab-title-server";
const WORKSPACE_ID = "tab-title-workspace";
const AGENT_ID = "tab-title-agent";
const PLUGIN_ID = "tab-title-plugin";

const noop = () => {};

const FOCUS_VALUE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: noop,
} as const;

const WORKSPACE_TAB: WorkspaceTabDescriptor = {
  key: "plugin-ws-1",
  tabId: "plugin-ws-1",
  kind: "plugin",
  target: {
    kind: "plugin",
    pluginId: PLUGIN_ID,
    panelId: "overview",
    context: "workspace",
  },
};

const AGENT_TAB: WorkspaceTabDescriptor = {
  key: "plugin-agent-1",
  tabId: "plugin-agent-1",
  kind: "plugin",
  target: {
    kind: "plugin",
    pluginId: PLUGIN_ID,
    panelId: "inspector",
    context: "agent",
    agentId: AGENT_ID,
  },
};

const FILE_TAB: WorkspaceTabDescriptor = {
  key: "file-txt-1",
  tabId: "file-txt-1",
  kind: "file",
  target: {
    kind: "file",
    path: "docs/notes.txt",
  },
};

const MOUNT_TAB: WorkspaceTabDescriptor = {
  key: "plugin-mount-1",
  tabId: "plugin-mount-1",
  kind: "plugin",
  target: {
    kind: "plugin",
    pluginId: PLUGIN_ID,
    panelId: "mount-effect",
    context: "workspace",
  },
};

const STABLE_SETTERS_TAB: WorkspaceTabDescriptor = {
  key: "plugin-stable-1",
  tabId: "plugin-stable-1",
  kind: "plugin",
  target: {
    kind: "plugin",
    pluginId: PLUGIN_ID,
    panelId: "stable-setters",
    context: "workspace",
  },
};

function setHostRuntimeClient(serverId: string, client: DaemonClient | null) {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(serverId);
  if (!controller) throw new Error(`Host runtime controller for ${serverId} was not initialized`);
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
    clientId: "plugin-tab-title-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      ready: Promise.resolve({ subscriptionId: "events" }),
      subscribe: () => noop,
      release: async () => undefined,
    }),
    readFileConditional: async (_cwd: string, path: string) => ({
      status: "modified" as const,
      path,
      bytes: new TextEncoder().encode("hello from file"),
      kind: "text" as const,
      mime: "text/plain",
      size: 15,
      modifiedAt: "2026-12-04T00:00:00.000Z",
      revision: "rev-1",
    }),
    subscribeFile: async () => ({
      initial: {
        status: "ready",
        kind: "text",
        mimeType: "text/plain",
        size: 15,
        modifiedAt: "2026-12-04T00:00:00.000Z",
        revision: "rev-1",
      },
      unsubscribe: async () => undefined,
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

function buildBundle(versionLabel: string): string {
  return `(function(require) {
    var React = require("react");
    var RN = require("react-native");
    function Controls(props) {
      var prefix = props.prefix;
      var _useState = React.useState(false);
      var crashed = _useState[0];
      var setCrashed = _useState[1];
      if (crashed) throw new Error(prefix + " crashed");
      return React.createElement(
        RN.View,
        null,
        React.createElement(RN.Text, null, "${versionLabel}"),
        React.createElement(
          RN.Pressable,
          {
            accessibilityRole: "button",
            onPress: function() { props.tab.setTitle("  " + prefix + " Override  "); },
          },
          React.createElement(RN.Text, null, "Set " + prefix + " title")
        ),
        React.createElement(
          RN.Pressable,
          {
            accessibilityRole: "button",
            onPress: function() { props.tab.setTitle("   "); },
          },
          React.createElement(RN.Text, null, "Whitespace " + prefix + " title")
        ),
        React.createElement(
          RN.Pressable,
          {
            accessibilityRole: "button",
            onPress: function() { props.tab.setTitle(null); },
          },
          React.createElement(RN.Text, null, "Reset " + prefix + " title")
        ),
        React.createElement(
          RN.Pressable,
          {
            accessibilityRole: "button",
            onPress: function() { setCrashed(true); },
          },
          React.createElement(RN.Text, null, "Crash " + prefix + " panel")
        )
      );
    }
    return {
      default: function(client) {
        client.addWorkspacePanel({
          id: "overview",
          title: "Overview",
          icon: "PanelsTopLeft",
          locations: ["workspace", "explorer"],
          Component: function(props) {
            return React.createElement(Controls, { tab: props.tab, prefix: "workspace" });
          },
        });
        client.addAgentPanel({
          id: "inspector",
          title: "Inspector",
          icon: "Scan",
          locations: ["workspace", "explorer"],
          Component: function(props) {
            return React.createElement(Controls, { tab: props.tab, prefix: "agent" });
          },
        });
        client.addFilePanel({
          id: "txt-viewer",
          title: "Custom TXT",
          icon: "FileText",
          files: { extensions: ["txt"] },
          Component: function(props) {
            return React.createElement(Controls, { tab: props.tab, prefix: "file" });
          },
        });
        client.addWorkspacePanel({
          id: "mount-effect",
          title: "Static Mount",
          icon: "PanelsTopLeft",
          Component: function(props) {
            React.useEffect(function() {
              if ("${versionLabel}" === "v1") {
                props.tab.setTitle("Mounted title");
                props.tab.setModified(true);
              } else if ("${versionLabel}" === "v3") {
                props.tab.setTitle("Mounted v3");
              }
            }, []);
            return React.createElement(RN.Text, null, "mount-${versionLabel}");
          },
        });
        client.addWorkspacePanel({
          id: "stable-setters",
          title: "Stable Setters",
          icon: "PanelsTopLeft",
          Component: function(props) {
            var setTitle = props.tab.setTitle;
            var setState = props.tab.setState;
            var runs = React.useRef(0);
            React.useEffect(function() {
              runs.current += 1;
              setTitle("Effect ran " + runs.current);
            }, [setTitle, setState]);
            return React.createElement(
              RN.View,
              null,
              React.createElement(RN.Text, null, "count:" + String(props.tab.state) + " effects:" + runs.current),
              React.createElement(
                RN.Pressable,
                {
                  accessibilityRole: "button",
                  onPress: function() { setState((typeof props.tab.state === "number" ? props.tab.state : 0) + 1); },
                },
                React.createElement(RN.Text, null, "Increment tab state")
              )
            );
          },
        });
        return function() {};
      }
    };
  })`;
}

function installTestPlugin(client: DaemonClient, versionLabel = "v1") {
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      {
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: buildBundle(versionLabel),
      },
    ],
    { client, audio: { play: async () => 0 } },
  );
}

function PresentationProbe({ tab }: { tab: WorkspaceTabDescriptor }) {
  return (
    <WorkspaceTabPresentationResolver tab={tab} workspace={workspaceRef(SERVER_ID, WORKSPACE_ID)}>
      {(presentation: WorkspaceTabPresentation) => (
        <View>
          <Text testID="probe-label">{presentation.label}</Text>
          <Text testID="probe-tooltip">{presentation.tooltip}</Text>
          <Text testID="probe-modified">{String(presentation.modified)}</Text>
        </View>
      )}
    </WorkspaceTabPresentationResolver>
  );
}

function makePaneContext(tab: WorkspaceTabDescriptor): PaneContextValue {
  return {
    workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
    host: "main",
    tabId: tab.tabId,
    target: tab.target,
    openTab: noop,
    openPreferredTarget: noop,
    closeCurrentTab: noop,
    retargetCurrentTab: noop,
    setCurrentTabState: noop,
    openFileInWorkspace: noop,
    openImportSheet: noop,
  };
}

describe("PluginTab.setTitle browser integration", () => {
  let hostElement: HTMLElement;
  let root: Root;
  let client: DaemonClient;

  beforeEach(async () => {
    vi.stubGlobal("React", React);
    hostElement = document.createElement("div");
    document.body.appendChild(hostElement);
    root = createRoot(hostElement);

    await vi.waitFor(() => expect(useWorkspaceLayoutStore.persist.hasHydrated()).toBe(true));
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    client = createFakeClient();
    seedSessionHosts([SERVER_ID]);
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
    setHostRuntimeClient(SERVER_ID, client);
    useSessionStore.getState().updateSessionClient(SERVER_ID, client);
    seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, workspaceDescriptor()]]));
    useSessionStore.getState().setAgents(SERVER_ID, new Map([[AGENT_ID, agentDescriptor()]]));
    installTestPlugin(client, "v1");
  });

  afterEach(() => {
    root.unmount();
    hostElement.remove();
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    seedSessionHosts([]);
  });

  it("updates, trims, clears, and resets workspace panel title on unmount, reload, and removal", async () => {
    const PluginPanel = pluginPanelRegistration.component;
    const paneContext = makePaneContext(WORKSPACE_TAB);

    const renderHarness = (mountPanel: boolean) => {
      root.render(
        <PortalProvider>
          <PresentationProbe tab={WORKSPACE_TAB} />
          {mountPanel ? (
            <CoreRegistriesProvider>
              <PaneProvider value={paneContext}>
                <PaneFocusProvider value={FOCUS_VALUE}>
                  <PluginPanel />
                </PaneFocusProvider>
              </PaneProvider>
            </CoreRegistriesProvider>
          ) : null}
        </PortalProvider>,
      );
    };

    renderHarness(true);
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Overview");
    await expect.element(page.getByTestId("probe-tooltip")).toHaveTextContent("Overview");

    await page.getByRole("button", { name: "Set workspace title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("workspace Override");
    await expect.element(page.getByTestId("probe-tooltip")).toHaveTextContent("workspace Override");
    await expect.element(page.getByTestId("probe-modified")).toHaveTextContent("false");

    await page.getByRole("button", { name: "Whitespace workspace title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Overview");

    await page.getByRole("button", { name: "Set workspace title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("workspace Override");

    // Plugin reload resets mounted tab title override back to the static title.
    installTestPlugin(client, "v2");
    await expect.element(page.getByText("v2")).toBeVisible();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Overview");

    // Reset via null.
    await page.getByRole("button", { name: "Set workspace title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("workspace Override");
    await page.getByRole("button", { name: "Reset workspace title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Overview");

    // Unmount resets override back to static title.
    await page.getByRole("button", { name: "Set workspace title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("workspace Override");
    renderHarness(false);
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Overview");

    // Becoming unavailable (removing plugin) unmounts inner surface and clears override.
    renderHarness(true);
    await page.getByRole("button", { name: "Set workspace title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("workspace Override");
    pluginRegistry.removeHost(SERVER_ID);
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Plugin unavailable");
    await expect
      .element(page.getByTestId("probe-tooltip"))
      .toHaveTextContent("This plugin panel is unavailable");
  });

  it("labels a declined plugin panel as blocked in its tab and plugin layout state", async () => {
    const PluginPanel = pluginPanelRegistration.component;
    const paneContext = makePaneContext(WORKSPACE_TAB);
    root.render(
      <PortalProvider>
        <PresentationProbe tab={WORKSPACE_TAB} />
        <CoreRegistriesProvider>
          <PaneProvider value={paneContext}>
            <PaneFocusProvider value={FOCUS_VALUE}>
              <PluginPanel />
            </PaneFocusProvider>
          </PaneProvider>
        </CoreRegistriesProvider>
      </PortalProvider>,
    );
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Overview");

    pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "declined");
    pluginRegistry.pruneDisallowed(SERVER_ID);

    await expect
      .element(page.getByTestId("probe-label"))
      .toHaveTextContent("Blocked on this device");
    await expect
      .element(page.getByTestId("probe-tooltip"))
      .toHaveTextContent("App code for this plugin is blocked on this device.");
    expect(
      readTabTitle({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        target: WORKSPACE_TAB.target,
      }),
    ).toBe("Blocked on this device");
  });

  it("updates, resets, and clears agent panel title when agent disappears or panel unmounts", async () => {
    const PluginPanel = pluginPanelRegistration.component;
    const paneContext = makePaneContext(AGENT_TAB);

    root.render(
      <PortalProvider>
        <PresentationProbe tab={AGENT_TAB} />
        <CoreRegistriesProvider>
          <PaneProvider value={paneContext}>
            <PaneFocusProvider value={FOCUS_VALUE}>
              <PluginPanel />
            </PaneFocusProvider>
          </PaneProvider>
        </CoreRegistriesProvider>
      </PortalProvider>,
    );
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Inspector");

    await page.getByRole("button", { name: "Set agent title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("agent Override");
    await expect.element(page.getByTestId("probe-tooltip")).toHaveTextContent("agent Override");

    await page.getByRole("button", { name: "Reset agent title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Inspector");

    // Removing the agent unmounts the plugin body and clears the override.
    await page.getByRole("button", { name: "Set agent title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("agent Override");
    useSessionStore.getState().setAgents(SERVER_ID, new Map());
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Inspector");
  });

  it("updates, resets, and clears file panel title on panel switch and unmount", async () => {
    const FilePanel = filePanelRegistration.component;
    const paneContext = makePaneContext(FILE_TAB);

    const testQueryClient = new QueryClient();
    const renderFile = (mountPanel: boolean) => {
      root.render(
        <QueryClientProvider client={testQueryClient}>
          <PortalProvider>
            <PresentationProbe tab={FILE_TAB} />
            {mountPanel ? (
              <CoreRegistriesProvider>
                <PaneProvider value={paneContext}>
                  <PaneFocusProvider value={FOCUS_VALUE}>
                    <RetainedPanelActivity active>
                      <FilePanel />
                    </RetainedPanelActivity>
                  </PaneFocusProvider>
                </PaneProvider>
              </CoreRegistriesProvider>
            ) : null}
          </PortalProvider>
        </QueryClientProvider>,
      );
    };

    renderFile(true);
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("notes.txt");
    await expect.element(page.getByTestId("probe-tooltip")).toHaveTextContent("docs/notes.txt");
    await expect.element(page.getByText("Open .txt files with")).toBeVisible();
    getFilePanelChoice({
      workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
      tabId: FILE_TAB.tabId,
    })?.dismissPicker();

    await page.getByRole("button", { name: "Set file title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("file Override");
    await expect.element(page.getByTestId("probe-tooltip")).toHaveTextContent("file Override");

    await page.getByRole("button", { name: "Reset file title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("notes.txt");
    await expect.element(page.getByTestId("probe-tooltip")).toHaveTextContent("docs/notes.txt");

    // Reloading the file plugin clears the active title override.
    await page.getByRole("button", { name: "Set file title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("file Override");
    installTestPlugin(client, "v2");
    await expect.element(page.getByText("v2")).toBeVisible();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("notes.txt");

    // A render error inside the file plugin surface clears the title override too.
    await page.getByRole("button", { name: "Set file title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("file Override");
    await page.getByRole("button", { name: "Crash file panel", exact: true }).click();
    await expect.element(page.getByText("Plugin failed: file crashed")).toBeVisible();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("notes.txt");

    // Re-install to recover from error boundary, then switch the active file panel.
    installTestPlugin(client, "v3");
    await expect.element(page.getByText("v3")).toBeVisible();
    await page.getByRole("button", { name: "Set file title", exact: true }).click();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("file Override");
    getFilePanelChoice({
      workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
      tabId: FILE_TAB.tabId,
    })?.openWith("builtin:source");
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("notes.txt");
    await expect.element(page.getByTestId("probe-tooltip")).toHaveTextContent("docs/notes.txt");

    // Unmounting clears any override.
    renderFile(false);
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("notes.txt");
  });

  it("preserves title and modified set in a mount effect and resets on reload", async () => {
    const PluginPanel = pluginPanelRegistration.component;
    const paneContext = makePaneContext(MOUNT_TAB);

    root.render(
      <PortalProvider>
        <PresentationProbe tab={MOUNT_TAB} />
        <CoreRegistriesProvider>
          <PaneProvider value={paneContext}>
            <PaneFocusProvider value={FOCUS_VALUE}>
              <PluginPanel />
            </PaneFocusProvider>
          </PaneProvider>
        </CoreRegistriesProvider>
      </PortalProvider>,
    );

    await expect.element(page.getByText("mount-v1")).toBeVisible();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Mounted title");
    await expect.element(page.getByTestId("probe-modified")).toHaveTextContent("true");

    // Reloading to v2 (which does not call setTitle/setModified) clears both back to static defaults.
    installTestPlugin(client, "v2");
    await expect.element(page.getByText("mount-v2")).toBeVisible();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Static Mount");
    await expect.element(page.getByTestId("probe-modified")).toHaveTextContent("false");

    // Reloading to v3 (which calls setTitle in its mount effect) applies the new mount title.
    installTestPlugin(client, "v3");
    await expect.element(page.getByText("mount-v3")).toBeVisible();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Mounted v3");
    await expect.element(page.getByTestId("probe-modified")).toHaveTextContent("false");
  });

  it("keeps tab setters stable across state writes so a destructured setTitle effect runs once", async () => {
    const PluginPanel = pluginPanelRegistration.component;

    // The host hands the panel a new write function on every state change, as a host that does not
    // stabilize its writer would.
    function StatefulHost() {
      const [state, setState] = React.useState<number | undefined>(undefined);
      const paneContext = React.useMemo<PaneContextValue>(
        () => ({
          ...makePaneContext(STABLE_SETTERS_TAB),
          state,
          setCurrentTabState: (next) => setState(next as number),
        }),
        [state],
      );
      return (
        <PortalProvider>
          <PresentationProbe tab={STABLE_SETTERS_TAB} />
          <CoreRegistriesProvider>
            <PaneProvider value={paneContext}>
              <PaneFocusProvider value={FOCUS_VALUE}>
                <PluginPanel />
              </PaneFocusProvider>
            </PaneProvider>
          </CoreRegistriesProvider>
        </PortalProvider>
      );
    }

    root.render(<StatefulHost />);
    await expect.element(page.getByText("count:undefined effects:1")).toBeVisible();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Effect ran 1");

    await page.getByRole("button", { name: "Increment tab state", exact: true }).click();
    await page.getByRole("button", { name: "Increment tab state", exact: true }).click();

    // tab.state reaches the panel, and the effect that depends on setTitle did not run again.
    await expect.element(page.getByText("count:2 effects:1")).toBeVisible();
    await expect.element(page.getByTestId("probe-label")).toHaveTextContent("Effect ran 1");
  });
});
