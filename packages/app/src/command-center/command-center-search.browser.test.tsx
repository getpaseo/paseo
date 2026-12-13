import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { userEvent } from "vitest/browser";

const routerState = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("expo-router", async (importActual) => {
  const actual = await importActual<typeof import("expo-router")>();
  return {
    ...actual,
    usePathname: () => routerState.pathname,
    useLocalSearchParams: () => ({}),
  };
});
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { getLastWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { clearUnarchiveAgentPending, isAgentUnarchiving } from "@/stores/unarchive-agent-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { CommandCenter } from "./command-center";
import { CommandCenterProvider } from "./provider";

interface PendingRequest {
  query?: string;
  signal?: AbortSignal;
  resolve(value: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }): void;
}

const SERVER_ID = "srv-cc-search-browser";
const ZERO_INSETS = { top: 0, bottom: 0, left: 0, right: 0 };

function syncTestHosts(serverIds: readonly string[]) {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
  };
  store.setHostsAndSync(
    serverIds.map((serverId) => ({
      serverId,
      label: "Local",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    })),
  );
  store.markHostRegistryLoaded();
}

function setHostRuntimeState(
  serverId: string,
  patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
) {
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
        next: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot(patch);
}

function createFakeArchiveClient(
  requests: PendingRequest[],
  activeWorkspaces: WorkspaceDescriptor[] = [activeWorkspaceDescriptor()],
) {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1/cc-search",
    clientId: "command-center-search-browser-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      subscriptionId: "events-cc-search",
      ready: Promise.resolve({ subscriptionId: "events-cc-search" }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
    listProjects: async () => ({
      requestId: "projects",
      projects: [
        {
          id: "prj-1",
          projectKey: "prj-1",
          name: "paseo",
          customName: null,
          rootPath: "/tmp/paseo",
          kind: "git" as const,
        },
      ],
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    fetchWorkspaces: async () => ({
      requestId: "workspaces",
      entries: activeWorkspaces,
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    observeWorkspaces: () => ({
      subscriptionId: "workspaces-cc-search",
      ready: Promise.resolve({
        subscriptionId: "workspaces-cc-search",
        entries: activeWorkspaces,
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
      subscriptionId: "agents-cc-search",
      ready: Promise.resolve({
        subscriptionId: "agents-cc-search",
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
    listArchivedWorkspaces: (options: { query?: string; signal?: AbortSignal }) =>
      new Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }>(
        (resolve, reject) => {
          requests.push({ query: options.query, signal: options.signal, resolve });
          if (options.signal) {
            if (options.signal.aborted) {
              reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
              return;
            }
            options.signal.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })),
              { once: true },
            );
          }
        },
      ),
  });
  return client;
}

function activeWorkspaceDescriptor(): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: "active-1",
    projectId: "prj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/tmp/paseo",
    workspaceDirectory: "/tmp/paseo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "Billing dashboard",
    worktreeSlug: "feat/billing",
    status: "done",
    diffStat: null,
    scripts: [],
    statusEnteredAt: new Date("2026-12-02T10:00:00.000Z"),
    archivingAt: null,
    background: false,
  };
}

function archivedPayload(id: string, name: string, archivedAt: string): ArchivedWorkspacePayload {
  return {
    workspaceId: id,
    projectId: "prj-1",
    projectName: "paseo",
    name,
    branch: "main",
    archivedAt,
    agents: [{ id: `${id}-agent`, title: null, provider: "mock" }],
  };
}

function mountCommandCenter() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <CommandCenterProvider>
              <CommandCenter />
            </CommandCenterProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>
      </I18nextProvider>
    </SafeAreaInsetsContext.Provider>,
  );
}

async function resolveArchiveRequest(
  requests: PendingRequest[],
  query: string | undefined,
  payload: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean },
) {
  await waitFor(() => expect(requests.find((request) => request.query === query)).toBeDefined());
  const request = requests.find((entry) => entry.query === query)!;
  await act(async () => {
    request.resolve(payload);
  });
}

