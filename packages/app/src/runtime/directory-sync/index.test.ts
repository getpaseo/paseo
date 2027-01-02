import { DatabaseSync } from "node:sqlite";
import { ReplicaCache } from "@/runtime/replica-cache";
import {
  createSqliteReplicaRowStore,
  type ReplicaSqliteConnection,
  type SqliteValue,
} from "@/runtime/replica-cache/row-store-sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DaemonClient,
  WorkspaceLabelListPayload,
} from "@getpaseo/client/internal/daemon-client";
import type {
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  useSessionStore,
} from "@/stores/session-store";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";
import { deriveProjectPlacementFromCwd } from "@/utils/project-placement";
import { selectWorkspaceDirectoryServerIds } from "@/stores/session-store-hooks/selectors";
import { useWorkspaceLabels } from "@/workspace-labels";
import type { DirectoryCheckpoint, DirectoryReplicaMutation } from "@/runtime/replica-cache";
import {
  DirectoryRefreshSupersededError,
  DirectorySync,
  type DirectoryCheckpointStorage,
} from "./index";

import { subscriptionFixture } from "../subscription-fixture";

type WorkspaceFetchResult = Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>;
type ProjectListResult = Awaited<ReturnType<DaemonClient["listProjects"]>>;
type AgentFetchResult = Awaited<ReturnType<DaemonClient["fetchAgents"]>>;
type WorkspaceScriptsResult = Awaited<ReturnType<DaemonClient["listWorkspaceScripts"]>>;

class FakeDirectoryClient {
  supportsBackgroundWorkspaces(): boolean {
    return false;
  }

  supportsWorkspaceLabels = false;
  listWorkspaceLabelsCalls = 0;
  fetchAgentsCalls = 0;
  observeAgentsCalls = 0;
  lastAgentOptions: unknown;
  fetchWorkspacesCalls = 0;
  observeWorkspacesCalls = 0;
  lastWorkspaceOptions: unknown;
  listProjectsCalls = 0;
  lastProjectOptions: unknown;
  projectResult: ProjectListResult | null = null;
  readonly listSnapshots: Promise<unknown>[] = [];
  private pendingAgentFetch: Promise<AgentFetchResult> | null = null;
  private pendingWorkspaceFetch: Promise<WorkspaceFetchResult> | null = null;
  private pendingProjectFetch: Promise<ProjectListResult> | null = null;
  private readonly handlers = new Map<
    SessionOutboundMessage["type"],
    Set<(message: SessionOutboundMessage) => void>
  >();

  on<TType extends SessionOutboundMessage["type"]>(
    type: TType,
    handler: (message: Extract<SessionOutboundMessage, { type: TType }>) => void,
  ): () => void {
    const handlers = this.handlers.get(type) ?? new Set();
    const registered = handler as unknown as (message: SessionOutboundMessage) => void;
    handlers.add(registered);
    this.handlers.set(type, handlers);
    return () => handlers.delete(registered);
  }

  private readonly rawListeners = new Set<(message: SessionOutboundMessage) => void>();
  private readonly replyWaiters = new Map<string, () => void>();

  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void {
    this.rawListeners.add(handler);
    return () => this.rawListeners.delete(handler);
  }

  /** Resolves when a reply carrying `requestId` arrives, after every listener saw it. */
  awaitReply(requestId: string): Promise<void> {
    return new Promise((resolve) => this.replyWaiters.set(requestId, resolve));
  }

  emit<TType extends SessionOutboundMessage["type"]>(
    message: Extract<SessionOutboundMessage, { type: TType }>,
  ): void {
    for (const listener of this.rawListeners) listener(message);
    for (const handler of this.handlers.get(message.type) ?? []) handler(message);
    if (!("payload" in message)) return;
    const requestId = (message.payload as { requestId?: unknown }).requestId;
    if (typeof requestId !== "string") return;
    this.replyWaiters.get(requestId)?.();
    this.replyWaiters.delete(requestId);
  }

  holdWorkspaceFetch(): (result: WorkspaceFetchResult) => void {
    let complete!: (result: WorkspaceFetchResult) => void;
    this.pendingWorkspaceFetch = new Promise((resolve) => {
      complete = resolve;
    });
    return complete;
  }

  holdAgentFetch(): (result: AgentFetchResult) => void {
    let complete!: (result: AgentFetchResult) => void;
    this.pendingAgentFetch = new Promise((resolve) => {
      complete = resolve;
    });
    return complete;
  }

  holdProjectFetch(): (result: ProjectListResult) => void {
    let complete!: (result: ProjectListResult) => void;
    this.pendingProjectFetch = new Promise((resolve) => {
      complete = resolve;
    });
    return complete;
  }

  async fetchAgents(options?: unknown): Promise<Awaited<ReturnType<DaemonClient["fetchAgents"]>>> {
    this.fetchAgentsCalls += 1;
    this.lastAgentOptions = options;
    if (this.pendingAgentFetch) {
      const pending = this.pendingAgentFetch;
      this.pendingAgentFetch = null;
      return pending;
    }
    return {
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    };
  }

  async fetchWorkspaces(options?: unknown): Promise<WorkspaceFetchResult> {
    this.fetchWorkspacesCalls += 1;
    this.lastWorkspaceOptions = options;
    if (this.pendingWorkspaceFetch) {
      const pending = this.pendingWorkspaceFetch;
      this.pendingWorkspaceFetch = null;
      return pending;
    }
    return {
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    };
  }

  async listProjects(options?: unknown): Promise<ProjectListResult> {
    this.listProjectsCalls += 1;
    this.lastProjectOptions = options;
    if (this.pendingProjectFetch) {
      const pending = this.pendingProjectFetch;
      this.pendingProjectFetch = null;
      return pending;
    }
    if (this.projectResult) return this.projectResult;
    return {
      requestId: "projects",
      projects: [
        {
          projectId: "project-1",
          projectKey: "remote:github.com/acme/app",
          projectDisplayName: "acme/app",
          projectRootPath: "/repo/app",
          projectKind: "git",
        },
      ],
    };
  }

  observeAgents(options: Parameters<DaemonClient["observeAgents"]>[0]) {
    this.observeAgentsCalls += 1;
    const subscription = subscriptionFixture(
      this.fetchAgents({ ...options, subscribe: {} }),
      (receive) => this.on("agent_update", receive),
    );
    this.listSnapshots.push(subscription.ready);
    return subscription;
  }

  observeWorkspaces(options: Parameters<DaemonClient["observeWorkspaces"]>[0]) {
    this.observeWorkspacesCalls += 1;
    const subscription = subscriptionFixture(this.fetchWorkspaces(options), (receive) =>
      this.on("workspace_update", receive),
    );
    this.listSnapshots.push(subscription.ready);
    return subscription;
  }

  private readonly eventObservations: Array<readonly SessionOutboundMessage["type"][]> = [];
  private readonly eventObservationFailures: Error[] = [];

  failNextEventObservation(error: Error): void {
    this.eventObservationFailures.push(error);
  }

  eventObservationTypes(): string[][] {
    return this.eventObservations.map((events) => [...events]);
  }

  observeEvents(events: readonly SessionOutboundMessage["type"][]) {
    this.eventObservations.push([...events]);
    const failure = this.eventObservationFailures.shift();
    if (failure) {
      const subscription = subscriptionFixture(Promise.reject(failure), () => () => {});
      void subscription.ready.catch(() => undefined);
      return subscription;
    }
    return subscriptionFixture(Promise.resolve({ events }), (receive) => {
      const stops = events.map((event) => this.on(event, receive));
      return () => stops.forEach((stop) => stop());
    });
  }

  observeWorkspaceLabels() {
    return subscriptionFixture(this.listWorkspaceLabels(), () => () => {});
  }

  async listWorkspaceLabels(): Promise<WorkspaceLabelListPayload> {
    this.listWorkspaceLabelsCalls += 1;
    return {
      requestId: "workspace-labels",
      labels: [{ name: "Urgent", color: "red" }],
      sync: { mode: "snapshot", removals: [], generation: "generation-1", headSeq: 0 },
    };
  }

  listWorkspaceScriptsCalls = 0;
  workspaceScripts: WorkspaceScriptsResult["scripts"] = [];

  async listWorkspaceScripts(workspaceId: string): Promise<WorkspaceScriptsResult> {
    this.listWorkspaceScriptsCalls += 1;
    return { requestId: "scripts", workspaceId, scripts: this.workspaceScripts, error: null };
  }

  getLastServerInfoMessage() {
    return this.supportsWorkspaceLabels ? { features: { workspaceLabels: true } } : null;
  }
}

const serverIds = new Set<string>();

const NOOP_DIRECTORY_CALLBACKS = {
  markAgentLoading: () => undefined,
  markAgentReady: () => undefined,
  markAgentError: () => undefined,
};

function onlineConnection(client: FakeDirectoryClient) {
  return {
    client: client as unknown as DaemonClient,
    status: "online" as const,
    source: { clientGeneration: 1, connectionEpoch: 1 },
  };
}

function createDirectory(
  serverId: string,
  options?: { workspaceLabels?: boolean },
): {
  client: FakeDirectoryClient;
  directory: DirectorySync;
} {
  serverIds.add(serverId);
  const client = new FakeDirectoryClient();
  client.supportsWorkspaceLabels = options?.workspaceLabels === true;
  const directory = new DirectorySync(serverId, NOOP_DIRECTORY_CALLBACKS);
  directory.connectionChanged(onlineConnection(client));
  return { client, directory };
}

function createAgentSnapshot(
  id: string,
  overrides: Partial<AgentFetchResult["entries"][number]["agent"]> = {},
): AgentFetchResult["entries"][number]["agent"] {
  return {
    id,
    provider: "codex",
    cwd: "/repo",
    model: null,
    createdAt: "2026-08-26T00:00:00.000Z",
    updatedAt: "2026-08-26T00:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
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
    title: "Cached",
    labels: {},
    metadata: {},
    ...overrides,
  };
}

function createAgent(serverId: string, id: string) {
  return {
    ...normalizeAgentSnapshot(createAgentSnapshot(id), serverId),
    projectPlacement: null,
  };
}

