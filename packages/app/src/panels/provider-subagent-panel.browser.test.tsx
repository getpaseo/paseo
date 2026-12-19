import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import {
  ComposerEditingSessionsProvider,
  WorkspaceComposerEditingSessionsProvider,
} from "@/composer/editing-session";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { DiffDocumentWorkspaceCacheProvider } from "@/git/diff-document/workspace-cache";
import { defaultHostAppearance } from "@/hosts/appearance";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import {
  HostRuntimeStore,
  HostRuntimeStoreProvider,
  type HostRuntimeControllerDeps,
} from "@/runtime/host-runtime";
import { SheetPaneHostProvider, type SheetPaneHost } from "@/screens/workspace/sheet-pane";
import { useSessionStore } from "@/stores/session-store";
import { useProviderSubagentStore } from "@/subagents/provider-store";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createWorkspaceHostPort, createWorkspaceScreenModel } from "@/workspace/screen-model";
import { providerSubagentPanelRegistration } from "./provider-subagent-panel";

beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "server-1";
const WORKSPACE_ID = "ws-1";
const WORKSPACE_REF = workspaceRef(SERVER_ID, WORKSPACE_ID);
const WORKSPACE_MODEL = createWorkspaceScreenModel(
  WORKSPACE_REF,
  createWorkspaceHostPort({
    workspace: WORKSPACE_REF,
    onUserAction: () => {},
    notify: { copied: () => {}, error: () => {} },
    translate: (key) => key,
  }),
);
const SHEET_PANE_HOST: SheetPaneHost = {
  isWorkspaceFocused: true,
  buildContent: () => {
    throw new Error("Unexpected sheet build");
  },
};
const noop = () => undefined;
const queryClient = new QueryClient();
const PANE_FOCUS_VALUE = createPaneFocusContextValue({
  isWorkspaceFocused: true,
  isPaneFocused: true,
});
const EMPTY_TAB_IDS: string[] = [];
const ARCHIVED_PANE: PaneContextValue = {
  workspace: WORKSPACE_REF,
  host: "main",
  tabId: "provider_subagent_parent-1_archived-parent-subagent",
  target: {
    kind: "provider_subagent",
    parentAgentId: "parent-1",
    subagentId: "archived-parent-subagent",
  },
  openTab: noop,
  openPreferredTarget: noop,
  closeCurrentTab: noop,
  retargetCurrentTab: noop,
  setCurrentTabState: noop,
  openFileInWorkspace: noop,
  openImportSheet: noop,
};

function WorkspaceProviders({
  runtimeStore,
  children,
}: {
  runtimeStore: HostRuntimeStore;
  children: ReactNode;
}) {
  return (
    <HostRuntimeStoreProvider store={runtimeStore}>
      <ToastProvider>
        <CoreRegistriesProvider>
          <QueryClientProvider client={queryClient}>
            <ComposerEditingSessionsProvider>
              <WorkspaceComposerEditingSessionsProvider
                workspaceKey={WORKSPACE_REF.key}
                tabIds={EMPTY_TAB_IDS}
              >
                {children}
              </WorkspaceComposerEditingSessionsProvider>
            </ComposerEditingSessionsProvider>
          </QueryClientProvider>
        </CoreRegistriesProvider>
      </ToastProvider>
    </HostRuntimeStoreProvider>
  );
}

function PaneProviders({ pane, children }: { pane: PaneContextValue; children: ReactNode }) {
  return (
    <DiffDocumentWorkspaceCacheProvider>
      <AssistantFileLinkResolverProvider workspaceRoot="/work/app" onOpenWorkspaceFile={noop}>
        <WorkspaceProvider workspace={WORKSPACE_REF}>
          <WorkspaceScreenModelProvider model={WORKSPACE_MODEL}>
            <SheetPaneHostProvider value={SHEET_PANE_HOST}>
              <PaneFocusProvider value={PANE_FOCUS_VALUE}>
                <PaneProvider value={pane}>{children}</PaneProvider>
              </PaneFocusProvider>
            </SheetPaneHostProvider>
          </WorkspaceScreenModelProvider>
        </WorkspaceProvider>
      </AssistantFileLinkResolverProvider>
    </DiffDocumentWorkspaceCacheProvider>
  );
}

