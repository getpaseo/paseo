/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React, { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
} from "@/panels/pane-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { seedSessionHosts, seedSessionWorkspaces } from "@/test/seed-session";
import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { pluginWorkspaceLayoutSource } from "../workspace-layout";
import { pluginPanelRegistration } from "./panel";

const SERVER_ID = "server-panel-test";
const WORKSPACE_ID = "workspace-panel-test";
const WORKSPACE_KEY = `${SERVER_ID}:${WORKSPACE_ID}`;

function createWorkspaceDescriptor(): WorkspaceDescriptor {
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

function createAgent(id: string): Agent {
  return {
    serverId: SERVER_ID,
    id,
    workspaceId: WORKSPACE_ID,
    provider: "codex",
    status: "idle",
    createdAt: new Date("2026-04-01T03:00:00.000Z"),
    updatedAt: new Date("2026-04-01T03:00:00.000Z"),
    lastUserMessageAt: null,
    lastActivityAt: new Date("2026-04-01T03:00:00.000Z"),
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
    title: "Test agent",
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
    archivedAt: null,
    turn: { phase: "idle", cancellationRequestId: null },
  };
}

const fakeDaemon = {
  observeEvents: () => ({
    ready: Promise.resolve({ subscriptionId: "events" }),
    subscribe: () => () => undefined,
    release: async () => undefined,
  }),
} as unknown as DaemonClient;

vi.mock("@/runtime/host-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/host-runtime")>();
  return {
    ...actual,
    useHostRuntimeClient: () => fakeDaemon,
  };
});

function installPluginWithBundle(bundleCode: string) {
  pluginExecutionApprovals.setDecision(SERVER_ID, "test-plugin", "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      {
        id: "test-plugin",
        requirements: { paseo: ">=0.8.0" },
        clientBundle: bundleCode,
      },
    ],
    { client: fakeDaemon, audio: { play: async () => 0 } },
  );
  const plugin = pluginRegistry.getSnapshot().find((p) => p.id === "test-plugin");
  if (!plugin) throw new Error("Failed to install test-plugin");
  return plugin;
}