function createWorkspaceEntry(id: string): WorkspaceFetchResult["entries"][number] {
  return {
    id,
    projectId: "snapshot-project",
    projectDisplayName: "Snapshot project",
    projectRootPath: "/repo",
    workspaceDirectory: `/repo/${id}`,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

afterEach(() => {
  for (const serverId of serverIds) useSessionStore.getState().clearSession(serverId);
  serverIds.clear();
  useWorkspaceLabels.setState({ hosts: {} });
});

describe("DirectorySync session readiness", () => {
  function createCachedDirectory(
    serverId: string,
    readDirectory: DirectoryCheckpointStorage["readDirectory"] | null,
  ): DirectorySync {
    serverIds.add(serverId);
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      readDirectory
        ? {
            readAgent: async () => undefined,
            readWorkspace: async () => undefined,
            readDirectory,
            commitDirectoryMutations: () => undefined,
          }
        : undefined,
    );
    useSessionStore.getState().initializeSession(serverId, null, 0);
    return directory;
  }

  const hasRestoredCachedDirectory = (serverId: string) =>
    useSessionStore.getState().sessions[serverId]?.hasRestoredCachedDirectory;

  it("records the cached directory as restored once its read settles, even when it is empty", async () => {
    let finishRead: (
      value: Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>,
    ) => void = () => undefined;
    const read = new Promise<Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>>(
      (resolve) => {
        finishRead = resolve;
      },
    );
    const directory = createCachedDirectory("restoring-empty-cache", () => read);

    const restored = directory.restoreCachedDirectory();
    expect(hasRestoredCachedDirectory("restoring-empty-cache")).toBe(false);

    finishRead({ agents: new Map(), workspaces: new Map(), projects: new Map() });
    await restored;
    expect(hasRestoredCachedDirectory("restoring-empty-cache")).toBe(true);
    expect(
      useSessionStore.getState().sessions["restoring-empty-cache"]?.hasWorkspaceDirectorySnapshot,
    ).toBe(false);
    directory.dispose();
  });

  it("marks a workspace directory snapshot available when an empty cache has both workspace and project checkpoints", async () => {
    const directory = createCachedDirectory("restoring-empty-checkpoint", async () => ({
      agents: new Map(),
      workspaces: new Map(),
      projects: new Map(),
      checkpoint: {
        workspaces: { generation: "gen-1", afterSeq: 0 },
        projects: { generation: "gen-1", afterSeq: 0 },
      },
    }));

    await directory.restoreCachedDirectory();

    const session = useSessionStore.getState().sessions["restoring-empty-checkpoint"];
    expect(session?.hasRestoredCachedDirectory).toBe(true);
    expect(session?.hasWorkspaceDirectorySnapshot).toBe(true);
    directory.dispose();
  });

  it("does not mark an empty cache as a valid snapshot when schema invalidation stripped either workspace or project checkpoint", async () => {
    const invalidatedWorkspaces = createCachedDirectory("invalidated-ws-cache", async () => ({
      agents: new Map(),
      workspaces: new Map(),
      projects: new Map(),
      checkpoint: { projects: { generation: "gen-1", afterSeq: 0 } },
    }));
    await invalidatedWorkspaces.restoreCachedDirectory();
    expect(
      useSessionStore.getState().sessions["invalidated-ws-cache"]?.hasRestoredCachedDirectory,
    ).toBe(true);
    expect(
      useSessionStore.getState().sessions["invalidated-ws-cache"]?.hasWorkspaceDirectorySnapshot,
    ).toBe(false);
    invalidatedWorkspaces.dispose();

    const invalidatedProjects = createCachedDirectory("invalidated-prj-cache", async () => ({
      agents: new Map(),
      workspaces: new Map(),
      projects: new Map(),
      checkpoint: { workspaces: { generation: "gen-1", afterSeq: 0 } },
    }));
    await invalidatedProjects.restoreCachedDirectory();
    expect(
      useSessionStore.getState().sessions["invalidated-prj-cache"]?.hasRestoredCachedDirectory,
    ).toBe(true);
    expect(
      useSessionStore.getState().sessions["invalidated-prj-cache"]?.hasWorkspaceDirectorySnapshot,
    ).toBe(false);
    invalidatedProjects.dispose();
  });

  it("records the cached directory as restored when its read fails", async () => {
    const directory = createCachedDirectory("failed-cache-read", async () => {
      throw new Error("storage unavailable");
    });

    await directory.restoreCachedDirectory().catch(() => undefined);

    expect(hasRestoredCachedDirectory("failed-cache-read")).toBe(true);
    directory.dispose();
  });

  it("records a host without cache storage as restored", async () => {
    const directory = createCachedDirectory("no-cache-storage", null);

    await directory.restoreCachedDirectory();

    expect(hasRestoredCachedDirectory("no-cache-storage")).toBe(true);
    directory.dispose();
  });

  it("restores the cached directory before network demand", async () => {
    const serverId = "offline-cached-directory";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: "cached-workspace",
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      workspaceDirectory: "/repo/cached",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "cached",
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const cachedProject = normalizeProjectDescriptor({
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      projectKind: "git",
    });
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map([[cachedWorkspace.id, cachedWorkspace]]),
          projects: new Map([[cachedProject.projectId, cachedProject]]),
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);

    await directory.restoreCachedDirectory();

    expect(
      useSessionStore.getState().sessions[serverId]?.workspaces.get(cachedWorkspace.id),
    ).toEqual(cachedWorkspace);
    expect(selectWorkspaceDirectoryServerIds(useSessionStore.getState(), [serverId])).toEqual([
      serverId,
    ]);
    expect(client.fetchAgentsCalls).toBe(0);
    expect(client.fetchWorkspacesCalls).toBe(0);
    directory.dispose();
  });

  it("prepares a cached agent workspace route without sidebar demand", async () => {
    const serverId = "cached-agent-route";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedAgent = createAgent(serverId, "agent-1");
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: "workspace-1",
      projectId: "project-1",
      projectDisplayName: "Paseo",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    cachedAgent.workspaceId = cachedWorkspace.id;
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => cachedAgent,
        readWorkspace: async () => ({ workspace: cachedWorkspace }),
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);

    await directory.prepareAgentRoute(cachedAgent.id);

    const session = useSessionStore.getState().sessions[serverId];
    expect(session?.hasHydratedAgents).toBe(false);
    expect(session?.hasWorkspaceDirectorySnapshot).toBe(false);
    expect(session?.agents.get(cachedAgent.id)).toEqual(cachedAgent);
    expect(session?.workspaces.get(cachedWorkspace.id)).toEqual(cachedWorkspace);
    expect(client.fetchAgentsCalls).toBe(0);
    expect(client.fetchWorkspacesCalls).toBe(0);
    directory.dispose();
  });

  it("persists accepted script status updates through the directory owner", async () => {
    const serverId = "script-status-owner";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const commits: DirectoryReplicaMutation[][] = [];
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
        }),
        commitDirectoryMutations: (_serverId, mutations) => commits.push([...mutations]),
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const workspace = normalizeWorkspaceDescriptor({
      id: "workspace-1",
      projectId: "project-1",
      projectDisplayName: "Paseo",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "running",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });
    directory.setDemand({}, true);
    await directory.refreshDemand();
    directory.acceptWorkspaces([workspace]);
    commits.length = 0;

    client.emit({
      type: "script_status_update",
      payload: {
        workspaceId: workspace.id,
        scripts: [
          {
            scriptName: "web",
            type: "service",
            hostname: "web.paseo.localhost",
            port: 3000,
            proxyUrl: "http://web.paseo.localhost:6767",
            lifecycle: "running",
            health: "healthy",
            exitCode: null,
            terminalId: null,
          },
        ],
      },
    });

    expect(
      useSessionStore.getState().sessions[serverId]?.workspaces.get(workspace.id)?.scripts[0]
        ?.lifecycle,
    ).toBe("running");
    const persisted = commits
      .flat()
      .find(
        (
          mutation,
        ): mutation is Extract<DirectoryReplicaMutation, { kind: "workspace"; type: "upsert" }> =>
          mutation.kind === "workspace" &&
          mutation.type === "upsert" &&
          mutation.id === workspace.id,
      );
    expect(persisted?.value.scripts[0]?.lifecycle).toBe("running");
    directory.dispose();
  });

  it("keeps a workspace's script status live without demanding the directory", async () => {
    const serverId = "script-status-demand";
    const { client, directory } = createDirectory(serverId);
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
    const workspace = normalizeWorkspaceDescriptor({
      ...createWorkspaceEntry("workspace-1"),
      scripts: [],
    });
    directory.acceptWorkspaces([workspace]);
    const script = {
      scriptName: "worker",
      type: "script" as const,
      hostname: "worker.paseo.localhost",
      port: null,
      proxyUrl: null,
      lifecycle: "running" as const,
      health: null,
      exitCode: null,
      terminalId: "terminal-1",
    };
    const lifecycle = () =>
      useSessionStore.getState().sessions[serverId]?.workspaces.get(workspace.id)?.scripts[0]
        ?.lifecycle;
    client.workspaceScripts = [script];
    const source = {};

    directory.setScriptStatusDemand(source, workspace.id);

    await expect.poll(lifecycle).toBe("running");
    client.emit({
      type: "script_status_update",
      payload: { workspaceId: workspace.id, scripts: [{ ...script, lifecycle: "stopped" }] },
    });
    expect(lifecycle()).toBe("stopped");
    expect(client.fetchAgentsCalls).toBe(0);
    expect(client.fetchWorkspacesCalls).toBe(0);

    directory.setScriptStatusDemand(source, null);
    client.emit({
      type: "script_status_update",
      payload: { workspaceId: workspace.id, scripts: [script] },
    });
    expect(lifecycle()).toBe("stopped");
    directory.dispose();
  });

  it("resubscribes the directory event feed after its bootstrap times out on the same connection", async () => {
    vi.useFakeTimers();
    try {
      const serverId = "directory-events-timeout-retry";
      const { client, directory } = createDirectory(serverId);
      const store = useSessionStore.getState();
      store.initializeSession(serverId, client as unknown as DaemonClient, 1);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true },
      });
      client.failNextEventObservation(
        new Error("No response to session.events.set_subscription.request after 60000ms"),
      );
      directory.setDemand({}, true);
      await directory.refreshDemand();
      await vi.advanceTimersByTimeAsync(0);
      expect(client.eventObservationTypes()).toEqual([
        ["project.update"],
        ["script_status_update"],
      ]);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.eventObservationTypes()).toEqual([
        ["project.update"],
        ["script_status_update"],
        ["project.update"],
      ]);
      directory.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resubscribes the script status feed after its bootstrap times out on the same connection", async () => {
    vi.useFakeTimers();
    try {
      const serverId = "script-status-timeout-retry";
      const { client, directory } = createDirectory(serverId);
      useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
      const workspace = normalizeWorkspaceDescriptor({
        ...createWorkspaceEntry("workspace-1"),
        scripts: [],
      });
      directory.acceptWorkspaces([workspace]);
      const source = {};
      client.failNextEventObservation(
        new Error("No response to session.events.set_subscription.request after 60000ms"),
      );
      directory.setScriptStatusDemand(source, workspace.id);
      expect(client.eventObservationTypes()).toEqual([["script_status_update"]]);

      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.eventObservationTypes()).toEqual([
        ["script_status_update"],
        ["script_status_update"],
      ]);
      expect(client.listWorkspaceScriptsCalls).toBe(1);
      directory.setScriptStatusDemand(source, null);
      directory.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("subscribes to live agent updates when the directory is demanded", async () => {
    const serverId = "demanded-directory-subscription";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });

    await directory.refreshAll();

    expect(client.lastAgentOptions).toMatchObject({ subscribe: {} });
    directory.dispose();
  });

  it("coalesces overlapping route and full-directory demand", async () => {
    const serverId = "coalesced-directory-demand";
    const { client, directory } = createDirectory(serverId);
    const releaseAgents = client.holdAgentFetch();
    const releaseWorkspaces = client.holdWorkspaceFetch();
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });

    directory.setAgentRouteDemand(["agent-1"]);
    directory.setDemand({}, true);
    await expect.poll(() => client.fetchAgentsCalls).toBe(1);
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);

    releaseAgents({
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    releaseWorkspaces({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await directory.refreshDemand();

    expect(client.fetchAgentsCalls).toBe(1);
    expect(client.fetchWorkspacesCalls).toBe(1);
    directory.dispose();
  });

  it.each([
    ["full", "before"],
    ["full", "after"],
    ["route", "before"],
    ["route", "after"],
  ] as const)(
    "restores live directory updates when %s demand returns %s refresh completion",
    async (demand, timing) => {
      const serverId = `released-directory-${demand}-${timing}`;
      const { client, directory } = createDirectory(serverId);
      const store = useSessionStore.getState();
      store.initializeSession(serverId, client as unknown as DaemonClient, 1);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true, projectList: true },
      });
      const source = {};
      function setDemand(demanded: boolean): void {
        if (demand === "full") directory.setDemand(source, demanded);
        else directory.setAgentRouteDemand(demanded ? ["agent-1"] : []);
      }
      const releaseProjects = client.holdProjectFetch();
      const projects: ProjectListResult = { requestId: "projects", projects: [] };

      try {
        setDemand(true);
        const refresh = directory.refreshDemand();
        await expect
          .poll(() => [client.observeAgentsCalls, client.observeWorkspacesCalls])
          .toEqual([1, 1]);

        await Promise.all(client.listSnapshots);
        setDemand(false);
        if (timing === "before") setDemand(true);
        releaseProjects(projects);
        await refresh;
        if (timing === "after") setDemand(true);

        await expect
          .poll(() => [client.observeAgentsCalls, client.observeWorkspacesCalls])
          .toEqual([2, 2]);
        client.emit({
          type: "agent_update",
          payload: {
            kind: "upsert",
            agent: {
              ...projectAgentSnapshot(createAgent(serverId, "agent-1")),
              title: "Live title",
            },
            project: deriveProjectPlacementFromCwd("/repo"),
          },
        });
        client.emit({
          type: "workspace_update",
          payload: {
            kind: "upsert",
            workspace: { ...createWorkspaceEntry("workspace-1"), name: "Live workspace" },
          },
        });

        await expect
          .poll(() => {
            const session = useSessionStore.getState().sessions[serverId];
            return [
              session.agents.get("agent-1")?.title,
              session.workspaces.get("workspace-1")?.name,
            ];
          })
          .toEqual(["Live title", "Live workspace"]);
      } finally {
        directory.dispose();
      }
    },
  );

  it("publishes cached directory data before the authoritative request completes", async () => {
    const serverId = "cached-directory";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const releaseNetwork = client.holdWorkspaceFetch();
    let cacheReads = 0;
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: "cached-workspace",
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      workspaceDirectory: "/repo/cached",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "cached",
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const cachedProject = normalizeProjectDescriptor({
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      projectKind: "git",
    });
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => {
          cacheReads += 1;
          return {
            agents: new Map(),
            workspaces: new Map([[cachedWorkspace.id, cachedWorkspace]]),
            projects: new Map([[cachedProject.projectId, cachedProject]]),
          };
        },
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });

    const refresh = directory.refreshWorkspaces();
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);

    expect(cacheReads).toBe(1);
    expect(
      useSessionStore.getState().sessions[serverId]?.workspaces.get("cached-workspace")?.name,
    ).toBe("cached");

    releaseNetwork({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await refresh;
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.size).toBe(0);
    directory.dispose();
  });

  it("reconciles workspace changes on top of the accepted cached baseline", async () => {
    const serverId = "cached-workspace-changes";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: "cached-workspace",
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      workspaceDirectory: "/repo/cached",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "cached",
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const cachedProject = normalizeProjectDescriptor({
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      projectKind: "git",
    });
    const releaseNetwork = client.holdWorkspaceFetch();
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map([[cachedWorkspace.id, cachedWorkspace]]),
          projects: new Map([[cachedProject.projectId, cachedProject]]),
          checkpoint: { workspaces: { generation: "g", afterSeq: 7 } },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });

    const refresh = directory.refreshWorkspaces();
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    releaseNetwork({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 7, mode: "changes", removals: [] },
    });
    await refresh;

    expect(client.lastWorkspaceOptions).toMatchObject({
      sync: { generation: "g", afterSeq: 7 },
    });
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.has(cachedWorkspace.id)).toBe(
      true,
    );
    directory.dispose();
  });

  function setupCachedWorkspaceRestore(input: {
    serverId: string;
    workspaceId?: string;
    status: WorkspaceDescriptorPayload["status"];
    agents?: ReturnType<typeof createAgent>[];
    checkpoint?: DirectoryCheckpoint;
    projectList?: boolean;
  }) {
    const workspaceId = input.workspaceId ?? "cached-workspace";
    const cursor = { generation: "g", afterSeq: 7 };
    serverIds.add(input.serverId);
    const client = new FakeDirectoryClient();
    const cachedWorkspace = normalizeWorkspaceDescriptor({
      id: workspaceId,
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      workspaceDirectory: "/repo/cached",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "cached",
      status: input.status,
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
    const cachedProject = normalizeProjectDescriptor({
      projectId: "cached-project",
      projectDisplayName: "Cached project",
      projectRootPath: "/repo/cached",
      projectKind: "git",
    });
    const directory = new DirectorySync(input.serverId, NOOP_DIRECTORY_CALLBACKS, {
      readAgent: async () => undefined,
      readWorkspace: async () => undefined,
      readDirectory: async () => ({
        agents: new Map((input.agents ?? []).map((agent) => [agent.id, agent])),
        workspaces: new Map([[cachedWorkspace.id, cachedWorkspace]]),
        projects: new Map([[cachedProject.projectId, cachedProject]]),
        checkpoint: input.checkpoint ?? { workspaces: cursor },
      }),
      commitDirectoryMutations: () => undefined,
    });
    directory.connectionChanged(onlineConnection(client));
    const store = useSessionStore.getState();
    store.initializeSession(input.serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(input.serverId, {
      serverId: input.serverId,
      hostname: null,
      version: "test",
      features: {
        workspaceMultiplicity: true,
        directorySync: true,
        ...(input.projectList ? { projectList: true } : {}),
      },
    });
    return { client, directory, cachedWorkspace, cachedProject, cursor };
  }

  for (const status of ["running", "waiting"] as const) {
    it(`verifies a cached ${status} workspace once instead of trusting its cursor`, async () => {
      const serverId = `cached-workspace-unsent-${status}`;
      const { client, directory, cachedWorkspace, cursor } = setupCachedWorkspaceRestore({
        serverId,
        status,
      });
      const releaseFirstRefresh = client.holdWorkspaceFetch();

      try {
        const firstRefresh = directory.refreshWorkspaces();
        await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
        // The daemon answers the way it does in the field: a cursor at its head leaves nothing to
        // send, while a request without one returns the directory as the daemon holds it.
        const sync = (
          client.lastWorkspaceOptions as { sync?: { generation?: string; afterSeq?: number } }
        ).sync;
        const caughtUp =
          sync?.generation === cursor.generation && sync?.afterSeq === cursor.afterSeq;
        releaseFirstRefresh({
          requestId: "workspaces",
          entries: caughtUp ? [] : [createWorkspaceEntry(cachedWorkspace.id)],
          emptyProjects: [],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          sync: {
            generation: cursor.generation,
            headSeq: cursor.afterSeq,
            mode: caughtUp ? "changes" : "snapshot",
            removals: [],
          },
        });
        await firstRefresh;

        expect(
          useSessionStore.getState().sessions[serverId]?.workspaces.get(cachedWorkspace.id)?.status,
        ).toBe("done");

        // Subsequent refreshes in the same session reuse the refreshed cursor instead of snapshotting again.
        const releaseSecondRefresh = client.holdWorkspaceFetch();
        const secondRefresh = directory.refreshWorkspaces();
        await expect.poll(() => client.fetchWorkspacesCalls).toBe(2);
        expect(client.lastWorkspaceOptions).toMatchObject({ sync: cursor });
        releaseSecondRefresh({
          requestId: "workspaces-2",
          entries: [],
          emptyProjects: [],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          sync: {
            generation: cursor.generation,
            headSeq: cursor.afterSeq,
            mode: "changes",
            removals: [],
          },
        });
        await secondRefresh;
      } finally {
        directory.dispose();
      }
    });
  }

  it("keeps agent and project cursors and pending permissions while reconciling an unsettled cached workspace", async () => {
    const serverId = "cached-unsettled-preserves-other-cursors";
    const permissionRequest = {
      id: "permission-1",
      provider: "codex" as const,
      name: "plan",
      kind: "plan" as const,
      title: "Plan approval",
      input: { plan: "Inspect the repository" },
    };
    const cachedAgent = {
      ...createAgent(serverId, "agent-waiting"),
      status: "running" as const,
      pendingPermissions: [permissionRequest],
    };
    const cursor = { generation: "g", afterSeq: 7 };
    const { client, directory, cachedWorkspace, cachedProject } = setupCachedWorkspaceRestore({
      serverId,
      status: "running",
      agents: [cachedAgent],
      checkpoint: { agents: cursor, projects: cursor, workspaces: cursor },
      projectList: true,
    });
    const releaseAgents = client.holdAgentFetch();
    const releaseProjects = client.holdProjectFetch();
    const releaseWorkspaces = client.holdWorkspaceFetch();

    try {
      const refresh = directory.refreshAll();
      await expect
        .poll(() => [
          client.fetchAgentsCalls,
          client.listProjectsCalls,
          client.fetchWorkspacesCalls,
        ])
        .toEqual([1, 1, 1]);

      expect(client.lastAgentOptions).toMatchObject({ sync: cursor });
      expect(client.lastProjectOptions).toMatchObject({ sync: cursor });
      expect(client.lastWorkspaceOptions).toMatchObject({ sync: {} });
      expect(client.lastWorkspaceOptions).not.toHaveProperty("sync.generation");

      const duringReload = useSessionStore.getState().sessions[serverId];
      expect(duringReload?.workspaces.get(cachedWorkspace.id)?.status).toBe("running");
      expect(duringReload?.agents.get(cachedAgent.id)?.pendingPermissions).toEqual([
        permissionRequest,
      ]);

      releaseAgents({
        requestId: "agents",
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g", headSeq: 7, mode: "changes", removals: [] },
      });
      releaseProjects({
        requestId: "projects",
        projects: [],
        sync: { generation: "g", headSeq: 7, mode: "changes", removals: [] },
      });
      releaseWorkspaces({
        requestId: "workspaces",
        entries: [createWorkspaceEntry(cachedWorkspace.id)],
        emptyProjects: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g", headSeq: 7, mode: "snapshot", removals: [] },
      });
      await refresh;

      const afterReload = useSessionStore.getState().sessions[serverId];
      expect(afterReload?.workspaces.get(cachedWorkspace.id)?.status).toBe("done");
      expect(afterReload?.projects.has(cachedProject.projectId)).toBe(true);
      expect(afterReload?.agents.get(cachedAgent.id)?.pendingPermissions).toEqual([
        permissionRequest,
      ]);
      expect([...(afterReload?.pendingPermissions.values() ?? [])].map((p) => p.request)).toEqual([
        permissionRequest,
      ]);
    } finally {
      directory.dispose();
    }
  });

  it("keeps a genuinely running workspace marked running during and after snapshot reconciliation", async () => {
    const serverId = "cached-workspace-still-running";
    const { client, directory, cachedWorkspace } = setupCachedWorkspaceRestore({
      serverId,
      workspaceId: "active-workspace",
      status: "running",
    });
    const releaseNetwork = client.holdWorkspaceFetch();

    try {
      const refresh = directory.refreshWorkspaces();
      await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
      expect(
        useSessionStore.getState().sessions[serverId]?.workspaces.get(cachedWorkspace.id)?.status,
      ).toBe("running");

      releaseNetwork({
        requestId: "workspaces",
        entries: [{ ...createWorkspaceEntry(cachedWorkspace.id), status: "running" }],
        emptyProjects: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g", headSeq: 7, mode: "snapshot", removals: [] },
      });
      await refresh;

      expect(
        useSessionStore.getState().sessions[serverId]?.workspaces.get(cachedWorkspace.id)?.status,
      ).toBe("running");
    } finally {
      directory.dispose();
    }
  });

  it("reconciles agent changes on top of the accepted cached baseline", async () => {
    const serverId = "cached-agent-changes";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedAgent = createAgent(serverId, "cached-agent");
    const releaseNetwork = client.holdAgentFetch();
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map([[cachedAgent.id, cachedAgent]]),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: { agents: { generation: "g", afterSeq: 7 } },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });

    const refresh = directory.refreshAgents();
    await expect.poll(() => client.fetchAgentsCalls).toBe(1);
    releaseNetwork({
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 7, mode: "changes", removals: [] },
    });
    await refresh;

    expect(client.lastAgentOptions).toMatchObject({
      sync: { generation: "g", afterSeq: 7 },
    });
    expect(useSessionStore.getState().sessions[serverId]?.agents.has(cachedAgent.id)).toBe(true);
    directory.dispose();
  });

  it("does not use a cached checkpoint when the corresponding cache read loses its race", async () => {
    const serverId = "late-directory-cache";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    let releaseCache!: (
      value: Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>,
    ) => void;
    const cacheRead = new Promise<Awaited<ReturnType<DirectoryCheckpointStorage["readDirectory"]>>>(
      (resolve) => {
        releaseCache = resolve;
      },
    );
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: () => cacheRead,
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });

    directory.setAgentRouteDemand(["agent-1"]);
    await directory.refreshDemand();
    const refresh = directory.refreshWorkspaces();
    await Promise.resolve();
    client.emit({
      type: "workspace_update",
      payload: { kind: "remove", id: "deleted-live" },
    });
    releaseCache({
      agents: new Map(),
      workspaces: new Map(),
      projects: new Map(),
      checkpoint: { workspaces: { generation: "stale", afterSeq: 99 } },
    });
    await refresh;

    expect(client.lastWorkspaceOptions).not.toHaveProperty("sync.generation");
    directory.dispose();
  });

  it("does not resurrect an agent deleted while its targeted cache row is loading", async () => {
    const serverId = "late-agent-cache";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedAgent = {
      ...normalizeAgentSnapshot(
        {
          id: "agent-1",
          provider: "codex",
          cwd: "/repo",
          model: null,
          createdAt: "2026-08-26T00:00:00.000Z",
          updatedAt: "2026-08-26T00:00:00.000Z",
          lastUserMessageAt: null,
          status: "idle",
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
          title: "Cached",
          labels: {},
        },
        serverId,
      ),
      projectPlacement: null,
    };
    let releaseAgent!: (agent: typeof cachedAgent) => void;
    const agentRead = new Promise<typeof cachedAgent>((resolve) => {
      releaseAgent = resolve;
    });
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: () => agentRead,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);

    const load = directory.loadCachedAgent(cachedAgent.id);
    directory.removeAgent(cachedAgent.id);
    releaseAgent(cachedAgent);
    await load;

    expect(useSessionStore.getState().sessions[serverId]?.agents.has(cachedAgent.id)).toBe(false);
    directory.dispose();
  });

  it("does not resurrect an agent removed by an authoritative snapshot while cache loads", async () => {
    const serverId = "late-agent-authoritative-snapshot";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const cachedAgent = createAgent(serverId, "agent-1");
    const releaseNetwork = client.holdAgentFetch();
    let releaseAgent!: (agent: typeof cachedAgent) => void;
    const agentRead = new Promise<typeof cachedAgent>((resolve) => {
      releaseAgent = resolve;
    });
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: () => agentRead,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true },
    });

    const refresh = directory.refreshAgents();
    const load = directory.loadCachedAgent(cachedAgent.id);
    releaseNetwork({
      requestId: "authoritative-snapshot",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await refresh;
    releaseAgent(cachedAgent);
    await load;

    expect(useSessionStore.getState().sessions[serverId]?.agents.has(cachedAgent.id)).toBe(false);
    directory.dispose();
  });

  it("uses the saved agent sequence while bounding the bootstrap page", async () => {
    const serverId = "agent-list-sequence-page";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(),
          checkpoint: { agents: { generation: "generation", afterSeq: 12 } },
        }),
        commitDirectoryMutations: () => undefined,
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { directorySync: true, workspaceMultiplicity: true },
    });

    await directory.refreshAgents({
      subscribe: {},
      page: { limit: 200 },
    });

    expect(client.lastAgentOptions).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 200 },
      sync: { generation: "generation", afterSeq: 12 },
    });
    directory.dispose();
  });

  it("waits for workspace capability metadata before choosing the workspace protocol", async () => {
    const serverId = "workspace-metadata";
    const { client, directory } = createDirectory(serverId);

    const refresh = directory.refreshWorkspaces({ subscribe: true });
    await Promise.resolve();
    expect(client.fetchWorkspacesCalls).toBe(0);

    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    await Promise.resolve();
    expect(client.fetchWorkspacesCalls).toBe(0);

    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });
    await refresh;

    expect(client.fetchWorkspacesCalls).toBe(1);
    expect(useSessionStore.getState().sessions[serverId]?.hasHydratedWorkspaces).toBe(true);
    directory.dispose();
  });

  it("fetches the project descriptor channel when the daemon advertises it", async () => {
    const serverId = "project-list";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, projectList: true },
    });

    await directory.refreshWorkspaces();

    expect(client.listProjectsCalls).toBe(1);
    expect(useSessionStore.getState().sessions[serverId]?.projects.get("project-1")).toMatchObject({
      projectId: "project-1",
      projectKey: "remote:github.com/acme/app",
    });
    directory.dispose();
  });

  it("merges project changes from the existing list RPC and advances its cursor", async () => {
    const serverId = "project-list-sequence";
    serverIds.add(serverId);
    const client = new FakeDirectoryClient();
    const writes: Array<{
      mutations: readonly DirectoryReplicaMutation[];
      checkpoint: unknown;
    }> = [];
    const cachedProjects = [
      normalizeProjectDescriptor({
        projectId: "project-1",
        projectDisplayName: "Old name",
        projectRootPath: "/repo/one",
        projectKind: "git",
      }),
      normalizeProjectDescriptor({
        projectId: "project-2",
        projectDisplayName: "Removed",
        projectRootPath: "/repo/two",
        projectKind: "git",
      }),
      normalizeProjectDescriptor({
        projectId: "untouched-project",
        projectDisplayName: "Untouched",
        projectRootPath: "/repo/untouched",
        projectKind: "git",
      }),
    ];
    const directory = new DirectorySync(
      serverId,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      {
        readAgent: async () => undefined,
        readWorkspace: async () => undefined,
        readDirectory: async () => ({
          agents: new Map(),
          workspaces: new Map(),
          projects: new Map(cachedProjects.map((project) => [project.projectId, project])),
          checkpoint: { projects: { generation: "generation", afterSeq: 4 } },
        }),
        commitDirectoryMutations: (_serverId, mutations, checkpoint) =>
          writes.push({ mutations: [...mutations], checkpoint }),
      },
    );
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, projectList: true, directorySync: true },
    });
    client.projectResult = {
      requestId: "projects",
      projects: [
        {
          projectId: "project-1",
          projectDisplayName: "New name",
          projectRootPath: "/repo/one",
          projectKind: "git",
          syncSeq: 5,
        },
      ],
      sync: {
        generation: "generation",
        headSeq: 6,
        mode: "changes",
        removals: [{ id: "project-2", seq: 6 }],
      },
    };

    await directory.refreshWorkspaces();

    expect(client.lastProjectOptions).toEqual({
      sync: { generation: "generation", afterSeq: 4 },
    });
    const projects = useSessionStore.getState().sessions[serverId]?.projects;
    expect(Array.from(projects?.keys() ?? [])).toEqual(["project-1", "untouched-project"]);
    expect(projects?.get("project-1")?.projectDisplayName).toBe("New name");
    expect(writes.map(({ checkpoint }) => checkpoint)).toContainEqual({
      projects: { generation: "generation", afterSeq: 6 },
    });
    const writtenProjectIds = writes
      .flatMap(({ mutations }) => mutations)
      .filter((mutation) => mutation.kind === "project")
      .map((mutation) => mutation.id);
    expect(writtenProjectIds).toEqual(["project-1", "project-2"]);
    expect(writtenProjectIds).not.toContain("untouched-project");
    directory.dispose();
  });

  it.each(["projects", "workspaces"] as const)(
    "requests projects and workspaces together and commits once when %s responds first",
    async (firstResponse) => {
      const serverId = `parallel-directory-${firstResponse}`;
      const { client, directory } = createDirectory(serverId);
      const store = useSessionStore.getState();
      store.initializeSession(serverId, client as unknown as DaemonClient, 1);
      store.updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true, projectList: true },
      });
      const releaseProjects = client.holdProjectFetch();
      const releaseWorkspaces = client.holdWorkspaceFetch();
      const project = {
        projectId: "parallel-project",
        projectDisplayName: "Project baseline",
        projectRootPath: "/repo/parallel",
        projectKind: "git" as const,
      };
      const projects: ProjectListResult = { requestId: "projects", projects: [project] };
      const workspaces: WorkspaceFetchResult = {
        requestId: "workspaces",
        entries: [createWorkspaceEntry("parallel-workspace")],
        emptyProjects: [{ ...project, projectDisplayName: "Newer workspace overlay" }],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      };
      const refresh = directory.refreshWorkspaces();
      try {
        await expect.poll(() => client.listProjectsCalls).toBe(1);
        await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
        if (firstResponse === "projects") releaseProjects(projects);
        else releaseWorkspaces(workspaces);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(useSessionStore.getState().sessions[serverId].workspaces.size).toBe(0);
        expect(useSessionStore.getState().sessions[serverId].projects.size).toBe(0);
        releaseProjects(projects);
        releaseWorkspaces(workspaces);
        await refresh;
        const session = useSessionStore.getState().sessions[serverId];
        expect(session.workspaces.has("parallel-workspace")).toBe(true);
        expect(session.projects.get(project.projectId)?.projectDisplayName).toBe(
          "Newer workspace overlay",
        );
      } finally {
        releaseProjects(projects);
        releaseWorkspaces(workspaces);
        await refresh;
        directory.dispose();
      }
    },
  );

  it("keeps the accepted baseline when an old connection finishes its workspace request", async () => {
    const serverId = "superseded-workspace-baseline";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true, directorySync: true },
    });
    directory.acceptWorkspaces([normalizeWorkspaceDescriptor(createWorkspaceEntry("retained"))]);
    const release = client.holdWorkspaceFetch();
    const refresh = directory.refreshWorkspaces();
    const rejected = expect(refresh).rejects.toBeInstanceOf(DirectoryRefreshSupersededError);
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 2 },
    });
    release({
      requestId: "old-empty-snapshot",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 7, mode: "snapshot", removals: [] },
    });
    await rejected;
    expect([...useSessionStore.getState().sessions[serverId].workspaces.keys()]).toEqual([
      "retained",
    ]);
    directory.dispose();
  });

  it("rejects a session wait on disconnect so the reconnect can refresh", async () => {
    const serverId = "session-wait-reconnect";
    const { client, directory } = createDirectory(serverId);
    const staleRefresh = directory.refreshAgents();
    await Promise.resolve();

    directory.connectionChanged({
      client: null,
      status: "offline",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    await expect(staleRefresh).rejects.toBeInstanceOf(DirectoryRefreshSupersededError);

    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 2 },
    });
    const currentRefresh = directory.refreshAgents();
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
    await currentRefresh;

    expect(client.fetchAgentsCalls).toBe(1);
    directory.dispose();
  });

  it("buffers workspace and project updates in the same hydration transaction", async () => {
    const serverId = "workspace-project-transaction";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });
    const completeFetch = client.holdWorkspaceFetch();

    directory.setDemand({}, true);
    const refresh = directory.refreshDemand();
    await expect.poll(() => client.fetchWorkspacesCalls).toBe(1);
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "remove",
        id: "removed-workspace",
        emptyProject: {
          projectId: "workspace-project",
          projectDisplayName: "Project from workspace update",
          projectRootPath: "/repo/workspace-project",
          projectKind: "git",
        },
      },
    });
    client.emit({
      type: "project.update",
      payload: {
        kind: "upsert",
        project: {
          projectId: "snapshot-project",
          projectDisplayName: "Renamed during hydration",
          projectRootPath: "/moved/snapshot-project",
          projectKind: "directory",
        },
      },
    });
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: { ...createWorkspaceEntry("updated-workspace"), name: "Live name" },
      },
    });
    completeFetch({
      requestId: "workspaces",
      entries: [
        createWorkspaceEntry("removed-workspace"),
        createWorkspaceEntry("updated-workspace"),
      ],
      emptyProjects: [
        {
          projectId: "snapshot-project",
          projectDisplayName: "Stale snapshot project",
          projectRootPath: "/repo/snapshot-project",
          projectKind: "git",
        },
      ],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await refresh;

    const projects = useSessionStore.getState().sessions[serverId]?.projects;
    expect(Array.from(projects?.keys() ?? [])).toEqual(["snapshot-project", "workspace-project"]);
    expect(projects?.get("snapshot-project")).toMatchObject({
      projectDisplayName: "Renamed during hydration",
      projectRootPath: "/moved/snapshot-project",
      projectKind: "directory",
    });
    expect(projects?.get("workspace-project")).toMatchObject({
      projectDisplayName: "Project from workspace update",
    });
    expect(
      [...useSessionStore.getState().sessions[serverId].workspaces.values()].map(
        ({ id, name }) => ({ id, name }),
      ),
    ).toEqual([{ id: "updated-workspace", name: "Live name" }]);
    directory.dispose();
  });

  it("ignores passive project events before directory demand", async () => {
    const serverId = "project-before-workspace-hydration";
    const { client, directory } = createDirectory(serverId);
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client as unknown as DaemonClient, 1);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: true },
    });

    client.emit({
      type: "project.update",
      payload: {
        kind: "upsert",
        project: {
          projectId: "early-project",
          projectDisplayName: "Early project",
          projectRootPath: "/repo/early-project",
          projectKind: "git",
        },
      },
    });

    expect(useSessionStore.getState().sessions[serverId]?.hasHydratedWorkspaces).toBe(false);

    await directory.refreshWorkspaces({ subscribe: true });

    expect(useSessionStore.getState().sessions[serverId]?.hasHydratedWorkspaces).toBe(true);
    expect(useSessionStore.getState().sessions[serverId]?.projects.has("early-project")).toBe(
      false,
    );
    directory.dispose();
  });
});