const mounted: Array<{ root: Root; container: HTMLDivElement; runtimeStore: HostRuntimeStore }> =
  [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
    entry.runtimeStore.dispose();
  }
  useSessionStore.getState().clearSession(SERVER_ID);
  useProviderSubagentStore.setState({
    descriptors: new Map(),
    timelines: new Map(),
    hiddenFromTrack: new Set(),
    pendingArchivedIds: new Set(),
    archiveFenceByParent: new Map(),
    trackedParents: new Set(),
  });
  vi.restoreAllMocks();
});

async function createConnectedRuntimeStore(daemonClient: DaemonClient): Promise<HostRuntimeStore> {
  const data = new Map<string, string>();
  const deps: HostRuntimeControllerDeps = {
    getClientId: async () => "provider-subagent-panel-test",
    createClient: () => daemonClient,
    connectToDaemon: async () => ({
      client: daemonClient,
      serverId: SERVER_ID,
      hostname: "host",
    }),
    mountClientHandlers: () => noop,
  };
  const runtimeStore = new HostRuntimeStore({
    storage: {
      getItem: async (key) => data.get(key) ?? null,
      setItem: async (key, value) => {
        data.set(key, value);
      },
      removeItem: async (key) => {
        data.delete(key);
      },
    },
    deps,
  });
  runtimeStore.syncHosts([
    {
      serverId: SERVER_ID,
      label: "Local",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [
        {
          id: "conn-direct",
          type: "directTcp",
          endpoint: "127.0.0.1:6768",
          useTls: false,
        },
      ],
      preferredConnectionId: "conn-direct",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  ]);
  await vi.waitFor(() => {
    expect(runtimeStore.getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
  });
  return runtimeStore;
}

async function mountPanel(client: DaemonClient): Promise<void> {
  const runtimeStore = await createConnectedRuntimeStore(client);
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client);
  store.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "host",
    version: "0.23.0",
    features: {
      providerSubagents: true,
      projectedSubagentTimeline: true,
      providerSubagentNesting: true,
      providerSubagentArchive: true,
    },
  });

  const Panel = providerSubagentPanelRegistration.component;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const node: ReactNode = (
    <WorkspaceProviders runtimeStore={runtimeStore}>
      <PaneProviders pane={ARCHIVED_PANE}>
        <Panel />
      </PaneProviders>
    </WorkspaceProviders>
  );
  act(() => root.render(node));
  mounted.push({ root, container, runtimeStore });
}

