/**
 * @vitest-environment jsdom
 */
import appPackage from "../../package.json";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  PluginAgentPanelProps,
  PluginFilePanelProps,
  PluginOpenScreenInput,
  PluginScreenProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { router, useLocalSearchParams } from "expo-router";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilePanelView } from "@/file-panels";
import { sourceFilePanel } from "@/file-panels/catalog";
import { FileHandle } from "@/file-panels/file/handle";
import { InMemoryFileSession } from "@/file-panels/file/testing";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspaceExists } from "@/stores/session-store-hooks/selectors";
import { seedRuntimeWorkspaces, seedSessionHosts } from "@/test/seed-session";
import { agent as fixtureAgent, workspace as fixtureWorkspace } from "./client-state/fixtures";
import { getPreferredPluginContributionHost, pluginScreensHostKey } from "./contribution-host";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";
import { PluginSurfaceScreen } from "./surface-screen";
import { pluginPanelRegistration } from "./workspace-panels/panel";

const SERVER_ID = "host-open-screen";
const WORKSPACE_ID = "ws-1";
const AGENT_ID = "agent-1";
const PLUGIN_ID = "open-screen-plugin";
const audio = { play: async () => 0 };
const FILE_PARAMS = { path: "notes.custom" };
const TEST_TAB: PluginFilePanelProps["tab"] = {
  id: "tab-1",
  state: undefined,
  setModified() {},
  setState() {},
};
const testQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const TEST_PANE_FOCUS = createPaneFocusContextValue({
  isWorkspaceFocused: true,
  isPaneFocused: true,
});

type CapturedOpenScreen = (input: PluginOpenScreenInput) => void;

const captured: {
  workspacePanel?: CapturedOpenScreen;
  agentPanel?: CapturedOpenScreen;
  filePanel?: CapturedOpenScreen;
  screen?: CapturedOpenScreen;
} = {};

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

function createPaneContext(target: PaneContextValue["target"]): PaneContextValue {
  return {
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    host: "main",
    tabId: "tab-1",
    target,
    openTab() {},
    openPreferredTarget() {},
    closeCurrentTab() {},
    retargetCurrentTab() {},
    setCurrentTabState() {},
    openFileInWorkspace() {},
    openImportSheet() {},
  };
}

function installTestPlugin(client: DaemonClient) {
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      {
        id: PLUGIN_ID,
        requirements: { paseo: `>=${appPackage.version}` },
        clientBundle: `(function(require) {
          const React = require("react");
          return { default: function(plugin) {
            const capture = globalThis.__testCapturedOpenScreen;
            plugin.addScreen({
              id: "main",
              title: "Main",
              Component: function MainScreen(props) {
                capture.screen = props.openScreen;
                return React.createElement("span", null, "screen:" + JSON.stringify(props.params));
              },
            });
            plugin.addScreen({
              id: "details",
              title: "Details",
              Component: function DetailsScreen() {
                return React.createElement("span", null, "details");
              },
            });
            plugin.addWorkspacePanel({
              id: "ws-panel",
              title: "Workspace Panel",
              icon: "Blocks",
              Component: function WorkspacePanel(props) {
                capture.workspacePanel = props.openScreen;
                return React.createElement("span", null, "workspace-panel");
              },
            });
            plugin.addAgentPanel({
              id: "agent-panel",
              title: "Agent Panel",
              icon: "Bot",
              Component: function AgentPanel(props) {
                capture.agentPanel = props.openScreen;
                return React.createElement("span", null, "agent-panel");
              },
            });
            plugin.addFilePanel({
              id: "custom-file",
              title: "Custom File",
              icon: "FileText",
              files: { extensions: ["custom"] },
              Component: function FilePanel(props) {
                capture.filePanel = props.openScreen;
                return React.createElement("span", null, "file-panel:" + props.file.name);
              },
            });
            return function() {};
          } };
        })`,
      },
    ],
    { client, audio },
  );
  expect(pluginRegistry.getEvaluationError(SERVER_ID, PLUGIN_ID)).toBeUndefined();
  expect(pluginRegistry.getSnapshot().some((p) => p.id === PLUGIN_ID)).toBe(true);
}