function createSqliteCache() {
  const database = new DatabaseSync(":memory:");
  let beforeRead = async () => {};
  const connection: ReplicaSqliteConnection = {
    async exec(sql) {
      database.exec(sql);
    },
    async run(sql, params = []) {
      database.prepare(sql).run(...params);
    },
    async all<Row>(sql: string, params: readonly SqliteValue[] = []) {
      const rows = database.prepare(sql).all(...params) as Row[];
      if (sql.includes("FROM rows") && sql.includes("WHERE")) await beforeRead();
      return rows;
    },
    async transaction(operation) {
      database.exec("BEGIN IMMEDIATE");
      try {
        await operation(connection);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const storage = createSqliteReplicaRowStore({ open: async () => connection }, 1);
  const cache = new ReplicaCache(storage, { clearLegacyCache: async () => {} });
  return {
    cache,
    database,
    storage,
    reopen: () => new ReplicaCache(storage, { clearLegacyCache: async () => {} }),
    holdRead: (operation: () => Promise<void>) => {
      beforeRead = operation;
    },
  };
}

it("fills every cached workspace beneath live updates received during the SQLite read", async () => {
  const serverId = "sqlite-directory-race";
  serverIds.add(serverId);
  const { cache, database, holdRead } = createSqliteCache();
  cache.setHosts([serverId]);
  const project = normalizeProjectDescriptor({
    projectId: "project",
    projectDisplayName: "Cached",
    projectRootPath: "/repo",
    projectKind: "git",
  });
  const workspaces = ["first", "second", "third"].map((id) =>
    normalizeWorkspaceDescriptor({
      id,
      projectId: "project",
      projectDisplayName: "Cached",
      projectRootPath: "/repo",
      workspaceDirectory: `/repo/${id}`,
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: id,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    }),
  );
  cache.replaceDirectoryBaseline(serverId, {
    agents: new Map([["agent", createAgent(serverId, "agent")]]),
    workspaces: new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    projects: new Map([[project.projectId, project]]),
  });
  await cache.flush();
  const client = new FakeDirectoryClient();
  const directory = new DirectorySync(
    serverId,
    {
      markAgentLoading: () => {},
      markAgentReady: () => {},
      markAgentError: () => {},
    },
    cache,
  );
  useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
  directory.connectionChanged({
    client: client as unknown as DaemonClient,
    status: "online",
    source: { clientGeneration: 1, connectionEpoch: 1 },
  });
  useSessionStore.getState().updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: { workspaceMultiplicity: true },
  });
  directory.setAgentRouteDemand(["agent"]);
  await directory.refreshDemand();
  let updated = false;
  holdRead(async () => {
    if (updated) return;
    updated = true;
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: {
          ...workspaces[0],
          createdAt: undefined,
          lastUserMessageAt: null,
          name: "Live",
          activityAt: null,
          statusEnteredAt: null,
        },
      },
    });
  });
  await directory.restoreCachedDirectory();
  const session = useSessionStore.getState().sessions[serverId];
  expect(
    [...session.workspaces.values()]
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([
    { id: "first", name: "Live" },
    { id: "second", name: "second" },
    { id: "third", name: "third" },
  ]);
  expect(session.agents.get("agent")?.title).toBe("Cached");
  expect(session.hasWorkspaceDirectorySnapshot).toBe(true);
  directory.dispose();
  await cache.flush();
  database.close();
});