describe("ProviderSubagentPanel", () => {
  it("hydrates an archived child descriptor from timeline.get.response and wires nested Archive finished with parentSubagentId", async () => {
    const archiveCalls: Array<{ parentAgentId: string; options: unknown }> = [];
    const nestedChild = {
      id: "nested-child-1",
      parentAgentId: "parent-1",
      parentSubagentId: "archived-parent-subagent",
      provider: "claude" as const,
      title: "Explore",
      description: "Nested finished child",
      subtitle: null,
      status: "completed" as const,
      createdAt: "2026-12-16T10:01:00.000Z",
      updatedAt: "2026-12-16T10:02:00.000Z",
      toolCallId: "call-nested",
      archivedAt: null,
    };
    const archivedParentSubagent = {
      id: "archived-parent-subagent",
      parentAgentId: "parent-1",
      parentSubagentId: null,
      provider: "claude" as const,
      title: "Planner",
      description: "Archived parent task",
      subtitle: "Planner · Claude · 2.4k tokens",
      status: "completed" as const,
      createdAt: "2026-12-16T10:00:00.000Z",
      updatedAt: "2026-12-16T10:02:00.000Z",
      toolCallId: "call-parent",
      archivedAt: "2026-12-16T10:03:00.000Z",
    };

    const fakeClient = new DaemonClient({
      url: "ws://127.0.0.1:1/provider-subagent-panel",
      clientId: "provider-subagent-panel-test",
      reconnect: { enabled: false },
    });
    Object.assign(fakeClient, {
      connect: async () => undefined,
      close: async () => undefined,
      setReconnectEnabled: () => undefined,
      measureLatency: async () => 5,
      ping: async () => ({ rttMs: 5 }),
      getConnectionState: () => ({ status: "connected" as const }),
      subscribeConnectionStatus: (listener: (state: { status: "connected" }) => void) => {
        listener({ status: "connected" });
        return () => undefined;
      },
      getLastServerInfoMessage: () => ({
        status: "server_info" as const,
        serverId: SERVER_ID,
        hostname: "host",
        version: "0.23.0",
        features: {
          providerSubagents: true,
          projectedSubagentTimeline: true,
          providerSubagentNesting: true,
          providerSubagentArchive: true,
        },
      }),
      listProjects: async () => ({
        requestId: "projects",
        projects: [],
        sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
      }),
      fetchWorkspaces: async () => ({
        requestId: "workspaces",
        entries: [],
        emptyProjects: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
      }),
      observeWorkspaces: () => ({
        subscriptionId: "workspaces-1",
        ready: Promise.resolve({
          subscriptionId: "workspaces-1",
          entries: [],
          emptyProjects: [],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
        }),
        subscribe: () => () => undefined,
        release: async () => undefined,
      }),
      fetchAgents: async () => ({
        requestId: "agents",
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        totalCount: 0,
        hasMore: false,
        oldestCursor: null,
        newestCursor: null,
        sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
      }),
      observeAgents: () => ({
        subscriptionId: "agents-1",
        ready: Promise.resolve({
          subscriptionId: "agents-1",
          entries: [],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          totalCount: 0,
          hasMore: false,
          oldestCursor: null,
          newestCursor: null,
          sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
        }),
        subscribe: () => () => undefined,
        release: async () => undefined,
      }),
      observeEvents: () => ({
        subscriptionId: "events-1",
        ready: Promise.resolve({ subscriptionId: "events-1" }),
        subscribe: () => () => undefined,
        release: async () => undefined,
      }),
      listProviderSubagents: async () => ({
        requestId: "list-1",
        parentAgentId: "parent-1",
        // Default list omits archived-parent-subagent; nested child is active.
        subagents: [nestedChild],
        error: null,
      }),
      fetchProviderSubagentTimeline: async () => ({
        requestId: "timeline-1",
        parentAgentId: "parent-1",
        subagentId: "archived-parent-subagent",
        provider: "claude" as const,
        direction: "tail" as const,
        epoch: "epoch-1",
        projection: "projected" as const,
        reset: true,
        staleCursor: false,
        gap: false,
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        hasOlder: false,
        hasNewer: false,
        descriptor: archivedParentSubagent,
        rows: [
          {
            seq: 1,
            timestamp: "2026-12-16T10:00:01.000Z",
            item: { type: "assistant_message" as const, text: "Archived child transcript" },
          },
        ],
        error: null,
      }),
      archiveProviderSubagents: async (parentAgentId: string, options: unknown) => {
        archiveCalls.push({ parentAgentId, options });
        return {
          requestId: "archive-1",
          parentAgentId,
          archived: [{ subagentId: "nested-child-1", archivedAt: "2026-12-16T10:04:00.000Z" }],
          skippedIds: [],
          error: null,
        };
      },
    });

    await mountPanel(fakeClient);

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="provider-subagent-pane-subtitle"]')?.textContent,
      ).toBe("Planner · Claude · 2.4k tokens");
      expect(document.body.textContent).toContain("Archived child transcript");
      expect(document.querySelector('[data-testid="subagents-track-header"]')).not.toBeNull();
    });

    const trackPill = document.querySelector(
      '[data-testid="subagents-track-header"]',
    ) as HTMLElement;
    act(() => trackPill.click());

    const archiveFinishedButton = document.querySelector(
      '[data-testid="subagents-track-archive-finished"]',
    ) as HTMLElement;
    expect(archiveFinishedButton).not.toBeNull();
    expect(
      document.querySelector('[data-testid="subagents-track-archive-nested-child-1"]'),
    ).not.toBeNull();

    act(() => archiveFinishedButton.click());

    expect(archiveCalls).toEqual([
      {
        parentAgentId: "parent-1",
        options: {
          subagentIds: ["nested-child-1"],
          parentSubagentId: "archived-parent-subagent",
        },
      },
    ]);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="subagents-track-header"]')).toBeNull();
    });
  });
});
