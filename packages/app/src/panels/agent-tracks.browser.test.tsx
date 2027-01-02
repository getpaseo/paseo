import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import React, { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { AgentTracks } from "@/panels/agent-tracks";
import { PaneProvider } from "@/panels/pane-context";
import { pluginButtonStore } from "@/plugins/buttons/store";
import { catalogFixture } from "@/plugins/catalog-fixture";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { HostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { SheetPaneHostProvider } from "@/screens/workspace/sheet-pane/host";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { createTestIdleAgent } from "@/test/agent";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { TodoEntry } from "@/types/stream";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "tracks-server";
const WORKSPACE_ID = "tracks-ws";
const WORKSPACE = workspaceRef(SERVER_ID, WORKSPACE_ID);
const AGENT_EMPTY = "agent-empty";
const AGENT_PLUGIN_EMPTY = "agent-plugin-empty";
const AGENT_ACTIVE = "agent-active";
const AGENT_CHILD = "agent-child";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let runtime: HostRuntimeStore | null = null;
let queryClient: QueryClient | null = null;

interface FirstCommitSnapshot {
  agentId: string;
  hasBar: boolean;
  hasSubagentsPill: boolean;
}

const firstCommitByAgent = new Map<string, FirstCommitSnapshot>();

function makeWorkspace(diffStat: WorkspaceDescriptor["diffStat"] = null): WorkspaceDescriptor {
  return {
    id: WORKSPACE_ID,
    projectId: "proj-1",
    projectDisplayName: "Project",
    projectCustomName: null,
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    createdAt: null,
    lastUserMessageAt: null,
    statusEnteredAt: null,
    archivingAt: null,
    diffStat,
    scripts: [],
  };
}

const PANE_COMMANDS = {
  close: () => {},
  retargetCurrentTab: () => {},
  openImportSheet: () => {},
  openTab: () => {},
  openFile: () => {},
  focusPane: () => {},
  openBeside: () => {},
  setTitle: () => {},
} as never;

const WORKSPACE_MODEL = createTestWorkspaceScreenModel(WORKSPACE);
const SHEET_PANE_HOST = { isWorkspaceFocused: true };

function PaneHost({ agentId, parentAgentId }: { agentId: string; parentAgentId: string | null }) {
  const paneValue = React.useMemo(
    () => ({
      workspace: WORKSPACE,
      tabId: `agent_${agentId}`,
      paneId: "main",
      host: "main" as const,
      commands: PANE_COMMANDS,
    }),
    [agentId],
  );
  const target = React.useMemo(() => ({ kind: "agent" as const, agentId }), [agentId]);

  useLayoutEffect(() => {
    if (!firstCommitByAgent.has(agentId)) {
      firstCommitByAgent.set(agentId, {
        agentId,
        hasBar: byTestId("composer-track-scroll") !== null,
        hasSubagentsPill: byTestId("subagents-track-header") !== null,
      });
    }
  }, [agentId]);

  return (
    <WorkspaceProvider workspace={WORKSPACE}>
      <WorkspaceScreenModelProvider model={WORKSPACE_MODEL}>
        <SheetPaneHostProvider value={SHEET_PANE_HOST}>
          <PaneProvider value={paneValue} target={target} state={null} panelRevision={0}>
            <AgentTracks agentId={agentId} parentAgentId={parentAgentId} />
          </PaneProvider>
        </SheetPaneHostProvider>
      </WorkspaceScreenModelProvider>
    </WorkspaceProvider>
  );
}

function setAgentTasks(agentId: string, tasks: TodoEntry[] | null) {
  useSessionStore.setState((state) => {
    const session = state.sessions[SERVER_ID];
    if (!session) return state;
    const nextTasks = new Map(session.agentTasks);
    if (tasks) nextTasks.set(agentId, tasks);
    else nextTasks.delete(agentId);
    return { sessions: { ...state.sessions, [SERVER_ID]: { ...session, agentTasks: nextTasks } } };
  });
}

function renderTracks(props: { agentId: string; parentAgentId: string | null }) {
  if (!runtime || !queryClient) throw new Error("test scene not initialized");
  const tree: ReactNode = (
    <CoreRegistriesProvider>
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={runtime}>
          <ToastProvider>
            <MobilePanelsProvider>
              <PaneHost agentId={props.agentId} parentAgentId={props.parentAgentId} />
            </MobilePanelsProvider>
          </ToastProvider>
        </HostRuntimeStoreProvider>
      </QueryClientProvider>
    </CoreRegistriesProvider>
  );
  if (!container) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => {
    root?.render(tree);
  });
}

function byTestId(id: string): Element | null {
  return container?.querySelector(`[data-testid="${id}"]`) ?? null;
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  firstCommitByAgent.clear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const connection = createHostConnection();
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    connection,
    features: { liveHeartbeats: true },
  });
  runtime = await connectHostRuntime({ serverId: SERVER_ID, client });
  seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, makeWorkspace()]]));
  const emptyAgent = createTestIdleAgent({
    serverId: SERVER_ID,
    id: AGENT_EMPTY,
    workspaceId: WORKSPACE_ID,
    title: "Empty",
  });
  const pluginEmptyAgent = createTestIdleAgent({
    serverId: SERVER_ID,
    id: AGENT_PLUGIN_EMPTY,
    workspaceId: WORKSPACE_ID,
    title: "Plugin Empty",
  });
  const activeAgent = createTestIdleAgent({
    serverId: SERVER_ID,
    id: AGENT_ACTIVE,
    workspaceId: WORKSPACE_ID,
    title: "Active",
  });
  const childAgent = {
    ...createTestIdleAgent({
      serverId: SERVER_ID,
      id: AGENT_CHILD,
      workspaceId: WORKSPACE_ID,
      title: "Child",
    }),
    parentAgentId: AGENT_ACTIVE,
    labels: { [PARENT_AGENT_ID_LABEL]: AGENT_ACTIVE },
  };
  useSessionStore.getState().setAgents(
    SERVER_ID,
    new Map([
      [emptyAgent.id, emptyAgent],
      [pluginEmptyAgent.id, pluginEmptyAgent],
      [activeAgent.id, activeAgent],
      [childAgent.id, childAgent],
    ]),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
  });
  runtime?.dispose();
  runtime = null;
  queryClient?.clear();
  queryClient = null;
  useSessionStore.getState().clearSession(SERVER_ID);
  vi.unstubAllGlobals();
});