/**
 * A host whose cache was damaged before the eviction fix: workspaces survived, project rows did not,
 * and a version 1 checkpoint still claims the project directory is current. The daemon holds
 * projects A and B; renaming A is its update at `renameSeq`.
 */
async function createDamagedLegacyProjectDirectory(serverId: string, renameSeq: number) {
  serverIds.add(serverId);
  const { cache, database, storage, reopen, holdRead } = createSqliteCache();
  cache.setHosts([serverId]);
  const workspacePayload = (id: string, projectId: string): WorkspaceDescriptorPayload => ({
    id,
    projectId,
    projectDisplayName: projectId,
    projectRootPath: `/repo/${projectId}`,
    workspaceDirectory: `/repo/${projectId}`,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  });
  const project = (projectId: string, projectDisplayName: string) => ({
    projectId,
    projectDisplayName,
    projectRootPath: `/repo/${projectId}`,
    projectKind: "git" as const,
  });
  const workspaceEntries = [workspacePayload("wa", "A"), workspacePayload("wb", "B")];
  cache.replaceDirectoryBaseline(serverId, {
    agents: new Map(),
    workspaces: new Map(
      workspaceEntries.map((entry) => [entry.id, normalizeWorkspaceDescriptor(entry)]),
    ),
    projects: new Map(),
  });
  await cache.flush();
  await storage.apply({
    deletes: [],
    upserts: [
      {
        serverId,
        kind: "checkpoint",
        id: "singleton",
        payload: JSON.stringify({
          version: 1,
          cursors: { projects: { generation: "g", afterSeq: renameSeq - 1 } },
        }),
      },
    ],
  });
  const reopened = reopen();
  reopened.setHosts([serverId]);
  const client = new FakeDirectoryClient();
  let failNextProjectRequest = false;
  client.listProjects = async (options?: unknown): Promise<ProjectListResult> => {
    client.lastProjectOptions = options;
    if (failNextProjectRequest) {
      failNextProjectRequest = false;
      throw new Error("Request timed out");
    }
    const resumesAfterRename =
      (options as { sync?: { afterSeq?: number } } | undefined)?.sync?.afterSeq === renameSeq;
    return resumesAfterRename
      ? {
          requestId: "projects",
          projects: [],
          sync: { generation: "g", headSeq: renameSeq, mode: "changes", removals: [] },
        }
      : {
          requestId: "projects",
          projects: [project("A", "Renamed"), project("B", "B")],
          sync: { generation: "g", headSeq: renameSeq, mode: "snapshot", removals: [] },
        };
  };
  client.fetchWorkspaces = async (): Promise<WorkspaceFetchResult> => ({
    requestId: "workspaces",
    entries: workspaceEntries,
    emptyProjects: [],
    pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    sync: { generation: "g", headSeq: 2, mode: "snapshot", removals: [] },
  });
  const directory = new DirectorySync(
    serverId,
    {
      markAgentLoading: () => {},
      markAgentReady: () => {},
      markAgentError: () => {},
    },
    reopened,
  );
  const store = useSessionStore.getState();
  store.initializeSession(serverId, client as unknown as DaemonClient, 1);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: { workspaceMultiplicity: true, directorySync: true, projectList: true },
  });
  directory.connectionChanged({
    client: client as unknown as DaemonClient,
    status: "online",
    source: { clientGeneration: 1, connectionEpoch: 1 },
  });
  return {
    client,
    directory,
    holdRead,
    failNextProjectRequest: () => {
      failNextProjectRequest = true;
    },
    renameProjectA: () =>
      client.emit({
        type: "project.update",
        payload: {
          kind: "upsert",
          project: project("A", "Renamed"),
          generation: "g",
          seq: renameSeq,
        },
      }),
    sessionProjectIds: () =>
      [...useSessionStore.getState().sessions[serverId].projects.keys()].sort(),
    persistedProjectIds: async () => {
      await reopened.flush();
      const restarted = reopen();
      restarted.setHosts([serverId]);
      return [...(await restarted.readDirectory(serverId)).projects.keys()].sort();
    },
    close: async () => {
      directory.dispose();
      await reopened.flush();
      database.close();
    },
  };
}