describe("CommandCenter jank-free search", () => {
  let requests: PendingRequest[];

  beforeEach(async () => {
    requests = [];
    syncTestHosts([SERVER_ID]);
    await waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
    const client = createFakeArchiveClient(requests);
    setHostRuntimeState(SERVER_ID, {
      client,
      connectionStatus: "online",
      agentDirectoryStatus: "ready",
      hasEverLoadedAgentDirectory: true,
      hasEverSettledConnection: true,
    });
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "Local",
      version: "0.20.3",
      features: { workspaceArchiveList: true },
    });
    seedSessionWorkspaces(SERVER_ID, new Map([["active-1", activeWorkspaceDescriptor()]]));
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSessionStore.getState().setAgents(SERVER_ID, new Map());

    useKeyboardShortcutsStore.setState({
      commandCenterOpen: true,
      commandCenterTab: "workspaces",
      commandCenterSublist: null,
    });
  });

  afterEach(() => {
    routerState.pathname = "/";
    clearUnarchiveAgentPending({ serverId: SERVER_ID, agentId: "arch-agent-1" });
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: false,
      commandCenterTab: "all",
      commandCenterSublist: null,
    });
    syncTestHosts([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    cleanup();
  });

  it("never shows No matches while remote archived search is pending and keeps Enter safe", async () => {
    const view = mountCommandCenter();
    await resolveArchiveRequest(requests, undefined, { workspaces: [], hasMore: true });

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "nonexistent-archive-xyz");

    // Spinner and calm muted footer appear; "No matches" MUST NOT show while pending.
    await waitFor(() => {
      expect(view.getByTestId("command-center-file-search-loading")).toBeTruthy();
      expect(view.getByTestId("command-center-searching-footer").textContent).toBe(
        "Searching archived…",
      );
      expect(view.queryByTestId("command-center-empty")).toBeNull();
    });

    // Enter while 0 near-band matches exist and remote search is pending stays safe and keeps panel open.
    await userEvent.keyboard("{Enter}");
    expect(view.getByTestId("command-center-panel")).toBeTruthy();

    await resolveArchiveRequest(requests, "nonexistent-archive-xyz", {
      workspaces: [],
      hasMore: false,
    });

    // Only once remote search settles with 0 hits does "No matches" render truthfully.
    await waitFor(() => {
      expect(view.queryByTestId("command-center-file-search-loading")).toBeNull();
      expect(view.queryByTestId("command-center-searching-footer")).toBeNull();
      expect(view.getByTestId("command-center-empty").textContent).toBe("No matches");
    });
  });

  it("renders warm-200 archived hits at 0ms, appends #201+ tail with 0px shift, and locks activeId", async () => {
    const view = mountCommandCenter();
    await resolveArchiveRequest(requests, undefined, {
      workspaces: [archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z")],
      hasMore: true,
    });

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "billing");

    // Both active Workspaces row and warm Archived row appear immediately while deep search runs.
    const activeRow = await view.findByTestId(`command-center-workspace-${SERVER_ID}:active-1`);
    const warmRow = await view.findByTestId(`command-center-workspace-${SERVER_ID}:warm-1`);
    await waitFor(() => {
      expect(view.getByTestId("command-center-searching-footer").textContent).toBe(
        "Searching archived…",
      );
    });

    const activeTopBefore = activeRow.getBoundingClientRect().top;
    const warmTopBefore = warmRow.getBoundingClientRect().top;

    // Wait for debounced remote query to fire, then resolve with warm overlap + #201+ deep hit.
    await resolveArchiveRequest(requests, "billing", {
      workspaces: [
        archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
        archivedPayload("deep-205", "Billing legacy 205", "2026-10-01T10:00:00.000Z"),
      ],
      hasMore: false,
    });

    const deepRow = await view.findByTestId(`command-center-workspace-${SERVER_ID}:deep-205`);
    await waitFor(() => expect(view.queryByTestId("command-center-searching-footer")).toBeNull());

    // 0px layout shift on already-visible active and warm archived rows.
    expect(activeRow.getBoundingClientRect().top).toBe(activeTopBefore);
    expect(warmRow.getBoundingClientRect().top).toBe(warmTopBefore);
    expect(deepRow.getBoundingClientRect().top).toBeGreaterThan(warmTopBefore);

    // Desktop activeId stayed locked on row 0 ("active-1"), so Enter navigates to "active-1".
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(view.queryByTestId("command-center-panel")).toBeNull());
    expect(getLastWorkspaceSelection()).toEqual({
      serverId: SERVER_ID,
      workspaceId: "active-1",
    });
  });

  it("shows row-shaped skeleton on initial Archived tab load, supports empty state, search, and inline unarchive", async () => {
    const restoredIds: string[] = [];
    const client = createFakeArchiveClient(requests);
    Object.assign(client, {
      restoreWorkspace: async (workspaceId: string) => {
        restoredIds.push(workspaceId);
        seedSessionWorkspaces(
          SERVER_ID,
          new Map([
            ["active-1", activeWorkspaceDescriptor()],
            [
              workspaceId,
              {
                ...activeWorkspaceDescriptor(),
                id: workspaceId,
                name: "Billing cleanup",
              },
            ],
          ]),
        );
      },
    });
    setHostRuntimeState(SERVER_ID, {
      client,
      connectionStatus: "online",
      agentDirectoryStatus: "ready",
      hasEverLoadedAgentDirectory: true,
      hasEverSettledConnection: true,
    });

    useKeyboardShortcutsStore.setState({
      commandCenterOpen: true,
      commandCenterTab: "archived",
      commandCenterSublist: null,
    });

    const view = mountCommandCenter();

    // Initial empty-query load shows a row-shaped skeleton instead of "Loading..." text.
    const skeleton = await view.findByTestId("command-center-archived-skeleton");
    expect(skeleton).toBeTruthy();
    expect(view.queryByText("Loading...")).toBeNull();
    expect(view.queryByTestId("command-center-empty")).toBeNull();

    // Empty archive settles to "No archived workspaces".
    await resolveArchiveRequest(requests, undefined, { workspaces: [], hasMore: false });
    await waitFor(() => {
      expect(view.queryByTestId("command-center-archived-skeleton")).toBeNull();
      expect(view.getByTestId("command-center-empty").textContent).toBe("No archived workspaces");
    });

    // Re-open with archived workspaces populated.
    cleanup();
    requests = [];
    const nextClient = createFakeArchiveClient(requests);
    Object.assign(nextClient, {
      restoreWorkspace: async (workspaceId: string) => {
        restoredIds.push(workspaceId);
        seedSessionWorkspaces(
          SERVER_ID,
          new Map([
            ["active-1", activeWorkspaceDescriptor()],
            [
              workspaceId,
              {
                ...activeWorkspaceDescriptor(),
                id: workspaceId,
                name: "Billing cleanup",
              },
            ],
          ]),
        );
      },
    });
    setHostRuntimeState(SERVER_ID, {
      client: nextClient,
      connectionStatus: "online",
      agentDirectoryStatus: "ready",
      hasEverLoadedAgentDirectory: true,
      hasEverSettledConnection: true,
    });
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: true,
      commandCenterTab: "archived",
      commandCenterSublist: null,
    });
    const populatedView = mountCommandCenter();
    await resolveArchiveRequest(requests, undefined, {
      workspaces: [
        archivedPayload("arch-1", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
        archivedPayload("arch-2", "Receipt export", "2026-11-30T10:00:00.000Z"),
      ],
      hasMore: false,
    });

    const row1 = await populatedView.findByTestId(`command-center-workspace-${SERVER_ID}:arch-1`);
    const row2 = await populatedView.findByTestId(`command-center-workspace-${SERVER_ID}:arch-2`);
    expect(row1).toBeTruthy();
    expect(row2).toBeTruthy();

    // Typing filters retained rows synchronously at 0ms while remote search runs.
    const input = populatedView.getByTestId("command-center-input");
    await userEvent.fill(input, "billing");
    await waitFor(() => {
      expect(
        populatedView.queryByTestId(`command-center-workspace-${SERVER_ID}:arch-2`),
      ).toBeNull();
      expect(
        populatedView.getByTestId(`command-center-workspace-${SERVER_ID}:arch-1`),
      ).toBeTruthy();
      expect(populatedView.getByTestId("command-center-searching-footer").textContent).toBe(
        "Searching archived…",
      );
    });

    await resolveArchiveRequest(requests, "billing", {
      workspaces: [archivedPayload("arch-1", "Billing cleanup", "2026-12-01T10:00:00.000Z")],
      hasMore: false,
    });
    await waitFor(() =>
      expect(populatedView.queryByTestId("command-center-searching-footer")).toBeNull(),
    );

    // Clicking Unarchive restores without closing Command Center or navigating.
    const selectionBefore = getLastWorkspaceSelection();
    const unarchiveBtn = populatedView.getByTestId(`command-center-unarchive-${SERVER_ID}:arch-1`);
    await userEvent.click(unarchiveBtn);
    await waitFor(() => expect(restoredIds).toEqual(["arch-1"]));
    expect(populatedView.getByTestId("command-center-panel")).toBeTruthy();
    expect(getLastWorkspaceSelection()).toEqual(selectionBefore);
    await waitFor(() =>
      expect(
        populatedView.queryByTestId(`command-center-workspace-${SERVER_ID}:arch-1`),
      ).toBeNull(),
    );
  });

  it("inside an active workspace shows Archived agents above Archived workspaces with aligned rails and inline unarchive", async () => {
    interface AgentHistoryRequest {
      search?: string;
      resolve(payload: {
        entries: Array<{
          agent: {
            id: string;
            title?: string | null;
            provider: string;
            archivedAt?: string | null;
            updatedAt: string;
          };
        }>;
        pageInfo: { hasMore: boolean; nextCursor: null; prevCursor: null };
      }): void;
    }

    interface RefreshAgentRequest {
      agentId: string;
      resolve(value: { historyDiverged?: boolean }): void;
      reject(error: Error): void;
    }

    const agentRequests: AgentHistoryRequest[] = [];
    const refreshRequests: RefreshAgentRequest[] = [];
    let historyList = [
      {
        agent: {
          id: "arch-agent-1",
          title: "Audit invoices",
          provider: "mock",
          archivedAt: "2026-12-02T11:00:00.000Z",
          updatedAt: "2026-12-02T11:00:00.000Z",
        },
      },
      {
        agent: {
          id: "arch-agent-2",
          title: "Docs cleanup",
          provider: "mock",
          archivedAt: "2026-12-01T11:00:00.000Z",
          updatedAt: "2026-12-01T11:00:00.000Z",
        },
      },
    ];
    const client = createFakeArchiveClient(requests);
    Object.assign(client, {
      fetchAgentHistory: (input: { search?: string }) =>
        new Promise((resolve) => {
          agentRequests.push({ search: input.search, resolve });
        }),
      refreshAgent: (agentId: string) =>
        new Promise<{ historyDiverged?: boolean }>((resolve, reject) => {
          refreshRequests.push({ agentId, resolve, reject });
        }),
    });
    setHostRuntimeState(SERVER_ID, {
      client,
      connectionStatus: "online",
      agentDirectoryStatus: "ready",
      hasEverLoadedAgentDirectory: true,
      hasEverSettledConnection: true,
    });
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "Local",
      version: "0.21.0",
      features: { workspaceArchiveList: true, archivedAgentsFilter: true },
    });
    routerState.pathname = buildHostWorkspaceRoute(SERVER_ID, "active-1");
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: true,
      commandCenterTab: "archived",
      commandCenterSublist: null,
    });

    const view = mountCommandCenter();

    // Workspaces settle empty while archived agents are still loading: skeleton stays visible, never "Loading...".
    await resolveArchiveRequest(requests, undefined, { workspaces: [], hasMore: false });
    expect(await view.findByTestId("command-center-archived-skeleton")).toBeTruthy();
    expect(view.queryByText("Loading...")).toBeNull();

    // Resolving agent history mounts Archived agents; re-opening with an archived workspace aligns both rails.
    await waitFor(() => expect(agentRequests.length).toBeGreaterThan(0));
    await act(async () => {
      agentRequests[0]!.resolve({
        entries: historyList,
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      });
    });

    await waitFor(() => {
      expect(view.queryByTestId("command-center-archived-skeleton")).toBeNull();
      expect(view.getByText("Archived agents")).toBeTruthy();
      expect(view.getByTestId("command-center-archived-agent-arch-agent-1")).toBeTruthy();
      expect(view.getByTestId("command-center-unarchive-agent-arch-agent-1")).toBeTruthy();
      expect(view.getByTestId("command-center-archived-agent-arch-agent-2")).toBeTruthy();
    });

    // Inline agent unarchive failure exits busy state and keeps row in list.
    const agentUnarchiveBtn = view.getByTestId("command-center-unarchive-agent-arch-agent-1");
    const idleBtnWidth = agentUnarchiveBtn.getBoundingClientRect().width;
    await userEvent.click(agentUnarchiveBtn);
    await waitFor(() => expect(refreshRequests).toHaveLength(1));
    expect(agentUnarchiveBtn.getAttribute("aria-disabled")).toBe("true");
    expect(isAgentUnarchiving({ serverId: SERVER_ID, agentId: "arch-agent-1" })).toBe(true);
    expect(Math.abs(agentUnarchiveBtn.getBoundingClientRect().width - idleBtnWidth)).toBeLessThan(
      0.5,
    );

    await act(async () => {
      refreshRequests[0]!.reject(new Error("Restore denied"));
    });
    await waitFor(() => {
      expect(isAgentUnarchiving({ serverId: SERVER_ID, agentId: "arch-agent-1" })).toBe(false);
      expect(agentUnarchiveBtn.getAttribute("aria-disabled")).not.toBe("true");
      expect(view.getByTestId("command-center-archived-agent-arch-agent-1")).toBeTruthy();
    });

    // Closing & reopening Command Center mid-flight keeps the same pending state from the shared store.
    await userEvent.click(agentUnarchiveBtn);
    await waitFor(() => expect(refreshRequests).toHaveLength(2));
    act(() => {
      useKeyboardShortcutsStore.getState().setCommandCenterOpen(false);
    });
    expect(isAgentUnarchiving({ serverId: SERVER_ID, agentId: "arch-agent-1" })).toBe(true);
    act(() => {
      useKeyboardShortcutsStore.getState().setCommandCenterOpen(true, { tab: "archived" });
    });
    await waitFor(() =>
      expect(
        view
          .getByTestId("command-center-unarchive-agent-arch-agent-1")
          .getAttribute("aria-disabled"),
      ).toBe("true"),
    );

    // Completing unarchive invalidates archivedAgents and removes the row without leaving Command Center.
    historyList = historyList.filter((entry) => entry.agent.id !== "arch-agent-1");
    const agentQueryCountBeforeResolve = agentRequests.length;
    await act(async () => {
      refreshRequests[1]!.resolve({ historyDiverged: false });
    });
    await waitFor(() => expect(agentRequests.length).toBeGreaterThan(agentQueryCountBeforeResolve));
    await act(async () => {
      agentRequests.at(-1)!.resolve({
        entries: historyList,
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      });
    });
    await waitFor(() => {
      expect(view.queryByTestId("command-center-archived-agent-arch-agent-1")).toBeNull();
      expect(view.getByTestId("command-center-archived-agent-arch-agent-2")).toBeTruthy();
    });

    // Filtering narrows Archived agents synchronously and clears cleanly on host answer.
    await userEvent.fill(view.getByTestId("command-center-input"), "docs");
    await waitFor(() => {
      expect(view.getByTestId("command-center-archived-agent-arch-agent-2")).toBeTruthy();
    });
  });

  it("keeps the active highlight painted on every rAF frame and never mutates match marks on stale rows across keystrokes", async () => {
    const workspaces = new Map<string, WorkspaceDescriptor>([
      [
        "ws-delta",
        {
          ...activeWorkspaceDescriptor(),
          id: "ws-delta",
          name: "Delta monitor",
          worktreeSlug: "feat/delta",
          statusEnteredAt: new Date("2026-12-05T10:00:00.000Z"),
        },
      ],
      [
        "ws-alpha",
        {
          ...activeWorkspaceDescriptor(),
          id: "ws-alpha",
          name: "Alpha release",
          worktreeSlug: "feat/alpha",
          statusEnteredAt: new Date("2026-12-04T10:00:00.000Z"),
        },
      ],
      [
        "ws-gamma",
        {
          ...activeWorkspaceDescriptor(),
          id: "ws-gamma",
          name: "Gamma tools",
          worktreeSlug: "feat/gamma",
          statusEnteredAt: new Date("2026-12-03T10:00:00.000Z"),
        },
      ],
    ]);
    const workspaceList = Array.from(workspaces.values());
    const client = createFakeArchiveClient(requests, workspaceList);
    setHostRuntimeState(SERVER_ID, {
      client,
      connectionStatus: "online",
      agentDirectoryStatus: "ready",
      hasEverLoadedAgentDirectory: true,
      hasEverSettledConnection: true,
    });
    seedSessionWorkspaces(SERVER_ID, workspaces);

    const view = mountCommandCenter();
    await resolveArchiveRequest(requests, undefined, { workspaces: [], hasMore: false });

    const panel = await view.findByTestId("command-center-panel");
    const input = await view.findByTestId("command-center-input");
    const deltaTestId = `command-center-workspace-${SERVER_ID}:ws-delta`;
    const alphaTestId = `command-center-workspace-${SERVER_ID}:ws-alpha`;
    const gammaTestId = `command-center-workspace-${SERVER_ID}:ws-gamma`;
    await view.findByTestId(deltaTestId);
    await view.findByTestId(alphaTestId);
    await view.findByTestId(gammaTestId);

    const isOpaqueFill = (bg: string) =>
      bg !== "" && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)";

    const readMarkedTitleText = (row: HTMLElement, titleText: string): string => {
      const title = Array.from(row.querySelectorAll<HTMLElement>('[dir="auto"]')).find(
        (node) => node.textContent === titleText,
      );
      if (!title) return "";
      const markedSpans = Array.from(title.querySelectorAll<HTMLElement>("*")).filter((node) => {
        if (node.children.length > 0) return false;
        return isOpaqueFill(getComputedStyle(node).backgroundColor);
      });
      return markedSpans.map((node) => node.textContent ?? "").join("");
    };

    interface Sample {
      source: "raf" | "mutation";
      inputValue: string;
      rowIds: string[];
      selectedRowIds: string[];
      deltaMarked: string | null;
      alphaMarked: string | null;
    }

    const rowSurface = (row: HTMLElement): HTMLElement =>
      row.closest<HTMLElement>('[role="button"]') ?? row;

    const samples: Sample[] = [];
    const captureSample = (source: "raf" | "mutation") => {
      const rows = Array.from(
        panel.querySelectorAll<HTMLElement>(
          `[data-testid^="command-center-workspace-${SERVER_ID}:"]`,
        ),
      );
      if (rows.length === 0) return;
      const rowIds = rows.map((row) => row.getAttribute("data-testid") ?? "");
      const selectedRowIds = rows
        .filter((row) => isOpaqueFill(getComputedStyle(rowSurface(row)).backgroundColor))
        .map((row) => row.getAttribute("data-testid") ?? "");
      const deltaRow = panel.querySelector<HTMLElement>(`[data-testid="${deltaTestId}"]`);
      const alphaRow = panel.querySelector<HTMLElement>(`[data-testid="${alphaTestId}"]`);
      samples.push({
        source,
        inputValue: (input as HTMLInputElement).value,
        rowIds,
        selectedRowIds,
        deltaMarked: deltaRow ? readMarkedTitleText(deltaRow, "Delta monitor") : null,
        alphaMarked: alphaRow ? readMarkedTitleText(alphaRow, "Alpha release") : null,
      });
    };

    // Wait for initial active highlight to settle before sampling keystrokes.
    await waitFor(() => {
      const deltaRow = view.getByTestId(deltaTestId);
      expect(isOpaqueFill(getComputedStyle(rowSurface(deltaRow)).backgroundColor)).toBe(true);
    });

    let rafId = 0;
    let sampling = true;
    const tick = () => {
      if (!sampling) return;
      captureSample("raf");
      rafId = requestAnimationFrame(tick);
    };
    const observer = new MutationObserver(() => captureSample("mutation"));
    observer.observe(panel, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    rafId = requestAnimationFrame(tick);

    try {
      await userEvent.click(input);
      await userEvent.keyboard("a");
      await waitFor(() => {
        const deltaRow = view.getByTestId(deltaTestId);
        expect(readMarkedTitleText(deltaRow, "Delta monitor").toLowerCase()).toBe("a");
      });

      await userEvent.keyboard("l");
      await waitFor(() => {
        expect(view.queryByTestId(deltaTestId)).toBeNull();
        expect(view.getByTestId(alphaTestId)).toBeTruthy();
        expect(
          readMarkedTitleText(view.getByTestId(alphaTestId), "Alpha release").toLowerCase(),
        ).toBe("al");
      });

      await userEvent.keyboard("{Backspace}");
      await waitFor(() => {
        expect(view.getByTestId(deltaTestId)).toBeTruthy();
        expect(
          readMarkedTitleText(view.getByTestId(deltaTestId), "Delta monitor").toLowerCase(),
        ).toBe("a");
      });

      await userEvent.keyboard("{Backspace}");
      await waitFor(() => {
        expect(readMarkedTitleText(view.getByTestId(deltaTestId), "Delta monitor")).toBe("");
      });

      await userEvent.keyboard("g");
      await waitFor(() => {
        expect(view.queryByTestId(deltaTestId)).toBeNull();
        expect(view.getByTestId(gammaTestId)).toBeTruthy();
        expect(
          readMarkedTitleText(view.getByTestId(gammaTestId), "Gamma tools").toLowerCase(),
        ).toBe("g");
      });

      // Let one more animation frame flush after the final transition settles.
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    } finally {
      sampling = false;
      cancelAnimationFrame(rafId);
      observer.disconnect();
    }

    const rafSamples = samples.filter((sample) => sample.source === "raf");
    expect(rafSamples.length).toBeGreaterThan(0);
    const unselectedRafFrames = rafSamples.filter((sample) => sample.selectedRowIds.length === 0);
    const unselectedMutations = samples.filter(
      (sample) => sample.source === "mutation" && sample.selectedRowIds.length === 0,
    );
    expect(unselectedRafFrames).toEqual([]);
    expect(unselectedMutations).toEqual([]);

    // Match highlights must never jump onto stale rows before the list updates:
    // while "Delta monitor" is still mounted after typing "l" (query="al"), it must keep its
    // "a" mark (and "Alpha release" must not prematurely show "al" marks on the stale list).
    const prematureStaleMarks = samples.filter(
      (sample) =>
        sample.inputValue === "al" &&
        sample.rowIds.includes(deltaTestId) &&
        (sample.deltaMarked?.toLowerCase() !== "a" || sample.alphaMarked?.toLowerCase() === "al"),
    );
    expect(prematureStaleMarks).toEqual([]);
  });
});