describe("AgentTracks", () => {
  it("skips mounting the track bar when an agent has zero active tracks, and renders active tracks on the first commit", () => {
    renderTracks({ agentId: AGENT_EMPTY, parentAgentId: null });
    expect(firstCommitByAgent.get(AGENT_EMPTY)).toEqual({
      agentId: AGENT_EMPTY,
      hasBar: false,
      hasSubagentsPill: false,
    });
    expect(byTestId("composer-track-scroll")).toBeNull();

    // Switching to an agent with an active subagent mounts the bar and pill on Commit 1 (before passive effects).
    renderTracks({ agentId: AGENT_ACTIVE, parentAgentId: null });
    expect(firstCommitByAgent.get(AGENT_ACTIVE)).toEqual({
      agentId: AGENT_ACTIVE,
      hasBar: true,
      hasSubagentsPill: true,
    });

    // Switching back to an empty agent returns to the empty fast path.
    renderTracks({ agentId: AGENT_EMPTY, parentAgentId: null });
    expect(byTestId("composer-track-scroll")).toBeNull();
  });

  it("mounts immediately when tasks, diff stat, parent pill, or plugin pills appear on an empty agent", () => {
    renderTracks({ agentId: AGENT_EMPTY, parentAgentId: null });
    expect(byTestId("composer-track-scroll")).toBeNull();

    // Task arrives dynamically.
    act(() => {
      setAgentTasks(AGENT_EMPTY, [
        { id: "t1", text: "Run tests", completed: false, status: "in_progress" },
      ]);
    });
    expect(byTestId("composer-track-scroll")).not.toBeNull();
    expect(byTestId("agent-task-list-header")).not.toBeNull();

    // Clear tasks and switch to another empty view with a parent pill.
    act(() => {
      setAgentTasks(AGENT_EMPTY, null);
    });
    renderTracks({ agentId: AGENT_CHILD, parentAgentId: AGENT_ACTIVE });
    expect(byTestId("composer-track-scroll")).not.toBeNull();

    // Diff stat appears on workspace.
    renderTracks({ agentId: AGENT_EMPTY, parentAgentId: null });
    expect(byTestId("composer-track-scroll")).toBeNull();
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([[WORKSPACE_ID, makeWorkspace({ additions: 5, deletions: 2 })]]),
      );
    });
    expect(byTestId("composer-track-scroll")).not.toBeNull();
    expect(byTestId("composer-diff-stat-pill")).not.toBeNull();

    // Clear diff stat and switch to a fresh unlatched empty agent before installing a plugin pill.
    act(() => {
      seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, makeWorkspace(null)]]));
    });
    renderTracks({ agentId: AGENT_PLUGIN_EMPTY, parentAgentId: null });
    expect(byTestId("composer-track-scroll")).toBeNull();
    expect(pluginButtonStore.getSnapshot()).toEqual([]);

    act(() => {
      pluginExecutionApprovals.setDecision(SERVER_ID, "pill-plugin", "approved");
      pluginRegistry.installCatalog(
        SERVER_ID,
        [
          catalogFixture({
            id: "pill-plugin",
            requirements: { paseo: ">=0.8.0" },
            clientBundle: `(function() {
              return { default: function(client) {
                client.addComposerPillItem({
                  id: "status",
                  title: "Status",
                  Component: function() { return null; }
                });
                return function() {};
              } };
            })`,
          }),
        ],
        { audio: { play: async () => 0 } },
      );
    });
    expect(byTestId("composer-track-scroll")).not.toBeNull();
  });

  it("mounts on an empty agent for a plugin's subagents pill only once it is picked", () => {
    queryClient?.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS);
    renderTracks({ agentId: AGENT_PLUGIN_EMPTY, parentAgentId: null });
    act(() => {
      pluginExecutionApprovals.setDecision(SERVER_ID, "tree-plugin", "approved");
      pluginRegistry.installCatalog(
        SERVER_ID,
        [
          catalogFixture({
            id: "tree-plugin",
            requirements: { paseo: ">=0.8.0" },
            clientBundle: `(function() {
              return { default: function(client) {
                client.addComposerPillItem({
                  id: "agents",
                  title: "Agent tree",
                  replaces: "subagents",
                  Component: function() { return null; }
                });
                return function() {};
              } };
            })`,
          }),
        ],
        { audio: { play: async () => 0 } },
      );
    });
    // Offered but not picked: Paseo's own pill keeps the slot, and it has nothing to show.
    expect(byTestId("composer-track-scroll")).toBeNull();

    // Picked: the next empty agent gets the bar on its first commit.
    queryClient?.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      subagentsPill: "tree-plugin/agents",
    });
    renderTracks({ agentId: AGENT_EMPTY, parentAgentId: null });
    expect(firstCommitByAgent.get(AGENT_EMPTY)).toEqual({
      agentId: AGENT_EMPTY,
      hasBar: true,
      hasSubagentsPill: false,
    });
  });
});