it("re-syncs every project when a project update lands while an untrusted cache loads", async () => {
  const damaged = await createDamagedLegacyProjectDirectory("untrusted-checkpoint-race", 6);
  try {
    let renamed = false;
    damaged.holdRead(async () => {
      if (renamed) return;
      renamed = true;
      damaged.renameProjectA();
    });

    damaged.directory.setDemand({}, true);
    await damaged.directory.refreshDemand();

    expect(renamed).toBe(true);
    expect(damaged.client.lastProjectOptions).toEqual({ sync: {} });
    expect(damaged.sessionProjectIds()).toEqual(["A", "B"]);
    expect(await damaged.persistedProjectIds()).toEqual(["A", "B"]);
  } finally {
    await damaged.close();
  }
});

it("re-syncs every project when a project update lands after the first sync fails", async () => {
  const damaged = await createDamagedLegacyProjectDirectory("failed-first-sync", 3);
  try {
    damaged.failNextProjectRequest();
    damaged.directory.setDemand({}, true);
    await expect(damaged.directory.refreshDemand()).rejects.toThrow("Request timed out");

    damaged.renameProjectA();
    await damaged.directory.refreshDemand();

    expect(damaged.client.lastProjectOptions).toEqual({ sync: {} });
    expect(damaged.sessionProjectIds()).toEqual(["A", "B"]);
    expect(await damaged.persistedProjectIds()).toEqual(["A", "B"]);
  } finally {
    await damaged.close();
  }
});