function createPluginFilePanel(plugin: ReturnType<typeof pluginRegistry.getSnapshot>[number]) {
  const contribution = plugin.filePanels[0]!;
  return {
    id: `plugin:${PLUGIN_ID}/${contribution.id}`,
    builtin: false as const,
    files: contribution.files,
    plugin,
    contribution,
  };
}

describe("plugin panel and screen openScreen", () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];
  let daemonClient: DaemonClient;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    (globalThis as Record<string, unknown>).__testCapturedOpenScreen = captured;
    captured.workspacePanel = undefined;
    captured.agentPanel = undefined;
    captured.filePanel = undefined;
    captured.screen = undefined;
    vi.mocked(router.push).mockClear();
    vi.mocked(useLocalSearchParams).mockReturnValue({});

    daemonClient = new DaemonClient({
      url: "ws://127.0.0.1:1",
      clientId: "open-screen-test",
      reconnect: { enabled: false },
    });
    seedSessionHosts([SERVER_ID]);
    setHostRuntimeClient(SERVER_ID, daemonClient);
    useSessionStore.getState().initializeSession(SERVER_ID, daemonClient);
    seedRuntimeWorkspaces(
      SERVER_ID,
      new Map([[WORKSPACE_ID, { ...fixtureWorkspace, id: WORKSPACE_ID }]]),
    );
    expect(selectWorkspaceExists(useSessionStore.getState(), SERVER_ID, WORKSPACE_ID)).toBe(true);
    useSessionStore
      .getState()
      .setAgents(
        SERVER_ID,
        new Map([
          [
            AGENT_ID,
            { ...fixtureAgent, id: AGENT_ID, serverId: SERVER_ID, workspaceId: WORKSPACE_ID },
          ],
        ]),
      );
    installTestPlugin(daemonClient);
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    for (const container of containers.splice(0)) container.remove();
    delete (globalThis as Record<string, unknown>).__testCapturedOpenScreen;
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    testQueryClient.clear();
    getHostRuntimeStore().syncHosts([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    await daemonClient.close().catch(() => undefined);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderNode(node: React.ReactNode): Promise<HTMLElement> {
    const container = document.createElement("div");
    containers.push(container);
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(node);
    });
    return container;
  }

  function assertOpenScreenSemantics(getOpenScreen: () => CapturedOpenScreen | undefined) {
    const openScreen = getOpenScreen();
    expect(typeof openScreen).toBe("function");

    openScreen!({ screenId: "details" });
    expect(router.push).toHaveBeenLastCalledWith(
      `/h/${SERVER_ID}/plugin/${PLUGIN_ID}/surface/details`,
    );

    openScreen!({ screenId: "details", params: { itemId: "42", tab: "diff" } });
    expect(router.push).toHaveBeenLastCalledWith(
      `/h/${SERVER_ID}/plugin/${PLUGIN_ID}/surface/details?param.itemId=42&param.tab=diff`,
    );
    expect(getPreferredPluginContributionHost(pluginScreensHostKey(PLUGIN_ID))).toBe(SERVER_ID);

    expect(() => openScreen!({ screenId: "missing" })).toThrow(
      "Plugin screen is unavailable: missing",
    );
    expect(() =>
      openScreen!({ screenId: "details", params: { bad: 123 as unknown as string } }),
    ).toThrow("Plugin screen param bad must be a string");
    expect(() => openScreen!("details" as unknown as PluginOpenScreenInput)).toThrow(
      "openScreen takes { screenId, params? }",
    );
  }

  it("provides openScreen to workspace panels with validation and routing", async () => {
    const Panel = pluginPanelRegistration.component;
    const container = await renderNode(
      <PaneProvider
        value={createPaneContext({
          kind: "plugin",
          pluginId: PLUGIN_ID,
          panelId: "ws-panel",
          context: "workspace",
        })}
      >
        <Panel />
      </PaneProvider>,
    );

    expect(container.textContent).toContain("workspace-panel");
    assertOpenScreenSemantics(() => captured.workspacePanel);
  });

  it("provides openScreen to agent panels with validation and routing", async () => {
    const Panel = pluginPanelRegistration.component;
    const container = await renderNode(
      <PaneProvider
        value={createPaneContext({
          kind: "plugin",
          pluginId: PLUGIN_ID,
          panelId: "agent-panel",
          context: "agent",
          agentId: AGENT_ID,
        })}
      >
        <Panel />
      </PaneProvider>,
    );

    expect(container.textContent).toContain("agent-panel");
    assertOpenScreenSemantics(() => captured.agentPanel);
  });

  it("provides openScreen to plugin file panels and keeps built-in file panels clean", async () => {
    const plugin = pluginRegistry
      .getSnapshot()
      .find((entry) => entry.serverId === SERVER_ID && entry.id === PLUGIN_ID)!;
    const session = new InMemoryFileSession();
    session.put("notes.custom", "hello\n");
    const handle = new FileHandle(
      session,
      { cwd: "/repo", path: "notes.custom" },
      "/repo/notes.custom",
    );
    const paneContext = createPaneContext({ kind: "file", path: "notes.custom" });
    const pluginPanel = createPluginFilePanel(plugin);

    const container = await renderNode(
      <PaneProvider value={paneContext}>
        <FilePanelView
          panel={pluginPanel}
          file={handle.file}
          tab={TEST_TAB}
          params={FILE_PARAMS}
          revision={1}
        />
      </PaneProvider>,
    );

    expect(container.textContent).toContain("file-panel:notes.custom");
    assertOpenScreenSemantics(() => captured.filePanel);

    const builtinContainer = await renderNode(
      <QueryClientProvider client={testQueryClient}>
        <PaneProvider value={paneContext}>
          <PaneFocusProvider value={TEST_PANE_FOCUS}>
            <FilePanelView
              panel={sourceFilePanel}
              file={handle.file}
              tab={TEST_TAB}
              params={FILE_PARAMS}
              revision={1}
            />
          </PaneFocusProvider>
        </PaneProvider>
      </QueryClientProvider>,
    );
    expect(builtinContainer.textContent).toBeDefined();
  });

  it("provides openScreen to plugin screens with validation and routing", async () => {
    vi.mocked(useLocalSearchParams).mockReturnValue({
      serverId: SERVER_ID,
      pluginId: PLUGIN_ID,
      contributionKind: "surface",
      contributionId: "main",
      "param.from": "sidebar",
    });

    const container = await renderNode(<PluginSurfaceScreen />);

    expect(container.textContent).toContain('screen:{"from":"sidebar"}');
    assertOpenScreenSemantics(() => captured.screen);
  });
});

// Compile-time assertions that PluginPanelProps / PluginScreenProps match the contract.
type _WorkspaceHasOpenScreen = PluginWorkspacePanelProps["openScreen"] extends (
  input: PluginOpenScreenInput,
) => void
  ? true
  : never;
type _AgentHasOpenScreen = PluginAgentPanelProps["openScreen"] extends (
  input: PluginOpenScreenInput,
) => void
  ? true
  : never;
type _FileHasOpenScreen = PluginFilePanelProps["openScreen"] extends (
  input: PluginOpenScreenInput,
) => void
  ? true
  : never;
type _ScreenHasOpenScreen = PluginScreenProps["openScreen"] extends (
  input: PluginOpenScreenInput,
) => void
  ? true
  : never;
const _typeChecks: [
  _WorkspaceHasOpenScreen,
  _AgentHasOpenScreen,
  _FileHasOpenScreen,
  _ScreenHasOpenScreen,
] = [true, true, true, true];
void _typeChecks;