describe("PluginPanel params, identity, revision, and tab.state delivery", () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
    useSessionStore.getState().updateSessionClient(SERVER_ID, fakeDaemon);
    seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, createWorkspaceDescriptor()]]));
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    for (const container of containers.splice(0)) container.remove();
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    seedSessionHosts([]);
    vi.unstubAllGlobals();
  });

  function mountTab(tabId: string) {
    const container = document.createElement("div");
    containers.push(container);
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    function Harness({ activeTabId }: { activeTabId: string }) {
      const layout = useWorkspaceLayoutStore((s) => s.layoutByWorkspace[WORKSPACE_KEY]);
      const revision = useWorkspaceLayoutStore(
        (s) => s.panelRevisionByWorkspace[WORKSPACE_KEY]?.[activeTabId] ?? 0,
      );
      const tab = layout
        ? collectAllTabs(layout.root).find((candidate) => candidate.tabId === activeTabId)
        : undefined;
      const PanelComponent = pluginPanelRegistration.component;
      const paneValue = useMemo(
        () =>
          tab
            ? {
                serverId: SERVER_ID,
                workspaceId: WORKSPACE_ID,
                host: "main" as const,
                tabId: tab.tabId,
                target: tab.target,
                state: tab.state,
                panelRevision: revision,
                openTab: () => {},
                openPreferredTarget: () => {},
                closeCurrentTab: () => {},
                retargetCurrentTab: () => {},
                setCurrentTabState: (nextState: unknown) =>
                  useWorkspaceLayoutStore
                    .getState()
                    .setTabState(WORKSPACE_KEY, tab.tabId, nextState as never),
                openFileInWorkspace: () => {},
                openImportSheet: () => {},
              }
            : null,
        [tab, revision],
      );
      if (!paneValue) return null;
      return (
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
    }

    const render = async () => {
      await act(async () => {
        root.render(<Harness activeTabId={tabId} />);
      });
    };
    return { container, render };
  }

  it("delivers updated params, bumps revision, and preserves tab.state when reusing a tab", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text, Pressable } = require("react-native");
      const { z } = require("zod");
      const { useTabState } = require("@getpaseo/plugin/client");
      const stateSchema = z.object({ note: z.string() });
      function DecisionPanel({ params, revision, tab }) {
        const [localCount, setLocalCount] = React.useState(0);
        const [tabState, setTabState] = useTabState(tab, stateSchema, { note: "initial" });
        return React.createElement(
          React.Fragment,
          null,
          React.createElement(Text, { testID: "output" }, \`\${params.decisionId}|\${revision}|\${tabState.note}|\${localCount}\`),
          React.createElement(Pressable, {
            testID: "save-state",
            onPress: () => {
              setLocalCount((n) => n + 1);
              setTabState({ note: "saved-note" });
            },
          })
        );
      }
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "decision",
          title: "Decision",
          icon: "File",
          params: z.object({ decisionId: z.string() }),
          Component: DecisionPanel,
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const first = layout.open({ panelId: "decision", params: { decisionId: "D1" } });
    const mounted = mountTab(first.tabId);
    await mounted.render();
    expect(mounted.container.textContent).toBe("D1|1|initial|0");

    // Persist tab state and local state on the mounted instance.
    const button = mounted.container.querySelector('[data-testid="save-state"]');
    expect(button).toBeInstanceOf(HTMLElement);
    await act(async () => {
      (button as HTMLElement).click();
    });
    expect(mounted.container.textContent).toBe("D1|1|saved-note|1");

    await act(async () => {
      layout.open({ panelId: "decision", params: { decisionId: "D2" } });
    });
    expect(mounted.container.textContent).toBe("D2|2|saved-note|1");
  });

  it("delivers host-enforced agentId alongside extra params on addAgentPanel", async () => {
    useSessionStore.getState().setAgents(SERVER_ID, new Map([["a1", createAgent("a1")]]));
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      const { z } = require("zod");
      function AgentPrPanel({ params, revision }) {
        return React.createElement(Text, null, \`\${params.agentId}|\${params.prNumber}|\${params.commentId ?? "none"}|\${revision}\`);
      }
      return { default: function(client) {
        client.addAgentPanel({
          id: "agent-pr",
          title: "Agent PR",
          icon: "File",
          params: z.object({ prNumber: z.number(), commentId: z.string().optional() }),
          identity: (p) => \`\${p.agentId}:\${p.prNumber}\`,
          Component: AgentPrPanel,
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({
      panelId: "agent-pr",
      params: { agentId: "a1", prNumber: 7, commentId: "c1" },
    });
    const mounted = mountTab(opened.tabId);
    await mounted.render();
    expect(mounted.container.textContent).toBe("a1|7|c1|1");

    await act(async () => {
      layout.open({
        panelId: "agent-pr",
        params: { agentId: "a1", prNumber: 7, commentId: "c2" },
      });
    });
    expect(mounted.container.textContent).toBe("a1|7|c2|2");

    await act(async () => {
      useSessionStore.getState().setAgents(SERVER_ID, new Map());
      pluginExecutionApprovals.setDecision(SERVER_ID, "test-plugin", "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });

    expect(mounted.container.textContent).toBe("This plugin panel is unavailable.");
  });

  it("shows unavailable when a restored tab target fails the current params schema", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "decision",
          title: "Decision",
          icon: "File",
          Component: () => React.createElement(Text, null, "v1-ok"),
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({ panelId: "decision" });
    const mounted = mountTab(opened.tabId);
    await mounted.render();
    expect(mounted.container.textContent).toBe("v1-ok");

    // Simulate upgrading the plugin to require `decisionId: z.string()` while the old tab remains in layout.
    await act(async () => {
      installPluginWithBundle(`(function(require) {
        const React = require("react");
        const { Text } = require("react-native");
        const { z } = require("zod");
        return { default: function(client) {
          client.addWorkspacePanel({
            id: "decision",
            title: "Decision",
            icon: "File",
            params: z.object({ decisionId: z.string() }),
            Component: ({ params }) => React.createElement(Text, null, params.decisionId.toUpperCase()),
          });
          return function() {};
        }};
      })`);
    });

    expect(mounted.container.textContent).toBe("This plugin panel is unavailable.");
  });

  it("offers to allow a plugin blocked on this device", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "decision",
          title: "Decision",
          icon: "File",
          Component: () => React.createElement(Text, null, "Blocked panel"),
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({ panelId: "decision" });
    const mounted = mountTab(opened.tabId);
    await mounted.render();

    await act(async () => {
      pluginExecutionApprovals.setDecision(SERVER_ID, "test-plugin", "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });

    const allow = mounted.container.querySelector('[data-testid="plugin-panel-execution-allow"]');
    expect(allow).toBeInstanceOf(HTMLElement);
    await act(async () => {
      (allow as HTMLElement).click();
    });
    expect(pluginExecutionApprovals.getEffectiveDecision(SERVER_ID, "test-plugin")).toBe(
      "approved",
    );
  });

  it("keeps the generic unavailable message when a blocked plugin leaves the catalog", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "decision",
          title: "Decision",
          icon: "File",
          Component: () => React.createElement(Text, null, "Blocked panel"),
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({ panelId: "decision" });
    const mounted = mountTab(opened.tabId);
    await mounted.render();

    await act(async () => {
      pluginExecutionApprovals.setDecision(SERVER_ID, "test-plugin", "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });
    expect(
      mounted.container.querySelector('[data-testid="plugin-panel-execution-allow"]'),
    ).toBeInstanceOf(HTMLElement);

    await act(async () => {
      pluginRegistry.installCatalog(SERVER_ID, [], {
        client: fakeDaemon,
        audio: { play: async () => 0 },
      });
    });
    expect(mounted.container.textContent).toBe("This plugin panel is unavailable.");
  });

  it("does not offer Allow when the catalog entry is incompatible with this app", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "decision",
          title: "Decision",
          icon: "File",
          Component: () => React.createElement(Text, null, "Blocked panel"),
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({ panelId: "decision" });
    const mounted = mountTab(opened.tabId);
    await mounted.render();

    await act(async () => {
      pluginExecutionApprovals.setDecision(SERVER_ID, "test-plugin", "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });
    expect(
      mounted.container.querySelector('[data-testid="plugin-panel-execution-allow"]'),
    ).toBeInstanceOf(HTMLElement);

    await act(async () => {
      pluginRegistry.installCatalog(
        SERVER_ID,
        [
          {
            id: "test-plugin",
            requirements: { paseo: ">=99.0.0" },
            clientBundle: "unused",
          },
        ],
        { client: fakeDaemon, audio: { play: async () => 0 } },
      );
    });
    expect(mounted.container.textContent).toBe("This plugin panel is unavailable.");
  });

  it("does not offer Allow when the catalog entry has no client bundle", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "decision",
          title: "Decision",
          icon: "File",
          Component: () => React.createElement(Text, null, "Blocked panel"),
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({ panelId: "decision" });
    const mounted = mountTab(opened.tabId);
    await mounted.render();

    await act(async () => {
      pluginExecutionApprovals.setDecision(SERVER_ID, "test-plugin", "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });
    expect(
      mounted.container.querySelector('[data-testid="plugin-panel-execution-allow"]'),
    ).toBeInstanceOf(HTMLElement);

    await act(async () => {
      pluginRegistry.installCatalog(
        SERVER_ID,
        [
          {
            id: "test-plugin",
            requirements: { paseo: ">=0.8.0" },
            clientBundle: "",
          },
        ],
        { client: fakeDaemon, audio: { play: async () => 0 } },
      );
    });
    expect(mounted.container.textContent).toBe("This plugin panel is unavailable.");
  });

  it("validates and applies schema defaults when rendering a restored tab target", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "decision",
          title: "Decision",
          icon: "File",
          Component: () => React.createElement(Text, null, "v1-ok"),
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({ panelId: "decision" });
    const mounted = mountTab(opened.tabId);
    await mounted.render();
    expect(mounted.container.textContent).toBe("v1-ok");

    await act(async () => {
      installPluginWithBundle(`(function(require) {
        const React = require("react");
        const { Text } = require("react-native");
        const { z } = require("zod");
        return { default: function(client) {
          client.addWorkspacePanel({
            id: "decision",
            title: "Decision",
            icon: "File",
            params: z.object({ filter: z.string().default("open") }),
            Component: ({ params }) => React.createElement(Text, null, params.filter),
          });
          return function() {};
        }};
      })`);
    });

    expect(mounted.container.textContent).toBe("open");
  });

  it("renders transforming params schemas once on open without rejecting output values", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      const { z } = require("zod");
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "transform-pr",
          title: "Transform PR",
          icon: "File",
          params: z.object({
            prNumber: z.string().transform(Number),
            label: z.string().transform((value) => value + "!"),
          }),
          identity: (p) => String(p.prNumber),
          Component: ({ params, revision }) =>
            React.createElement(Text, null, \`\${typeof params.prNumber}:\${params.prNumber}|\${params.label}|\${revision}\`),
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({
      panelId: "transform-pr",
      params: { prNumber: "42", label: "hi" },
    });
    const mounted = mountTab(opened.tabId);
    await mounted.render();
    expect(mounted.container.textContent).toBe("number:42|hi!|1");
    expect(layout.get().tabs.find((tab) => tab.id === opened.tabId)?.params).toEqual({
      prNumber: 42,
      label: "hi!",
    });

    await act(async () => {
      layout.open({
        panelId: "transform-pr",
        params: { prNumber: "042", label: "yo" },
      });
    });
    expect(mounted.container.textContent).toBe("number:42|yo!|2");
  });

  it("reports unexpected params transform errors through SurfaceErrorBoundary", async () => {
    const plugin = installPluginWithBundle(`(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      return { default: function(client) {
        client.addWorkspacePanel({
          id: "decision",
          title: "Decision",
          icon: "File",
          Component: () => React.createElement(Text, null, "v1-ok"),
        });
        return function() {};
      }};
    })`);

    const layout = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID);
    const opened = layout.open({ panelId: "decision" });
    const mounted = mountTab(opened.tabId);
    await mounted.render();
    expect(mounted.container.textContent).toBe("v1-ok");

    await act(async () => {
      installPluginWithBundle(`(function(require) {
        const React = require("react");
        const { Text } = require("react-native");
        const { z } = require("zod");
        return { default: function(client) {
          client.addWorkspacePanel({
            id: "decision",
            title: "Decision",
            icon: "File",
            params: z.object({}).transform(() => {
              throw new Error("transform boom");
            }),
            Component: () => React.createElement(Text, null, "never"),
          });
          return function() {};
        }};
      })`);
    });

    expect(mounted.container.textContent).toBe("Plugin failed: transform boom");
  });
});