function createWorkspaceLabelDirectory(serverId: string) {
  const { client, directory } = createDirectory(serverId, { workspaceLabels: true });
  const store = useSessionStore.getState();
  store.initializeSession(serverId, client as unknown as DaemonClient, 1);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: {
      directorySync: true,
      projectList: true,
      workspaceLabels: true,
      workspaceMultiplicity: true,
    },
  });
  return { client, directory };
}

async function flushWorkspaceLabels(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

describe("DirectorySync workspace labels", () => {
  it("drops the previous catalog when a host loses label support", async () => {
    const serverId = "workspace-labels-unsupported";
    const { directory, client } = createWorkspaceLabelDirectory(serverId);
    await directory.connectWorkspaceLabels();
    expect(useWorkspaceLabels.getState().hosts[serverId]?.labels).toHaveLength(1);
    client.supportsWorkspaceLabels = false;
    await directory.connectWorkspaceLabels();
    expect(useWorkspaceLabels.getState().hosts[serverId]).toMatchObject({
      status: "unsupported",
      labels: [],
    });
    directory.dispose();
  });

  it("retains labels through disconnect but forgets them on removal before the same ID returns", async () => {
    const serverId = "workspace-labels-removed";
    const { directory } = createWorkspaceLabelDirectory(serverId);
    await directory.connectWorkspaceLabels();
    directory.connectionChanged({
      client: null,
      status: "offline",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    expect(useWorkspaceLabels.getState().hosts[serverId]?.labels).toHaveLength(1);
    directory.dispose();
    expect(useWorkspaceLabels.getState().hosts[serverId]).toBeUndefined();
    const replacement = createWorkspaceLabelDirectory(serverId);
    const pending = replacement.directory.connectWorkspaceLabels();
    expect(useWorkspaceLabels.getState().hosts[serverId]?.labels ?? []).toEqual([]);
    await pending;
    replacement.directory.dispose();
  });

  it("loads the catalog when an agent route is open before the sidebar", async () => {
    const serverId = "workspace-labels-route-then-full";
    const { directory } = createWorkspaceLabelDirectory(serverId);

    directory.setAgentRouteDemand(["agent-1"]);
    await directory.refreshDemand();
    directory.setDemand({}, true);
    await flushWorkspaceLabels();

    expect(useWorkspaceLabels.getState().hosts[serverId]).toMatchObject({
      status: "online",
      labels: [{ name: "Urgent", color: "red" }],
    });
    directory.dispose();
  });

  it("loads the catalog when the sidebar demands the directory first", async () => {
    const serverId = "workspace-labels-full-first";
    const { directory } = createWorkspaceLabelDirectory(serverId);

    directory.setDemand({}, true);
    await directory.refreshDemand();

    expect(useWorkspaceLabels.getState().hosts[serverId]).toMatchObject({
      status: "online",
      labels: [{ name: "Urgent", color: "red" }],
    });
    directory.dispose();
  });

  it("keeps the picker online during a full refresh", async () => {
    const serverId = "workspace-labels-refresh-no-flicker";
    const { client, directory } = createWorkspaceLabelDirectory(serverId);
    directory.setDemand({}, true);
    await directory.refreshDemand();
    const callsBeforeRefresh = client.listWorkspaceLabelsCalls;
    const statuses: string[] = [];
    const unsubscribe = useWorkspaceLabels.subscribe((state) => {
      const status = state.hosts[serverId]?.status;
      if (status) statuses.push(status);
    });

    await directory.refreshDemand();

    expect(client.listWorkspaceLabelsCalls).toBeGreaterThan(callsBeforeRefresh);
    expect(statuses).not.toContain("offline");
    unsubscribe();
    directory.dispose();
  });

  it("restores the catalog after reconnecting", async () => {
    const serverId = "workspace-labels-reconnect";
    const { client, directory } = createWorkspaceLabelDirectory(serverId);
    directory.setDemand({}, true);
    await directory.refreshDemand();

    directory.connectionChanged({
      client: null,
      status: "offline",
      source: { clientGeneration: 1, connectionEpoch: 1 },
    });
    expect(useWorkspaceLabels.getState().hosts[serverId]?.status).toBe("offline");
    directory.connectionChanged({
      client: client as unknown as DaemonClient,
      status: "online",
      source: { clientGeneration: 1, connectionEpoch: 2 },
    });
    await flushWorkspaceLabels();

    expect(useWorkspaceLabels.getState().hosts[serverId]).toMatchObject({
      status: "online",
      labels: [{ name: "Urgent", color: "red" }],
    });
    directory.dispose();
  });
});

it.each(["before", "during", "before-metadata", "damaged"] as const)(
  "retains unchanged workspaces across route/full demand and restart (cache: %s)",
  async (timing) => {
    const cacheFirst = timing === "before";
    const damaged = timing === "damaged";
    const serverId = `cache-route-overlap-${timing}`;
    serverIds.add(serverId);
    const { cache, database, reopen, storage } = createSqliteCache();
    cache.setHosts([serverId]);
    const projectEntry: ProjectListResult["projects"][number] = {
      projectId: "P",
      projectDisplayName: "Project P",
      projectRootPath: "/repo",
      projectKind: "git",
    };
    const project = normalizeProjectDescriptor(projectEntry);
    const workspaceEntries: WorkspaceFetchResult["entries"] = ["A", "B"].map((id) => ({
      id,
      projectId: "P",
      projectDisplayName: "Project P",
      projectRootPath: "/repo",
      workspaceDirectory: `/repo/${id}`,
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: id,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    }));
    const workspaces = workspaceEntries.map(normalizeWorkspaceDescriptor);
    const cursor = { generation: "g", afterSeq: 7 };
    cache.replaceDirectoryBaseline(serverId, {
      agents: new Map(),
      projects: new Map([[project.projectId, project]]),
      workspaces: new Map(
        (damaged ? [] : workspaces).map((workspace) => [workspace.id, workspace]),
      ),
      checkpoint: { projects: cursor, workspaces: cursor, agents: cursor },
    });
    await cache.flush();
    if (damaged) {
      await storage.apply({
        deletes: [],
        upserts: [
          {
            serverId,
            kind: "checkpoint",
            id: "singleton",
            payload: JSON.stringify({ projects: cursor, workspaces: cursor, agents: cursor }),
          },
        ],
      });
    }

    // The host keeps A/B unchanged. A current cursor legitimately receives no rows.
    class UnchangedDirectoryClient extends FakeDirectoryClient {
      readonly workspaceSyncRequests: unknown[] = [];
      override async fetchWorkspaces(
        options?: Parameters<DaemonClient["fetchWorkspaces"]>[0],
      ): Promise<WorkspaceFetchResult> {
        this.fetchWorkspacesCalls += 1;
        this.lastWorkspaceOptions = options;
        this.workspaceSyncRequests.push(options?.sync);
        const changes = options?.sync?.generation === "g" && options.sync.afterSeq === 7;
        return {
          requestId: "workspaces",
          entries: changes ? [] : [workspaceEntries[options?.page?.cursor ? 1 : 0]],
          emptyProjects: [],
          pageInfo: {
            hasMore: !changes && !options?.page?.cursor,
            nextCursor: !changes && !options?.page?.cursor ? "page-2" : null,
            prevCursor: null,
          },
          sync: {
            generation: "g",
            headSeq: 7,
            mode: changes ? "changes" : "snapshot",
            removals: [],
          },
        };
      }
    }
    const client = new UnchangedDirectoryClient();
    const releaseAgents = client.holdAgentFetch();
    const releaseProjects = client.holdProjectFetch();
    const projectResult: ProjectListResult = {
      requestId: "projects",
      projects: [projectEntry],
      sync: { generation: "g", headSeq: 7, mode: "snapshot", removals: [] },
    };
    client.projectResult = projectResult;
    const callbacks = {
      markAgentLoading: () => {},
      markAgentReady: () => {},
      markAgentError: () => {},
    };
    const directory = new DirectorySync(serverId, callbacks, cache);
    const publishServerInfo = () => {
      useSessionStore.getState().updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: "test",
        features: { workspaceMultiplicity: true, directorySync: true, projectList: true },
      });
    };
    const initializeSession = (ready = true) => {
      useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient, 1);
      if (ready) publishServerInfo();
    };
    const connection = {
      client: client as unknown as DaemonClient,
      status: "online" as const,
      source: { clientGeneration: 1, connectionEpoch: 1 },
    };
    initializeSession(timing !== "before-metadata");
    directory.connectionChanged(connection);
    const visibleIds = () =>
      [...useSessionStore.getState().sessions[serverId].workspaces.keys()].sort();
    let restarted: DirectorySync | undefined;
    const restartedCache = reopen();
    try {
      if (cacheFirst) await directory.restoreCachedDirectory();
      directory.setAgentRouteDemand(["agent"]);
      if (timing === "before-metadata") {
        await directory.restoreCachedDirectory();
        publishServerInfo();
      }
      await expect.poll(() => client.listProjectsCalls).toBe(1);
      await expect.poll(() => client.fetchAgentsCalls).toBe(1);
      directory.setDemand({}, true);
      await directory.restoreCachedDirectory();
      expect(visibleIds()).toEqual(damaged ? [] : ["A", "B"]);

      releaseProjects(projectResult);
      releaseAgents({
        requestId: "agents",
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: {
          generation: "g",
          headSeq: 7,
          mode: cacheFirst ? "changes" : "snapshot",
          removals: [],
        },
      });
      await directory.refreshDemand();
      expect(client.lastProjectOptions).toEqual({ sync: cacheFirst ? cursor : {} });
      expect(client.workspaceSyncRequests).toEqual(cacheFirst ? [cursor] : [{}, {}]);
      expect.soft(visibleIds(), "after overlapping refresh").toEqual(["A", "B"]);
      await cache.flush();
      expect([...(await cache.readDirectory(serverId)).workspaces.keys()].sort()).toEqual([
        "A",
        "B",
      ]);

      await directory.refreshAll();
      await cache.flush();
      directory.dispose();
      useSessionStore.getState().clearSession(serverId);
      restartedCache.setHosts([serverId]);
      const persisted = await restartedCache.readDirectory(serverId);
      expect(persisted.checkpoint?.workspaces).toEqual(cursor);
      expect
        .soft([...persisted.workspaces.keys()].sort(), "persisted baseline")
        .toEqual(["A", "B"]);
      initializeSession();
      restarted = new DirectorySync(serverId, callbacks, restartedCache);
      restarted.connectionChanged(connection);
      await restarted.refreshAll();
      expect.soft(visibleIds(), "after restart and refresh").toEqual(["A", "B"]);
      const beforeUpdate = visibleIds();
      client.emit({
        type: "workspace_update",
        payload: { kind: "upsert", workspace: workspaceEntries[0], generation: "g", seq: 8 },
      });
      expect(visibleIds()).toEqual([...new Set([...beforeUpdate, "A"])].sort());
      client.emit({
        type: "workspace_update",
        payload: { kind: "upsert", workspace: workspaceEntries[1], generation: "g", seq: 9 },
      });
      expect(visibleIds()).toEqual(["A", "B"]);
    } finally {
      directory.dispose();
      restarted?.dispose();
      await cache.flush();
      await restartedCache.flush();
      database.close();
    }
  },
);

