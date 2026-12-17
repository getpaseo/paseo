import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { Dimensions, View } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { page, userEvent } from "vitest/browser";

const routerState = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("expo-router", async (importActual) => {
  const actual = await importActual<typeof import("expo-router")>();
  return {
    ...actual,
    usePathname: () => routerState.pathname,
    useLocalSearchParams: () => ({}),
  };
});
import { showAllArchivedAgents } from "@/archived-agents";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { queryClient } from "@/data/query-client";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { getLastWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { clearUnarchiveAgentPending, isAgentUnarchiving } from "@/stores/unarchive-agent-store";
import { keepArchiveHead, type KeptArchiveHead } from "@/test/archive-head";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { CommandCenter } from "./command-center";
import type { CommandCenterContribution } from "./contributions";
import { getCommandCenterListMetrics } from "./list-metrics";
import { CommandCenterProvider, useCommandCenterActions } from "./provider";

interface PendingRequest {
  query?: string;
  includeBackground?: boolean;
  signal?: AbortSignal;
  settled: boolean;
  resolve(value: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }): void;
  reject(error: Error): void;
}

const SERVER_ID = "srv-cc-search-browser";
const SECOND_SERVER_ID = "srv-cc-search-browser-2";
const ZERO_INSETS = { top: 0, bottom: 0, left: 0, right: 0 };
const PHONE_FRAME = { position: "relative" as const, width: 390, height: 844 };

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
  ).updateSnapshot(
    // A host that comes online records when, as the runtime does.
    patch.connectionStatus === "online" && patch.lastOnlineAt === undefined
      ? { ...patch, lastOnlineAt: new Date().toISOString() }
      : patch,
  );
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
    // A host that keeps no archive heads, so a head an earlier test held is not read here.
    getLastServerInfoMessage: () => ({
      features: { workspaceArchiveList: true, archivedAgentsFilter: true },
    }),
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
    listArchivedWorkspaces: (options: {
      query?: string;
      includeBackground?: boolean;
      signal?: AbortSignal;
    }) =>
      new Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }>(
        (resolve, reject) => {
          requests.push({
            query: options.query,
            includeBackground: options.includeBackground,
            signal: options.signal,
            settled: false,
            resolve,
            reject,
          });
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

function archivedPayload(
  id: string,
  name: string,
  archivedAt: string,
  agentTitles: readonly (string | null)[] = [null],
): ArchivedWorkspacePayload {
  return {
    workspaceId: id,
    projectId: "prj-1",
    projectName: "paseo",
    name,
    branch: "main",
    archivedAt,
    agents: agentTitles.map((title, index) => ({
      id: `${id}-agent-${index}`,
      title,
      provider: "mock",
    })),
  };
}

/** An agent the host reports as active again, as its `agent_update` would. */
function unarchivedAgent(id: string, title: string): Agent {
  const at = new Date("2026-12-02T12:00:00.000Z");
  return {
    serverId: SERVER_ID,
    id,
    provider: "mock",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: at,
    updatedAt: at,
    lastUserMessageAt: null,
    lastActivityAt: at,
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
    lastError: null,
    title,
    cwd: "/tmp/paseo",
    workspaceId: "active-1",
    model: null,
    archivedAt: null,
    parentAgentId: null,
    labels: {},
  };
}

// The archive search reads the app's query cache, as the app provides it.
function mountCommandCenter(screen?: ReactNode, options: { compactBottomSheet?: boolean } = {}) {
  const commandCenter = options.compactBottomSheet ? (
    // A phone app's bottom sheet: it rides the keyboard and fills the phone's frame.
    <ViewportProvider>
      <KeyboardProvider>
        <KeyboardShiftProvider>
          <View style={PHONE_FRAME}>
            <CommandCenter compactBottomSheet />
          </View>
        </KeyboardShiftProvider>
      </KeyboardProvider>
    </ViewportProvider>
  ) : (
    <CommandCenter compactBottomSheet={false} />
  );
  return render(
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <CommandCenterProvider>
              {screen}
              {commandCenter}
            </CommandCenterProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>
      </I18nextProvider>
    </SafeAreaInsetsContext.Provider>,
  );
}

/** Answers every open request for `query` once `count` of them are open. */
async function resolveArchiveRequest(
  requests: PendingRequest[],
  query: string | undefined,
  payload: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean },
  count = 1,
) {
  const open = () => requests.filter((request) => request.query === query && !request.settled);
  await waitFor(() => expect(open().length).toBeGreaterThanOrEqual(count));
  await act(async () => {
    for (const request of open()) {
      request.settled = true;
      request.resolve(payload);
    }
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
    useSessionStore.getState().clearSession(SECOND_SERVER_ID);
    cleanup();
    queryClient.clear();
  });

  it("never shows No matches while remote archived search is pending and keeps Enter safe", async () => {
    const view = mountCommandCenter();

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

  it("places archived matches from the head with the keystroke, appends the host's later ones below without moving them, and keeps the active row", async () => {
    keepArchiveHead(SERVER_ID, [
      archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
    ]);
    const view = mountCommandCenter();

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "billing");

    // The active row and the head's archived match appear with the keystroke while the host searches.
    const activeRow = await view.findByTestId(`command-center-workspace-${SERVER_ID}:active-1`);
    const warmRow = await view.findByTestId(`command-center-workspace-${SERVER_ID}:warm-1`);
    await waitFor(() => {
      expect(view.getByTestId("command-center-searching-footer").textContent).toBe(
        "Searching archived…",
      );
    });

    const activeTopBefore = activeRow.getBoundingClientRect().top;
    const warmTopBefore = warmRow.getBoundingClientRect().top;

    // The host answers with the head's match again and one only it holds.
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

  it("finds workspaces with no project, active and archived, without drawing a project", async () => {
    const scratch: WorkspaceDescriptor = {
      ...activeWorkspaceDescriptor(),
      id: "scratch-1",
      projectId: null,
      projectDisplayName: null,
      projectRootPath: null,
      projectKind: null,
      workspaceKind: "directory",
      workspaceDirectory: "/home/me/.paseo/workspaces/scratch-1",
      name: "Scratch notes",
    };
    const workspaces = [activeWorkspaceDescriptor(), scratch];
    setHostRuntimeState(SERVER_ID, { client: createFakeArchiveClient(requests, workspaces) });
    seedSessionWorkspaces(SERVER_ID, new Map(workspaces.map((entry) => [entry.id, entry])));
    const archivedScratch: ArchivedWorkspacePayload = {
      ...archivedPayload("scratch-old", "Scratch spike", "2026-12-01T10:00:00.000Z"),
      projectId: null,
      projectName: null,
      branch: null,
    };
    keepArchiveHead(SERVER_ID, [archivedScratch]);
    const view = mountCommandCenter();

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "scratch");
    await resolveArchiveRequest(requests, "scratch", {
      workspaces: [archivedScratch],
      hasMore: false,
    });

    const activeRow = await view.findByTestId(`command-center-workspace-${SERVER_ID}:scratch-1`);
    const archivedRow = await view.findByTestId(
      `command-center-workspace-${SERVER_ID}:scratch-old`,
    );
    for (const row of [activeRow, archivedRow]) {
      expect(within(row).getByTestId("command-center-no-project-icon")).toBeTruthy();
      expect(row.textContent).not.toContain("paseo");
    }

    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(view.queryByTestId("command-center-panel")).toBeNull());
    expect(getLastWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "scratch-1" });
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
    queryClient.clear();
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

    // Typing keeps the rows that still match, with the keystroke, while the host searches.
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

    // Clicking Unarchive restores without closing Command Center or navigating, and the row leaves
    // once the workspace is active.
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
    interface RefreshAgentRequest {
      agentId: string;
      resolve(value: { historyDiverged?: boolean }): void;
      reject(error: Error): void;
    }

    const agentRequests: AgentHistoryRequest[] = [];
    const refreshRequests: RefreshAgentRequest[] = [];
    const historyList = [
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

    // Resolving agent history lists Archived agents.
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
    const agentRequestsBeforeReopen = agentRequests.length;
    act(() => {
      useKeyboardShortcutsStore.getState().setCommandCenterOpen(true, { tab: "archived" });
    });
    // A host that keeps no head is asked again; the row it lists is still restoring.
    await waitFor(() => expect(agentRequests.length).toBeGreaterThan(agentRequestsBeforeReopen));
    await answerLatestLists(requests);
    await act(async () => {
      agentRequests.at(-1)!.resolve({
        entries: historyList,
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      });
    });
    await waitFor(() =>
      expect(
        view
          .getByTestId("command-center-unarchive-agent-arch-agent-1")
          .getAttribute("aria-disabled"),
      ).toBe("true"),
    );

    // Once the host reports the agent active again, its row leaves without leaving Command Center.
    await act(async () => {
      refreshRequests[1]!.resolve({ historyDiverged: false });
    });
    act(() => {
      useSessionStore
        .getState()
        .setAgents(
          SERVER_ID,
          new Map([["arch-agent-1", unarchivedAgent("arch-agent-1", "Audit invoices")]]),
        );
    });
    await waitFor(() => {
      expect(view.queryByTestId("command-center-archived-agent-arch-agent-1")).toBeNull();
      expect(view.getByTestId("command-center-archived-agent-arch-agent-2")).toBeTruthy();
    });

    // A query keeps the archived agents that still match while the host searches.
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

  it("reopens Archived on a fresh list after the host reconnected, since changes made while away were missed", async () => {
    useKeyboardShortcutsStore.setState({ commandCenterTab: "archived" });
    const view = mountCommandCenter();
    const before = [archivedPayload("before", "Billing cleanup", "2026-12-01T10:00:00.000Z")];
    await resolveArchiveRequest(requests, undefined, { workspaces: before, hasMore: false });
    await view.findByTestId(`command-center-workspace-${SERVER_ID}:before`);
    act(() => useKeyboardShortcutsStore.getState().setCommandCenterOpen(false));

    act(() => setHostRuntimeState(SERVER_ID, { connectionStatus: "offline" }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    act(() => setHostRuntimeState(SERVER_ID, { connectionStatus: "online" }));
    const asked = requests.length;
    act(() => useKeyboardShortcutsStore.getState().setCommandCenterOpen(true, { tab: "archived" }));

    await waitFor(() => expect(requests.length).toBeGreaterThan(asked));
    await resolveArchiveRequest(requests, undefined, {
      workspaces: [
        archivedPayload("while-away", "Receipts export", "2026-12-02T10:00:00.000Z"),
        ...before,
      ],
      hasMore: false,
    });
    await view.findByTestId(`command-center-workspace-${SERVER_ID}:while-away`);
  });

  it("asks again for an older page of archived agents that failed, on the next scroll to the end", async () => {
    const pages: AgentHistoryPageRequest[] = [];
    const client = createFakeArchiveClient(requests);
    Object.assign(client, { fetchAgentHistory: recordAgentHistoryPages(pages) });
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
    await answerLatestLists(requests);
    await waitFor(() => expect(pages).toHaveLength(1));
    const firstPage = Array.from({ length: 50 }, (_, index) =>
      archivedAgentEntry(`agent-${index}`, `Agent ${index}`),
    );
    await act(async () => {
      pages[0]!.resolve({
        entries: firstPage,
        pageInfo: { hasMore: true, nextCursor: "page-2", prevCursor: null },
      });
    });
    await view.findByTestId("command-center-archived-agent-agent-0");
    // The list shows the latest five until the user expands it; then its end pages older agents.
    await userEvent.click(view.getByTestId("command-center-show-all-archived-agents"));
    await view.findByTestId("command-center-archived-agent-agent-5");
    const results = view.getByTestId("command-center-results");

    scrollResults(results, "end");
    await waitFor(() => expect(askedCursors(pages)).toEqual([undefined, "page-2"]));
    await act(async () => {
      pages[1]!.reject(new Error("Host disconnected"));
    });
    expect((await view.findByTestId("command-center-search-error")).textContent).toContain(
      "Host disconnected",
    );

    scrollResults(results, "start");
    // Wait past ScrollViewBase's 100ms scrollend debounce so VirtualizedList observes offset 0
    // and clears throttling before scrolling back to the end.
    await new Promise((resolve) => setTimeout(resolve, 120));
    scrollResults(results, "end");
    await waitFor(() => expect(askedCursors(pages)).toEqual([undefined, "page-2", "page-2"]));
    await act(async () => {
      pages[2]!.resolve({
        entries: [archivedAgentEntry("agent-older", "Older agent")],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      });
    });
    await view.findByTestId("command-center-archived-agent-agent-older");
    expect(view.queryByTestId("command-center-search-error")).toBeNull();
  });

  it("never lists an agent restored while its host's answer was on the way", async () => {
    const agentRequests: AgentHistoryRequest[] = [];
    const client = createFakeArchiveClient(requests);
    Object.assign(client, { fetchAgentHistory: recordAgentHistory(agentRequests) });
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
    await answerLatestLists(requests);
    await waitFor(() => expect(agentRequests.length).toBeGreaterThan(0));
    act(() => {
      useSessionStore
        .getState()
        .setAgents(
          SERVER_ID,
          new Map([["arch-agent-1", unarchivedAgent("arch-agent-1", "Audit invoices")]]),
        );
    });
    await answerAgentHistory(agentRequests, undefined, [
      archivedAgentEntry("arch-agent-1", "Audit invoices"),
      archivedAgentEntry("arch-agent-2", "Docs cleanup"),
    ]);

    await waitFor(() =>
      expect(view.getByTestId("command-center-archived-agent-arch-agent-2")).toBeTruthy(),
    );
    expect(view.queryByTestId("command-center-archived-agent-arch-agent-1")).toBeNull();
  });
});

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

interface AgentHistoryPageRequest {
  cursor: string | undefined;
  resolve(payload: {
    entries: ReturnType<typeof archivedAgentEntry>[];
    pageInfo: { hasMore: boolean; nextCursor: string | null; prevCursor: null };
  }): void;
  reject(error: Error): void;
}

/** A host's agent history that answers or fails each page when the test says. */
function recordAgentHistoryPages(pages: AgentHistoryPageRequest[]) {
  return (input: { page?: { cursor?: string } }) =>
    new Promise((resolve, reject) => pages.push({ cursor: input.page?.cursor, resolve, reject }));
}

function askedCursors(pages: readonly AgentHistoryPageRequest[]) {
  return pages.map((request) => request.cursor);
}

/** Scrolls the results list the way a wheel does, so the list sees a scroll event. */
function scrollResults(results: HTMLElement, to: "start" | "end") {
  act(() => {
    results.scrollTop = to === "end" ? results.scrollHeight : 0;
    results.dispatchEvent(new Event("scroll"));
  });
}

/** A host's agent history that answers when the test says. */
function recordAgentHistory(agentRequests: AgentHistoryRequest[]) {
  return (input: { search?: string }) =>
    new Promise((resolve) => agentRequests.push({ search: input.search, resolve }));
}

async function answerAgentHistory(
  agentRequests: AgentHistoryRequest[],
  search: string | undefined,
  entries: ReturnType<typeof archivedAgentEntry>[],
) {
  const request = agentRequests.find((each) => each.search === search);
  if (!request) throw new Error(`No agent history request for ${search ?? "nothing typed"}`);
  await act(async () => {
    request.resolve({
      entries,
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
  });
}

async function waitForAsk(requests: PendingRequest[], query: string | undefined) {
  await waitFor(() => expect(requests.some((request) => request.query === query)).toBe(true));
}

async function failArchiveRequest(requests: PendingRequest[], query: string, message: string) {
  const request = requests.find((each) => each.query === query && !each.settled);
  if (!request) throw new Error(`No open archive request for ${query}`);
  await act(async () => {
    request.settled = true;
    request.reject(new Error(message));
  });
}

/** Answers every latest-list request still open, however many the view sent. */
async function answerLatestLists(requests: PendingRequest[]) {
  await act(async () => {
    for (const request of requests) {
      if (request.query !== undefined || request.settled) continue;
      request.settled = true;
      request.resolve({ workspaces: [], hasMore: false });
    }
  });
}

function archivedAgentEntry(id: string, title: string) {
  const at = "2026-12-02T11:00:00.000Z";
  return { agent: { id, title, provider: "mock", archivedAt: at, updatedAt: at } };
}

async function connectHost(
  serverId: string,
  requests: PendingRequest[],
  extra: Record<string, unknown> = {},
  active: WorkspaceDescriptor[] = serverId === SERVER_ID ? [activeWorkspaceDescriptor()] : [],
) {
  const client = createFakeArchiveClient(requests, active);
  Object.assign(client, extra);
  setHostRuntimeState(serverId, {
    client,
    connectionStatus: "online",
    agentDirectoryStatus: "ready",
    hasEverLoadedAgentDirectory: true,
    hasEverSettledConnection: true,
  });
  useSessionStore.getState().updateSessionServerInfo(serverId, {
    serverId,
    hostname: serverId,
    version: "0.21.0",
    features: { workspaceArchiveList: true, archivedAgentsFilter: true },
  });
  seedSessionWorkspaces(serverId, new Map(active.map((workspace) => [workspace.id, workspace])));
  useSessionStore.getState().setHasHydratedWorkspaces(serverId, true);
  useSessionStore.getState().setAgents(serverId, new Map());
}

function bringOnline(serverId: string) {
  act(() => setHostRuntimeState(serverId, { connectionStatus: "online" }));
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function frames(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) await nextFrame();
}

/** Every result row's top and height, on every frame `action` paints. */
async function recordRowGeometry(action: () => Promise<void>): Promise<Map<string, string[]>> {
  const geometry = new Map<string, string[]>();
  let recording = true;
  const sample = () => {
    const rows = document.querySelectorAll(
      '[data-testid^="command-center-workspace-"], [data-testid^="command-center-archived-agent-"]',
    );
    for (const row of rows) {
      const id = row.getAttribute("data-testid")!;
      // The matched agent line inside a row shares the prefix; rows carry a host-qualified ID.
      if (id.startsWith("command-center-workspace-") && !id.includes(":")) continue;
      const box = row.getBoundingClientRect();
      const samples = geometry.get(id) ?? [];
      samples.push(`top ${box.top}, height ${box.height}`);
      geometry.set(id, samples);
    }
    if (recording) requestAnimationFrame(sample);
  };
  sample();
  await action();
  await frames(6);
  recording = false;
  return geometry;
}

/** Each row keeps the top and height of the first frame it painted in. */
function expectEveryPlacedRowHeld(geometry: Map<string, string[]>) {
  expect(geometry.size).toBeGreaterThan(0);
  for (const [id, samples] of geometry) {
    expect(new Set(samples), `${id} moved`).toEqual(new Set([samples[0]]));
  }
}

function rowTestId(serverId: string, workspaceId: string) {
  return `command-center-workspace-${serverId}:${workspaceId}`;
}

describe.each([
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
])("Command Center archived rows hold still on $name", ({ width, height }) => {
  let first: PendingRequest[];
  let second: PendingRequest[];

  beforeEach(async () => {
    await page.viewport(width, height);
    await expect.poll(() => Dimensions.get("window").width).toBe(width);
    first = [];
    second = [];
    syncTestHosts([SERVER_ID, SECOND_SERVER_ID]);
    await waitFor(() => {
      const sessions = useSessionStore.getState().sessions;
      expect(sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true);
      expect(sessions[SECOND_SERVER_ID]?.hasRestoredCachedDirectory).toBe(true);
    });
    await connectHost(SERVER_ID, first);
    await connectHost(SECOND_SERVER_ID, second);
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: true,
      commandCenterTab: "workspaces",
      commandCenterSublist: null,
    });
  });

  afterEach(() => {
    routerState.pathname = "/";
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: false,
      commandCenterTab: "all",
      commandCenterSublist: null,
    });
    syncTestHosts([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().clearSession(SECOND_SERVER_ID);
    cleanup();
    queryClient.clear();
  });

  /** Opens Command Center and types `query`. A host given `heads` has sent its head. */
  async function openAndType(
    query: string,
    heads: { first?: ArchivedWorkspacePayload[]; second?: ArchivedWorkspacePayload[] } = {},
  ) {
    if (heads.first) keepArchiveHead(SERVER_ID, heads.first);
    if (heads.second) keepArchiveHead(SECOND_SERVER_ID, heads.second);
    const view = mountCommandCenter();
    await userEvent.fill(await view.findByTestId("command-center-input"), query);
    await waitForAsk(first, query);
    await frames(2);
    return view;
  }

  it("no placed row moves while one host answers after 280 ms", async () => {
    const view = await openAndType("billing", {
      first: [archivedPayload("in-head", "Billing cleanup", "2026-12-01T10:00:00.000Z")],
    });
    await view.findByTestId(rowTestId(SERVER_ID, "in-head"));

    const geometry = await recordRowGeometry(async () => {
      await new Promise((resolve) => setTimeout(resolve, 280));
      await resolveArchiveRequest(first, "billing", {
        workspaces: [
          archivedPayload("deep", "Billing legacy", "2026-12-03T10:00:00.000Z"),
          archivedPayload("in-head", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
        ],
        hasMore: false,
      });
      await view.findByTestId(rowTestId(SERVER_ID, "deep"));
    });

    expectEveryPlacedRowHeld(geometry);
  });

  it.each([
    { order: "the first host, then the second" },
    { order: "the second host, then the first" },
  ])("no placed row moves while two hosts answer: $order", async ({ order }) => {
    const view = await openAndType("billing");
    await waitForAsk(second, "billing");
    const answers = [
      {
        requests: first,
        id: rowTestId(SERVER_ID, "newer"),
        payload: archivedPayload("newer", "Billing newer", "2026-12-03T10:00:00.000Z"),
      },
      {
        requests: second,
        id: rowTestId(SECOND_SERVER_ID, "older"),
        payload: archivedPayload("older", "Billing older", "2026-12-01T10:00:00.000Z"),
      },
    ];
    if (order.startsWith("the second")) answers.reverse();

    const geometry = await recordRowGeometry(async () => {
      for (const answer of answers) {
        await resolveArchiveRequest(answer.requests, "billing", {
          workspaces: [answer.payload],
          hasMore: false,
        });
        await view.findByTestId(answer.id);
        await frames(3);
      }
    });

    expectEveryPlacedRowHeld(geometry);
  });

  it("no placed row moves when one host fails", async () => {
    const view = await openAndType("billing");
    await waitForAsk(second, "billing");

    const geometry = await recordRowGeometry(async () => {
      await resolveArchiveRequest(second, "billing", {
        workspaces: [archivedPayload("answered", "Billing answered", "2026-12-01T10:00:00.000Z")],
        hasMore: false,
      });
      await view.findByTestId(rowTestId(SECOND_SERVER_ID, "answered"));
      await failArchiveRequest(first, "billing", "Host offline");
      await view.findByTestId("command-center-search-error");
    });

    expectEveryPlacedRowHeld(geometry);
  });

  it("a placed row keeps its height when the host names a closer agent", async () => {
    const inHead = archivedPayload("in-head", "Rebilling cleanup", "2026-12-01T10:00:00.000Z", [
      "Notes",
    ]);
    const view = await openAndType("billing", { first: [inHead] });
    await view.findByTestId(rowTestId(SERVER_ID, "in-head"));

    const geometry = await recordRowGeometry(async () => {
      await resolveArchiveRequest(first, "billing", {
        workspaces: [
          archivedPayload("in-head", "Rebilling cleanup", "2026-12-01T10:00:00.000Z", [
            "Notes",
            "Billing audit",
          ]),
          archivedPayload("deep", "Billing legacy", "2026-11-01T10:00:00.000Z"),
        ],
        hasMore: false,
      });
      await view.findByTestId(rowTestId(SERVER_ID, "deep"));
    });

    expectEveryPlacedRowHeld(geometry);
  });

  it("a query that extends the previous one places the host's answer below the rows it kept", async () => {
    const view = await openAndType("bil");
    await resolveArchiveRequest(first, "bil", {
      workspaces: [archivedPayload("kept", "Billing kept", "2026-12-01T10:00:00.000Z")],
      hasMore: false,
    });
    await view.findByTestId(rowTestId(SERVER_ID, "kept"));
    await userEvent.fill(view.getByTestId("command-center-input"), "bill");
    await waitForAsk(first, "bill");
    await frames(2);

    const geometry = await recordRowGeometry(async () => {
      await resolveArchiveRequest(first, "bill", {
        workspaces: [
          archivedPayload("newer", "Billing newer", "2026-12-03T10:00:00.000Z"),
          archivedPayload("kept", "Billing kept", "2026-12-01T10:00:00.000Z"),
        ],
        hasMore: false,
      });
      await view.findByTestId(rowTestId(SERVER_ID, "newer"));
    });

    expectEveryPlacedRowHeld(geometry);
  });

  it("a host that comes online while Archived is open adds its archive below the rows placed", async () => {
    setHostRuntimeState(SECOND_SERVER_ID, { connectionStatus: "connecting" });
    useKeyboardShortcutsStore.setState({ commandCenterTab: "archived" });
    const view = mountCommandCenter();
    const placed = [archivedPayload("placed", "Billing cleanup", "2026-12-01T10:00:00.000Z")];
    await resolveArchiveRequest(first, undefined, { workspaces: placed, hasMore: false });
    await view.findByTestId(rowTestId(SERVER_ID, "placed"));

    const geometry = await recordRowGeometry(async () => {
      bringOnline(SECOND_SERVER_ID);
      await waitForAsk(second, undefined);
      await frames(2);
      // While the new host is asked, the list stays as it was.
      expect(view.queryByTestId("command-center-archived-skeleton")).toBeNull();
      expect(view.getByTestId(rowTestId(SERVER_ID, "placed"))).toBeTruthy();

      await resolveArchiveRequest(second, undefined, {
        workspaces: [archivedPayload("arrived", "Receipts export", "2026-12-02T10:00:00.000Z")],
        hasMore: false,
      });
      await resolveArchiveRequest(first, undefined, { workspaces: placed, hasMore: false });
      await view.findByTestId(rowTestId(SECOND_SERVER_ID, "arrived"));
    });

    expectEveryPlacedRowHeld(geometry);
  });

  it("on Archived inside a workspace, workspaces answering before agents never push rows down", async () => {
    const agentRequests: AgentHistoryRequest[] = [];
    await connectHost(SERVER_ID, first, { fetchAgentHistory: recordAgentHistory(agentRequests) });
    routerState.pathname = buildHostWorkspaceRoute(SERVER_ID, "active-1");
    useKeyboardShortcutsStore.setState({ commandCenterTab: "archived" });

    const view = mountCommandCenter();
    await resolveArchiveRequest(first, undefined, { workspaces: [], hasMore: false });
    await resolveArchiveRequest(second, undefined, { workspaces: [], hasMore: false });
    await waitFor(() => expect(agentRequests).toHaveLength(1));
    // The Archived tab may send a second latest-list request of its own.
    await frames(2);
    await answerLatestLists([...first, ...second]);
    await answerAgentHistory(agentRequests, undefined, [
      archivedAgentEntry("docs-agent", "Docs cleanup"),
    ]);
    await view.findByTestId("command-center-archived-agent-docs-agent");

    await userEvent.fill(view.getByTestId("command-center-input"), "audit");
    await waitForAsk(first, "audit");
    await waitFor(() =>
      expect(agentRequests).toContainEqual(expect.objectContaining({ search: "audit" })),
    );
    await frames(2);

    const geometry = await recordRowGeometry(async () => {
      await resolveArchiveRequest(first, "audit", {
        workspaces: [archivedPayload("audit-ws", "Audit dashboard", "2026-12-01T10:00:00.000Z")],
        hasMore: false,
      });
      await resolveArchiveRequest(second, "audit", { workspaces: [], hasMore: false });
      await frames(3);
      await answerAgentHistory(agentRequests, "audit", [
        archivedAgentEntry("audit-agent", "Audit invoices"),
      ]);
      await view.findByTestId("command-center-archived-agent-audit-agent");
      await view.findByTestId(rowTestId(SERVER_ID, "audit-ws"));
    });

    expectEveryPlacedRowHeld(geometry);
  });
});

const NEW_AGENT: CommandCenterContribution = {
  id: "test.new-agent",
  group: "actions",
  groupRank: 0,
  rank: 0,
  keywords: [],
  visibility: "always",
  presentation: { kind: "action", title: "New agent", testId: "command-center-test-new-agent" },
  run: () => {},
};
const SCREEN_ACTIONS = [NEW_AGENT];

/** The screen beneath Command Center, offering one action as a workspace screen would. */
function ScreenWithActions() {
  useCommandCenterActions({ sourceId: "test-screen", enabled: true, actions: SCREEN_ACTIONS });
  return null;
}

function recentWorkspace(id: string, name: string, at: string): WorkspaceDescriptor {
  return { ...activeWorkspaceDescriptor(), id, name, statusEnteredAt: new Date(at) };
}

/** Five archived workspaces, latest first. */
const ARCHIVED_HEAD = [
  archivedPayload("arch-1", "Billing cleanup", "2026-12-05T10:00:00.000Z"),
  archivedPayload("arch-2", "Receipt export", "2026-12-04T10:00:00.000Z"),
  archivedPayload("arch-3", "Docs refresh", "2026-12-03T10:00:00.000Z"),
  archivedPayload("arch-4", "Old spike", "2026-12-02T10:00:00.000Z"),
  archivedPayload("arch-5", "Older spike", "2026-12-01T10:00:00.000Z"),
];

/** Eight archived agents, latest first. */
const ARCHIVED_AGENTS = Array.from({ length: 8 }, (_, index) =>
  archivedAgentEntry(`agent-${index}`, `Agent ${index}`),
);

async function hostSends(head: KeptArchiveHead, workspaces: ArchivedWorkspacePayload[]) {
  act(() => {
    head.sends(workspaces);
  });
}

/** The host lists archived agents when the test answers, and the user is inside `active-1`. */
async function connectAgentHistory(requests: PendingRequest[]): Promise<AgentHistoryPageRequest[]> {
  const pages: AgentHistoryPageRequest[] = [];
  await connectHost(SERVER_ID, requests, { fetchAgentHistory: recordAgentHistoryPages(pages) });
  routerState.pathname = buildHostWorkspaceRoute(SERVER_ID, "active-1");
  return pages;
}

async function answerAgents(pages: AgentHistoryPageRequest[], hasMore = false) {
  await waitFor(() => expect(pages.length).toBeGreaterThan(0));
  await act(async () => {
    pages.at(-1)!.resolve({
      entries: ARCHIVED_AGENTS,
      pageInfo: { hasMore, nextCursor: hasMore ? "page-2" : null, prevCursor: null },
    });
  });
}

function agentRow(view: ReturnType<typeof mountCommandCenter>, index: number) {
  return view.queryByTestId(`command-center-archived-agent-agent-${index}`);
}

async function waitForAgentRow(view: ReturnType<typeof mountCommandCenter>, index: number) {
  await waitFor(() => expect(agentRow(view, index)).toBeTruthy());
}

function topOf(element: Element) {
  return element.getBoundingClientRect().top;
}

describe.each([
  { name: "desktop", width: 1280, height: 800, direction: "top-down" as const },
  { name: "phone", width: 390, height: 844, direction: "bottom-up" as const },
])("Command Center archived previews on $name", ({ width, height, direction }) => {
  let requests: PendingRequest[];
  let restores: { workspaceId: string; finish(): void }[];

  beforeEach(async () => {
    await page.viewport(width, height);
    await expect.poll(() => Dimensions.get("window").width).toBe(width);
    requests = [];
    restores = [];
    syncTestHosts([SERVER_ID]);
    await waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
    const active = new Map([
      ["active-1", activeWorkspaceDescriptor()],
      ["active-2", recentWorkspace("active-2", "Payments", "2026-12-02T09:00:00.000Z")],
      ["active-3", recentWorkspace("active-3", "Onboarding", "2026-12-02T08:00:00.000Z")],
      ["active-4", recentWorkspace("active-4", "Search", "2026-12-02T07:00:00.000Z")],
    ]);
    await connectHost(
      SERVER_ID,
      requests,
      {
        // Restoring answers when the test says; the host then reports the workspace active.
        restoreWorkspace: (workspaceId: string) =>
          new Promise<void>((resolve) => {
            restores.push({
              workspaceId,
              finish: () => {
                const restored = ARCHIVED_HEAD.find((each) => each.workspaceId === workspaceId)!;
                active.set(
                  workspaceId,
                  recentWorkspace(workspaceId, restored.name, "2026-12-01T00:00:00.000Z"),
                );
                seedSessionWorkspaces(SERVER_ID, new Map(active));
                resolve();
              },
            });
          }),
      },
      [...active.values()],
    );
    useSidebarViewStore.setState({ showBackground: false });
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: false,
      commandCenterTab: "all",
      commandCenterSublist: null,
    });
  });

  afterEach(() => {
    routerState.pathname = "/";
    useKeyboardShortcutsStore.getState().setCommandCenterOpen(false);
    useKeyboardShortcutsStore.setState({ commandCenterTab: "all", commandCenterSublist: null });
    useSidebarViewStore.setState({ showBackground: false });
    syncTestHosts([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    cleanup();
    queryClient.clear();
  });

  /**
   * The app keeps Command Center mounted, so the heads are in memory before the user opens it. A
   * phone shows it as the bottom sheet, its rows nearest the thumb.
   */
  async function mountClosed() {
    const view = mountCommandCenter(<ScreenWithActions />, {
      compactBottomSheet: direction === "bottom-up",
    });
    await frames(3);
    return view;
  }

  function openOn(tab: "all" | "workspaces" | "archived") {
    act(() => {
      useKeyboardShortcutsStore.getState().setCommandCenterOpen(true, { tab });
    });
  }

  function restoredIds() {
    return restores.map((each) => each.workspaceId);
  }

  /** Each element is further from the field than the one before it. */
  function expectAwayFromField(elements: Element[]) {
    const tops = elements.map(topOf);
    const sorted = [...tops].sort((a, b) => (direction === "top-down" ? a - b : b - a));
    expect(tops).toEqual(sorted);
  }

  it("All opens on the two latest archived workspaces with Unarchive, then Show all archived, before the actions", async () => {
    keepArchiveHead(SERVER_ID, ARCHIVED_HEAD);
    const view = await mountClosed();
    openOn("all");

    // In the frame Command Center opens.
    const latest = view.getByTestId(rowTestId(SERVER_ID, "arch-1"));
    const second = view.getByTestId(rowTestId(SERVER_ID, "arch-2"));
    const showAll = view.getByTestId("command-center-show-all-archived");
    const newAgent = view.getByTestId("command-center-test-new-agent");
    expect(view.queryByTestId(rowTestId(SERVER_ID, "arch-3"))).toBeNull();
    expect(view.getByText("Recently archived")).toBeTruthy();
    expect(view.getByTestId(`command-center-unarchive-${SERVER_ID}:arch-1`)).toBeTruthy();
    expect(view.getByTestId(`command-center-unarchive-${SERVER_ID}:arch-2`)).toBeTruthy();
    expect(showAll.textContent).toContain("Show all archived");

    const recent = view.getByTestId(rowTestId(SERVER_ID, "active-2"));
    expectAwayFromField([recent, latest, second, showAll, newAgent]);
    // Show all is an action row's height.
    expect(second.getBoundingClientRect().height).toBe(latest.getBoundingClientRect().height);
    expect(showAll.getBoundingClientRect().height).toBe(newAgent.getBoundingClientRect().height);
    if (direction === "top-down") {
      // Row heights scale from the test theme's base size (pinned at 16 in the
      // unistyles stub); derive the expectation from the same metrics function
      // the component uses instead of pinning the baseline-size numbers.
      const desktopMetrics = getCommandCenterListMetrics(16, false);
      expect(latest.getBoundingClientRect().height).toBe(desktopMetrics.twoLineRow);
      expect(showAll.getBoundingClientRect().height).toBe(desktopMetrics.singleLineRow);
    }
  });

  it("a workspace archived elsewhere while Command Center is open does not enter, and no row moves", async () => {
    const head = keepArchiveHead(SERVER_ID, ARCHIVED_HEAD.slice(1));
    const view = await mountClosed();
    openOn("all");
    const newAgent = view.getByTestId("command-center-test-new-agent");
    const newAgentTop = topOf(newAgent);

    const geometry = await recordRowGeometry(() => hostSends(head, ARCHIVED_HEAD));

    expectEveryPlacedRowHeld(geometry);
    expect(view.queryByTestId(rowTestId(SERVER_ID, "arch-1"))).toBeNull();
    expect(topOf(newAgent)).toBe(newAgentTop);

    // Clearing the field takes the latest again.
    const input = view.getByTestId("command-center-input");
    await userEvent.fill(input, "x");
    await userEvent.clear(input);
    await view.findByTestId(rowTestId(SERVER_ID, "arch-1"));
  });

  it("Unarchive from All restores in the row, then the next older one takes the last slot and the actions keep their place", async () => {
    keepArchiveHead(SERVER_ID, ARCHIVED_HEAD);
    const view = await mountClosed();
    openOn("all");
    const showAll = view.getByTestId("command-center-show-all-archived");
    const newAgent = view.getByTestId("command-center-test-new-agent");
    const showAllTop = topOf(showAll);
    const newAgentTop = topOf(newAgent);

    const button = view.getByTestId(`command-center-unarchive-${SERVER_ID}:arch-1`);
    await userEvent.click(button);
    await waitFor(() => expect(restoredIds()).toEqual(["arch-1"]));
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(view.getByTestId("command-center-panel")).toBeTruthy();

    act(() => {
      restores[0]!.finish();
    });
    await waitFor(() => expect(view.queryByTestId(rowTestId(SERVER_ID, "arch-1"))).toBeNull());
    expect(view.getByTestId(rowTestId(SERVER_ID, "arch-2"))).toBeTruthy();
    expect(view.getByTestId(rowTestId(SERVER_ID, "arch-3"))).toBeTruthy();
    expect(topOf(view.getByTestId("command-center-show-all-archived"))).toBe(showAllTop);
    expect(topOf(view.getByTestId("command-center-test-new-agent"))).toBe(newAgentTop);
  });

  it("Workspaces ends on the three latest archived workspaces, and Show all archived switches to Archived", async () => {
    keepArchiveHead(SERVER_ID, ARCHIVED_HEAD);
    const view = await mountClosed();
    openOn("workspaces");

    for (const id of ["arch-1", "arch-2", "arch-3"]) {
      expect(view.getByTestId(rowTestId(SERVER_ID, id))).toBeTruthy();
    }
    expect(view.queryByTestId(rowTestId(SERVER_ID, "arch-4"))).toBeNull();
    expect(view.getByText("Archived workspaces")).toBeTruthy();

    await userEvent.click(view.getByTestId("command-center-show-all-archived"));
    expect(useKeyboardShortcutsStore.getState().commandCenterTab).toBe("archived");
    expect(view.getByTestId("command-center-panel")).toBeTruthy();
  });

  it("a host that keeps no archive heads adds no archived section", async () => {
    const view = await mountClosed();
    openOn("all");
    await view.findByTestId("command-center-test-new-agent");
    expect(view.queryByText("Recently archived")).toBeNull();
    expect(view.queryByTestId("command-center-show-all-archived")).toBeNull();
  });

  it("background workspaces appear only when the sidebar shows background workspaces", async () => {
    keepArchiveHead(SERVER_ID, [
      { ...ARCHIVED_HEAD[0]!, background: true },
      ...ARCHIVED_HEAD.slice(1),
    ]);
    const view = await mountClosed();
    openOn("all");
    expect(view.queryByTestId(rowTestId(SERVER_ID, "arch-1"))).toBeNull();
    expect(view.getByTestId(rowTestId(SERVER_ID, "arch-2"))).toBeTruthy();
    expect(view.getByTestId(rowTestId(SERVER_ID, "arch-3"))).toBeTruthy();

    act(() => {
      useKeyboardShortcutsStore.getState().setCommandCenterOpen(false);
    });
    act(() => {
      useSidebarViewStore.setState({ showBackground: true });
    });
    openOn("all");
    expect(view.getByTestId(rowTestId(SERVER_ID, "arch-1"))).toBeTruthy();
    expect(view.getByTestId(rowTestId(SERVER_ID, "arch-2"))).toBeTruthy();
  });

  it("Archived lists the latest five agents, expands in place, and collapses again on reopen", async () => {
    const pages = await connectAgentHistory(requests);
    const view = await mountClosed();
    openOn("archived");
    await answerLatestLists(requests);
    await answerAgents(pages);

    await waitForAgentRow(view, 4);
    expect(agentRow(view, 5)).toBeNull();
    const showAll = view.getByTestId("command-center-show-all-archived-agents");
    expect(showAll.textContent).toContain("Show all archived agents");
    expectAwayFromField([agentRow(view, 0)!, agentRow(view, 4)!, showAll]);

    await userEvent.click(showAll);
    await waitForAgentRow(view, 5);
    expect(view.queryByTestId("command-center-show-all-archived-agents")).toBeNull();
    expect(view.getByTestId("command-center-panel")).toBeTruthy();

    act(() => {
      useKeyboardShortcutsStore.getState().setCommandCenterOpen(false);
    });
    openOn("archived");
    await answerLatestLists(requests);
    await answerAgents(pages);
    await view.findByTestId("command-center-show-all-archived-agents");
    expect(agentRow(view, 5)).toBeNull();
  });

  it("Archived pages older agents only once the user expanded the list", async () => {
    const pages = await connectAgentHistory(requests);
    const view = await mountClosed();
    openOn("archived");
    await answerLatestLists(requests);
    await answerAgents(pages, true);
    await waitForAgentRow(view, 4);
    const results = view.getByTestId("command-center-results");

    scrollResults(results, "end");
    await frames(3);
    expect(askedCursors(pages)).toEqual([undefined]);

    await userEvent.click(view.getByTestId("command-center-show-all-archived-agents"));
    scrollResults(results, "start");
    await new Promise((resolve) => setTimeout(resolve, 120));
    scrollResults(results, "end");
    await waitFor(() => expect(askedCursors(pages)).toEqual([undefined, "page-2"]));
  });

  it("Show all in the workspace header menu opens Archived already expanded", async () => {
    const pages = await connectAgentHistory(requests);
    const view = await mountClosed();
    act(() => {
      showAllArchivedAgents();
    });
    expect(useKeyboardShortcutsStore.getState().commandCenterTab).toBe("archived");
    await answerLatestLists(requests);
    await answerAgents(pages);
    await waitForAgentRow(view, 5);
    expect(view.queryByTestId("command-center-show-all-archived-agents")).toBeNull();
  });

  it("a typed query on Archived lists every matching agent", async () => {
    const pages = await connectAgentHistory(requests);
    const view = await mountClosed();
    openOn("archived");
    await answerLatestLists(requests);
    await answerAgents(pages);
    await waitForAgentRow(view, 4);

    await userEvent.fill(view.getByTestId("command-center-input"), "Agent");
    await waitForAgentRow(view, 5);
    expect(view.queryByTestId("command-center-show-all-archived-agents")).toBeNull();
  });
});
