import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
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

function createFakeArchiveClient(requests: PendingRequest[]) {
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
      entries: [activeWorkspaceDescriptor()],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    observeWorkspaces: () => ({
      subscriptionId: "workspaces-cc-search",
      ready: Promise.resolve({
        subscriptionId: "workspaces-cc-search",
        entries: [activeWorkspaceDescriptor()],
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
});