it("batches a burst of 200 workspace_update frames into one mergeWorkspaces commit and one checkpoint write", async () => {
  const serverId = "workspace-update-burst-batching";
  serverIds.add(serverId);
  const client = new FakeDirectoryClient();
  const checkpointWrites: Array<{
    mutations: readonly DirectoryReplicaMutation[];
    checkpoint: DirectoryCheckpoint | undefined;
  }> = [];
  const directory = new DirectorySync(
    serverId,
    {
      markAgentLoading: () => {},
      markAgentReady: () => {},
      markAgentError: () => {},
    },
    {
      readAgent: async () => undefined,
      readWorkspace: async () => undefined,
      readDirectory: async () => ({
        agents: new Map(),
        workspaces: new Map(),
        projects: new Map(),
      }),
      commitDirectoryMutations: (_serverId, mutations, checkpoint) => {
        checkpointWrites.push({ mutations: [...mutations], checkpoint });
      },
    },
  );
  const store = useSessionStore.getState();
  store.initializeSession(serverId, client as unknown as DaemonClient, 1);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: { workspaceMultiplicity: true, directorySync: true },
  });
  directory.connectionChanged({
    client: client as unknown as DaemonClient,
    status: "online",
    source: { clientGeneration: 1, connectionEpoch: 1 },
  });
  directory.setDemand({}, true);
  await directory.refreshDemand();

  let workspaceStoreCommits = 0;
  let lastWorkspacesMap = useSessionStore.getState().sessions[serverId]?.workspaces;
  const unsubscribeStore = useSessionStore.subscribe((state) => {
    const nextMap = state.sessions[serverId]?.workspaces;
    if (nextMap !== lastWorkspacesMap) {
      lastWorkspacesMap = nextMap;
      workspaceStoreCommits += 1;
    }
  });
  checkpointWrites.length = 0;

  try {
    for (let index = 0; index < 200; index += 1) {
      client.emit({
        type: "workspace_update",
        payload: {
          kind: "upsert",
          workspace: {
            ...createWorkspaceEntry(`ws-burst-${index}`),
            name: `Workspace ${index}`,
          },
          generation: "gen-burst",
          seq: index + 1,
        },
      });
    }

    await expect
      .poll(() => useSessionStore.getState().sessions[serverId]?.workspaces.size)
      .toBe(200);

    expect(workspaceStoreCommits).toBe(1);
    expect(checkpointWrites).toHaveLength(1);
    expect(checkpointWrites[0]?.mutations).toHaveLength(200);
    expect(checkpointWrites[0]?.checkpoint?.workspaces).toEqual({
      generation: "gen-burst",
      afterSeq: 200,
    });
    expect(
      useSessionStore.getState().sessions[serverId]?.workspaces.get("ws-burst-199")?.name,
    ).toBe("Workspace 199");
  } finally {
    unsubscribeStore();
    directory.dispose();
  }
});

it("coalesces duplicate upserts and removals within a single workspace_update batch in arrival order", async () => {
  const serverId = "workspace-update-batch-ordering";
  serverIds.add(serverId);
  const client = new FakeDirectoryClient();
  const checkpointWrites: Array<{
    mutations: readonly DirectoryReplicaMutation[];
    checkpoint: DirectoryCheckpoint | undefined;
  }> = [];
  const directory = new DirectorySync(
    serverId,
    {
      markAgentLoading: () => {},
      markAgentReady: () => {},
      markAgentError: () => {},
    },
    {
      readAgent: async () => undefined,
      readWorkspace: async () => undefined,
      readDirectory: async () => ({
        agents: new Map(),
        workspaces: new Map(),
        projects: new Map(),
      }),
      commitDirectoryMutations: (_serverId, mutations, checkpoint) => {
        checkpointWrites.push({ mutations: [...mutations], checkpoint });
      },
    },
  );
  const store = useSessionStore.getState();
  store.initializeSession(serverId, client as unknown as DaemonClient, 1);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: { workspaceMultiplicity: true, directorySync: true },
  });
  directory.connectionChanged({
    client: client as unknown as DaemonClient,
    status: "online",
    source: { clientGeneration: 1, connectionEpoch: 1 },
  });
  directory.setDemand({}, true);
  await directory.refreshDemand();
  checkpointWrites.length = 0;

  try {
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: { ...createWorkspaceEntry("ws-1"), name: "v1" },
        generation: "gen-ord",
        seq: 1,
      },
    });
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: { ...createWorkspaceEntry("ws-1"), name: "v2" },
        generation: "gen-ord",
        seq: 2,
      },
    });
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: { ...createWorkspaceEntry("ws-2"), name: "ephemeral" },
        generation: "gen-ord",
        seq: 3,
      },
    });
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "remove",
        id: "ws-2",
        generation: "gen-ord",
        seq: 4,
      },
    });
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: { ...createWorkspaceEntry("ws-3"), name: "kept" },
        generation: "gen-ord",
        seq: 5,
      },
    });

    await expect
      .poll(() => useSessionStore.getState().sessions[serverId]?.workspaces.get("ws-3")?.name)
      .toBe("kept");

    const workspaces = useSessionStore.getState().sessions[serverId]?.workspaces;
    expect(workspaces?.get("ws-1")?.name).toBe("v2");
    expect(workspaces?.has("ws-2")).toBe(false);
    expect(workspaces?.get("ws-3")?.name).toBe("kept");
    expect(checkpointWrites).toHaveLength(1);
    expect(checkpointWrites[0]?.checkpoint?.workspaces).toEqual({
      generation: "gen-ord",
      afterSeq: 5,
    });
  } finally {
    directory.dispose();
  }
});

it("applies workspace updates the host sent before a reply by the time the reply resolves", async () => {
  const serverId = "workspace-update-before-reply";
  const { client, directory } = createDirectory(serverId);
  const store = useSessionStore.getState();
  store.initializeSession(serverId, client as unknown as DaemonClient, 1);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "test",
    features: { workspaceMultiplicity: true, directorySync: true },
  });
  directory.setDemand({}, true);
  await directory.refreshDemand();

  try {
    const restored = client.awaitReply("restore-1");
    client.emit({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: createWorkspaceEntry("ws-restored"),
        generation: "gen-restore",
        seq: 1,
      },
    });
    client.emit({
      type: "workspace.recovery.restore.response",
      payload: { requestId: "restore-1", workspaceId: "ws-restored", accepted: true, error: null },
    });
    await restored;

    expect(useSessionStore.getState().sessions[serverId]?.workspaces.has("ws-restored")).toBe(true);
  } finally {
    directory.dispose();
  }
});

describe("pending permission cache reload and reconnect", () => {
  const permissionRequest = {
    id: "permission-1",
    provider: "codex" as const,
    name: "plan",
    kind: "plan" as const,
    title: "Plan approval",
    input: { plan: "Inspect the repository" },
  };

  async function seedWaitingAgentCache(serverId: string) {
    serverIds.add(serverId);
    const { cache, database, reopen } = createSqliteCache();
    cache.setHosts([serverId]);
    const waitingAgent = {
      ...createAgent(serverId, "agent-waiting"),
      status: "running" as const,
      pendingPermissions: [permissionRequest],
    };
    const cursor = { generation: "g", afterSeq: 12 };
    cache.replaceDirectoryBaseline(serverId, {
      agents: new Map([[waitingAgent.id, waitingAgent]]),
      workspaces: new Map(),
      projects: new Map(),
      checkpoint: { agents: cursor, workspaces: cursor, projects: cursor },
    });
    await cache.flush();

    const caches: ReplicaCache[] = [cache];
    const directories: DirectorySync[] = [];

    const openReloaded = (client: FakeDirectoryClient | null) => {
      useSessionStore.getState().clearSession(serverId);
      useSessionStore
        .getState()
        .initializeSession(serverId, client as unknown as DaemonClient | null, 1);
      if (client) {
        useSessionStore.getState().updateSessionServerInfo(serverId, {
          serverId,
          hostname: null,
          version: "test",
          features: { workspaceMultiplicity: true, directorySync: true, projectList: true },
        });
      }
      const nextCache = reopen();
      nextCache.setHosts([serverId]);
      caches.push(nextCache);
      const directory = new DirectorySync(serverId, NOOP_DIRECTORY_CALLBACKS, nextCache);
      directories.push(directory);
      if (client) directory.connectionChanged(onlineConnection(client));
      return directory;
    };

    const cleanup = async () => {
      for (const directory of directories) directory.dispose();
      for (const openCache of caches) await openCache.flush();
      database.close();
    };

    return { waitingAgent, cursor, openReloaded, cleanup };
  }

  function expectStoredPermission(serverId: string, agentId: string) {
    const session = useSessionStore.getState().sessions[serverId];
    expect(session?.agents.get(agentId)?.pendingPermissions).toEqual([permissionRequest]);
    expect([...(session?.pendingPermissions.values() ?? [])].map((p) => p.request)).toEqual([
      permissionRequest,
    ]);
  }

  it("restores cached pending permissions offline and preserves them across unchanged changes sync", async () => {
    const serverId = "permission-reload-unchanged";
    const fixture = await seedWaitingAgentCache(serverId);
    try {
      const offlineDir = fixture.openReloaded(null);
      await offlineDir.restoreCachedDirectory();
      expectStoredPermission(serverId, fixture.waitingAgent.id);

      const client = new FakeDirectoryClient();
      const release = client.holdAgentFetch();
      const onlineDir = fixture.openReloaded(client);
      const refresh = onlineDir.refreshAgents({ subscribe: {} });
      await expect.poll(() => client.fetchAgentsCalls).toBe(1);
      expect(client.lastAgentOptions).toMatchObject({ sync: fixture.cursor });
      release({
        requestId: "agents-changes-empty",
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g", headSeq: 12, mode: "changes", removals: [] },
      });
      await refresh;

      expectStoredPermission(serverId, fixture.waitingAgent.id);
    } finally {
      await fixture.cleanup();
    }
  });

  it("clears cached pending permissions when changes sync delivers the resolved agent", async () => {
    const serverId = "permission-reload-resolved";
    const fixture = await seedWaitingAgentCache(serverId);
    try {
      const client = new FakeDirectoryClient();
      const release = client.holdAgentFetch();
      const onlineDir = fixture.openReloaded(client);
      const refresh = onlineDir.refreshAgents({ subscribe: {} });
      await expect.poll(() => client.fetchAgentsCalls).toBe(1);
      expectStoredPermission(serverId, fixture.waitingAgent.id);
      release({
        requestId: "agents-changes-resolved",
        entries: [
          {
            agent: createAgentSnapshot(fixture.waitingAgent.id, {
              status: "running",
              updatedAt: "2026-08-26T00:01:00.000Z",
              pendingPermissions: [],
            }),
            project: null,
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g", headSeq: 13, mode: "changes", removals: [] },
      });
      await refresh;

      const afterResolved = useSessionStore.getState().sessions[serverId];
      expect(afterResolved?.agents.get(fixture.waitingAgent.id)?.pendingPermissions).toEqual([]);
      expect(afterResolved?.pendingPermissions.size).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("clears cached pending permissions when a restarted daemon sends a fresh snapshot", async () => {
    const serverId = "permission-reload-snapshot";
    const fixture = await seedWaitingAgentCache(serverId);
    try {
      const client = new FakeDirectoryClient();
      const release = client.holdAgentFetch();
      const onlineDir = fixture.openReloaded(client);
      const refresh = onlineDir.refreshAgents({ subscribe: {} });
      await expect.poll(() => client.fetchAgentsCalls).toBe(1);
      expectStoredPermission(serverId, fixture.waitingAgent.id);
      release({
        requestId: "agents-snapshot-restarted",
        entries: [
          {
            agent: createAgentSnapshot(fixture.waitingAgent.id, {
              status: "idle",
              updatedAt: "2026-08-26T00:02:00.000Z",
              pendingPermissions: [],
            }),
            project: null,
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: {
          generation: "g-restarted",
          headSeq: 1,
          mode: "snapshot",
          reason: "generation_changed",
          removals: [],
        },
      });
      await refresh;

      const afterRestart = useSessionStore.getState().sessions[serverId];
      expect(afterRestart?.agents.get(fixture.waitingAgent.id)?.pendingPermissions).toEqual([]);
      expect(afterRestart?.pendingPermissions.size).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });
});
