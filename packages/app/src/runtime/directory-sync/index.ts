import type { OwnedSubscription } from "@getpaseo/client";
import type {
  DaemonClient,
  FetchAgentsEntry,
  FetchAgentsOptions,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  fetchAgentTimelineOnce,
  type TimelineReadOptions,
} from "@/timeline/fetch-agent-timeline-once";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  useSessionStore,
  type Agent,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import type { AgentDirectoryDelta } from "@/utils/agent-directory-sync";
import { AgentDirectoryReplica, type AgentArchiveOverlay } from "./agent-replica";
import {
  WorkspaceDirectoryReplica,
  type WorkspaceDirectoryDelta,
  type WorkspaceDirectorySnapshot,
} from "./workspace-replica";
import {
  DirectoryTransactionOwner,
  type DirectorySourceToken,
  type DirectoryTransaction,
} from "./transaction";
import { workspaceLabels } from "@/workspace-labels";
import type {
  CachedDirectory,
  CachedWorkspace,
  DirectoryCheckpoint,
  DirectoryCursor,
  DirectoryReplicaMutation,
} from "@/runtime/replica-cache";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";

type FetchAgentsPayload = Awaited<ReturnType<DaemonClient["fetchAgents"]>>;
type FetchWorkspacesPayload = Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>;

const PAGE_LIMIT = 200;
const AGENT_SORT: NonNullable<FetchAgentsOptions["sort"]> = [
  { key: "updated_at", direction: "desc" },
];
const WORKSPACE_DELTA_BATCH_FALLBACK_MS = 16;
const FEED_RETRY_INITIAL_MS = 1_000;
const FEED_RETRY_MAX_MS = 30_000;

interface WorkspaceDeltaFlushHandle {
  cancel: () => void;
}

function isReply(message: SessionOutboundMessage): boolean {
  if (!("payload" in message)) return false;
  const payload: unknown = message.payload;
  return (
    typeof payload === "object" &&
    payload !== null &&
    "requestId" in payload &&
    typeof payload.requestId === "string"
  );
}

function scheduleWorkspaceDeltaFlush(callback: () => void): WorkspaceDeltaFlushHandle {
  let done = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };
  const run = () => {
    if (done) return;
    done = true;
    cancel();
    callback();
  };
  if (typeof requestAnimationFrame === "function") {
    rafId = requestAnimationFrame(run);
    // Fallback timer ensures backgrounded tabs (where rAF pauses) still flush within one frame.
    timerId = setTimeout(run, WORKSPACE_DELTA_BATCH_FALLBACK_MS);
  } else {
    timerId = setTimeout(run, 0);
  }
  return { cancel };
}

function resolveAgentNextPage(pageInfo: AgentPageInfo): {
  hasMore: boolean;
  nextCursor: string | null;
} {
  return {
    hasMore: pageInfo.hasMore ?? pageInfo.hasMoreAfter ?? false,
    nextCursor: pageInfo.nextCursor ?? pageInfo.afterCursor ?? null,
  };
}

// A workspace cached while its agents were working still claims that work after a relaunch.
// Such a row is only as fresh as the cursor stored beside it, so a row that went stale would
// keep its running or waiting ring: the daemon has nothing new to send. Ask for the workspace
// directory itself once, instead of catching up from that cursor, and let the reply settle it.
const UNSETTLED_WORKSPACE_STATUSES: ReadonlySet<WorkspaceDescriptor["status"]> = new Set([
  "running",
  "waiting",
]);

function hasUnsettledCachedWorkspace(
  workspaces: ReadonlyMap<string, WorkspaceDescriptor>,
): boolean {
  for (const workspace of workspaces.values()) {
    if (UNSETTLED_WORKSPACE_STATUSES.has(workspace.status)) return true;
  }
  return false;
}

function withoutWorkspaceCursor(checkpoint: DirectoryCheckpoint): DirectoryCheckpoint {
  const next = { ...checkpoint };
  delete next.workspaces;
  return next;
}

interface AgentSnapshot {
  entries: FetchAgentsEntry[];
  subscriptionId: string | null;
  syncMode?: "snapshot" | "changes";
  syncCursor?: DirectoryCursor;
  syncRemovals: Array<{ id: string; seq: number }>;
}

interface WorkspaceRefreshSnapshot extends WorkspaceDirectorySnapshot {
  readonly requestCursors: Readonly<Pick<DirectoryCheckpoint, "projects" | "workspaces">>;
}

interface AgentPageInfo {
  hasMore?: boolean;
  hasMoreAfter?: boolean;
  nextCursor?: string | null;
  afterCursor?: string | null;
}

function acceptSnapshotWorkspace(
  snapshot: WorkspaceDirectorySnapshot,
  workspace: WorkspaceDescriptor,
): void {
  snapshot.workspaces.set(workspace.id, workspace);
  (snapshot.touchedWorkspaceIds ??= new Set()).add(workspace.id);
  // A workspace with no project touches no project.
  if (workspace.projectId !== null) {
    (snapshot.touchedProjectIds ??= new Set()).add(workspace.projectId);
  }
}

function applyWorkspaceSnapshotPage(
  snapshot: WorkspaceDirectorySnapshot,
  payload: Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>,
  firstPage: boolean,
): void {
  if (firstPage && payload.sync?.mode !== "changes") snapshot.workspaces.clear();
  if (firstPage) (snapshot.syncModes ??= {}).workspaces = payload.sync?.mode ?? "snapshot";
  for (const entry of payload.entries) {
    acceptSnapshotWorkspace(snapshot, normalizeWorkspaceDescriptor(entry));
  }
  for (const removal of payload.sync?.removals ?? []) {
    snapshot.workspaces.delete(removal.id);
    (snapshot.touchedWorkspaceIds ??= new Set()).add(removal.id);
  }
  if (payload.sync) {
    (snapshot.syncCursors ??= {}).workspaces = {
      generation: payload.sync.generation,
      afterSeq: payload.sync.headSeq,
    };
  }
  for (const entry of payload.emptyProjects ?? []) {
    const project = normalizeProjectDescriptor(entry);
    snapshot.projects.set(project.projectId, project);
    (snapshot.touchedProjectIds ??= new Set()).add(project.projectId);
  }
}

export interface DirectoryConnection {
  client: DaemonClient | null;
  status: "online" | "offline";
  source: DirectorySourceToken;
}

export interface DirectoryCheckpointStorage {
  readAgent(serverId: string, agentId: string): Promise<Agent | undefined>;
  readWorkspace(serverId: string, workspaceId: string): Promise<CachedWorkspace | undefined>;
  readDirectory(serverId: string): Promise<CachedDirectory>;
  commitDirectoryMutations(
    serverId: string,
    mutations: readonly DirectoryReplicaMutation[],
    checkpoint?: DirectoryCheckpoint,
  ): void;
  replaceDirectoryBaseline?(serverId: string, directory: CachedDirectory): void;
}

export interface RefreshAgentDirectoryInput {
  filter?: FetchAgentsOptions["filter"];
  subscribe?: FetchAgentsOptions["subscribe"];
  page?: FetchAgentsOptions["page"];
}

export interface RefreshAgentDirectoryResult {
  agents: Map<string, Agent>;
  subscriptionId: string | null;
}

export class DirectorySync {
  private readonly agentTransactions = new DirectoryTransactionOwner<
    AgentSnapshot,
    AgentDirectoryDelta
  >();
  private readonly workspaceTransactions = new DirectoryTransactionOwner<
    WorkspaceRefreshSnapshot,
    WorkspaceDirectoryDelta
  >();
  private readonly agents: AgentDirectoryReplica;
  private readonly workspaces: WorkspaceDirectoryReplica;
  private connection: DirectoryConnection = {
    client: null,
    status: "offline",
    source: { clientGeneration: 0, connectionEpoch: 0 },
  };
  private agentSubscription: OwnedSubscription<FetchAgentsPayload> | null = null;
  private workspaceSubscription: OwnedSubscription<FetchWorkspacesPayload> | null = null;
  private eventSubscription: ReturnType<DaemonClient["observeEvents"]> | null = null;
  private scriptStatusSubscription: ReturnType<DaemonClient["observeEvents"]> | null = null;
  private eventFeedRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private eventFeedBackoffMs = FEED_RETRY_INITIAL_MS;
  private scriptStatusRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private scriptStatusBackoffMs = FEED_RETRY_INITIAL_MS;
  private readonly abortSessionWaits = new Set<() => void>();
  private cacheLoad: Promise<void> | null = null;
  private cacheAccepted = false;
  private revision = 0;
  private workspaceRevision = 0;
  private readonly routeDemandIds = new Set<string>();
  private readonly fullDemandSources = new Set<object>();
  private readonly scriptStatusDemand = new Map<object, string>();
  private demandRefresh: Promise<void> | null = null;
  private subscriptionGeneration = 0;
  private satisfiedDemandSource: DirectorySourceToken | null = null;
  private cursors: DirectoryCheckpoint = {};
  private pendingWorkspaceDeltas: Array<{
    source: DirectorySourceToken;
    delta: WorkspaceDirectoryDelta;
  }> = [];
  private workspaceDeltaFlush: WorkspaceDeltaFlushHandle | null = null;
  private stopObservingReplies: (() => void) | null = null;

  constructor(
    private readonly serverId: string,
    private readonly callbacks: {
      markAgentLoading: () => void;
      markAgentReady: () => void;
      markAgentError: (error: string) => void;
    },
    private readonly checkpoints?: DirectoryCheckpointStorage,
    onAgentsObservedChange?: (agentIds: readonly string[]) => void,
  ) {
    const persist = (mutations: readonly DirectoryReplicaMutation[]) =>
      this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
    this.agents = new AgentDirectoryReplica(serverId, persist, onAgentsObservedChange);
    this.workspaces = new WorkspaceDirectoryReplica(serverId);
  }

  connectionChanged(connection: DirectoryConnection): boolean {
    const changed =
      this.connection.client !== connection.client ||
      this.connection.source.clientGeneration !== connection.source.clientGeneration ||
      this.connection.source.connectionEpoch !== connection.source.connectionEpoch;
    const wentOffline = this.connection.status === "online" && connection.status === "offline";
    if (!changed && !wentOffline) {
      this.connection = connection;
      return false;
    }
    this.flushPendingWorkspaceDeltas();
    this.flushAbortedTransactions();
    this.releaseSubscriptions();
    this.releaseScriptStatusEvents();
    this.stopObservingReplies?.();
    this.stopObservingReplies = null;
    workspaceLabels.disconnect(this.serverId);
    this.connection = connection;
    this.abortPendingSessionWaits();
    if (!connection.client || connection.status !== "online") return true;
    this.stopObservingReplies = this.applyWorkspaceUpdatesBeforeReplies(connection.client);
    if (this.scriptStatusDemand.size > 0) this.observeScriptStatusEvents();
    // Reattach labels here because route-only demand can satisfy the epoch before full demand requests them.
    void this.connectWorkspaceLabels().catch(() => undefined);
    if (this.hasDemand()) void this.requestDemandRefresh().catch(() => undefined);
    return true;
  }

  setDemand(source: object, demanded: boolean): void {
    const wasDemanded = this.fullDemandSources.size > 0;
    if (demanded) this.fullDemandSources.add(source);
    else this.fullDemandSources.delete(source);
    if (!this.hasDemand()) this.releaseSubscriptions();
    if (!wasDemanded && this.fullDemandSources.size > 0) {
      void this.loadCachedDirectory().catch(() => undefined);
      if (this.getOnlineConnection()) void this.requestDemandRefresh().catch(() => undefined);
    }
  }

  setAgentRouteDemand(agentIds: readonly string[]): void {
    const next = new Set(agentIds);
    if (
      next.size === this.routeDemandIds.size &&
      [...next].every((agentId) => this.routeDemandIds.has(agentId))
    ) {
      return;
    }
    this.routeDemandIds.clear();
    for (const agentId of next) this.routeDemandIds.add(agentId);
    if (!this.hasDemand()) this.releaseSubscriptions();
    if (this.routeDemandIds.size > 0 && this.getOnlineConnection()) {
      void this.requestDemandRefresh().catch(() => undefined);
    }
  }

  /**
   * Keeps one workspace's script status live without demanding the directory: a
   * script_status_update subscription, plus one scripts fetch to cover what changed before it.
   */
  setScriptStatusDemand(source: object, workspaceId: string | null): void {
    if (!workspaceId) {
      this.scriptStatusDemand.delete(source);
      if (!this.wantsScriptStatus()) this.releaseScriptStatusEvents();
      return;
    }
    this.scriptStatusDemand.set(source, workspaceId);
    if (!this.getOnlineConnection()) return;
    // A new subscription fetches every demanded workspace once its snapshot lands.
    if (!this.scriptStatusSubscription) this.observeScriptStatusEvents();
    else
      void this.scriptStatusSubscription.ready
        .then(() => this.fetchScriptStatus(workspaceId))
        .catch(() => undefined);
  }

  dispose(): void {
    this.stopObservingReplies?.();
    this.stopObservingReplies = null;
    this.cancelPendingWorkspaceDeltas();
    this.flushAbortedTransactions();
    this.abortPendingSessionWaits();
    this.scriptStatusDemand.clear();
    this.releaseSubscriptions();
    this.releaseScriptStatusEvents();
    this.fullDemandSources.clear();
    this.routeDemandIds.clear();
    workspaceLabels.removeHost(this.serverId);
  }

  private releaseSubscriptions(): void {
    this.subscriptionGeneration += 1;
    if (this.eventFeedRetryTimer) clearTimeout(this.eventFeedRetryTimer);
    this.eventFeedRetryTimer = null;
    this.eventFeedBackoffMs = FEED_RETRY_INITIAL_MS;
    for (const subscription of [
      this.agentSubscription,
      this.workspaceSubscription,
      this.eventSubscription,
    ]) {
      void subscription?.release().catch(() => undefined);
    }
    this.agentSubscription = null;
    this.workspaceSubscription = null;
    this.eventSubscription = null;
    this.satisfiedDemandSource = null;
    if (!this.wantsScriptStatus()) this.releaseScriptStatusEvents();
  }

  private releaseScriptStatusEvents(): void {
    if (this.scriptStatusRetryTimer) clearTimeout(this.scriptStatusRetryTimer);
    this.scriptStatusRetryTimer = null;
    this.scriptStatusBackoffMs = FEED_RETRY_INITIAL_MS;
    void this.scriptStatusSubscription?.release().catch(() => undefined);
    this.scriptStatusSubscription = null;
  }

  private receiveAgentDelta(source: DirectorySourceToken, delta: AgentDirectoryDelta): void {
    this.revision += 1;
    if (this.agentTransactions.record(source, delta)) return;
    this.agents.applyDelta(delta);
    if (this.extendsRefreshedBaseline(source)) this.noteLiveCursor("agents", delta);
    this.persistCheckpoint();
  }

  private receiveWorkspaceDelta(
    source: DirectorySourceToken,
    delta: WorkspaceDirectoryDelta,
  ): void {
    this.revision += 1;
    this.workspaceRevision += 1;
    if (this.workspaceTransactions.record(source, delta)) return;
    const isWorkspaceUpdate =
      delta.kind !== "script_status" && !("projectId" in delta || "project" in delta);
    if (isWorkspaceUpdate) {
      this.pendingWorkspaceDeltas.push({ source, delta });
      if (!this.workspaceDeltaFlush) {
        this.workspaceDeltaFlush = scheduleWorkspaceDeltaFlush(() => {
          this.workspaceDeltaFlush = null;
          this.flushPendingWorkspaceDeltas();
        });
      }
      return;
    }
    this.flushPendingWorkspaceDeltas();
    this.applyWorkspaceDeltas([{ source, delta }]);
  }

  /**
   * The host sends a workspace update before the reply to the request that caused it, so a
   * caller reading the store after its reply must see the update. Buffered updates end at a reply.
   */
  private applyWorkspaceUpdatesBeforeReplies(client: DaemonClient): () => void {
    return client.subscribeRawMessages((message) => {
      if (isReply(message)) this.flushPendingWorkspaceDeltas();
    });
  }

  private flushPendingWorkspaceDeltas(): void {
    if (this.workspaceDeltaFlush) {
      this.workspaceDeltaFlush.cancel();
      this.workspaceDeltaFlush = null;
    }
    if (this.pendingWorkspaceDeltas.length === 0) return;
    const batch = this.pendingWorkspaceDeltas;
    this.pendingWorkspaceDeltas = [];
    this.applyWorkspaceDeltas(batch);
  }

  private cancelPendingWorkspaceDeltas(): void {
    if (this.workspaceDeltaFlush) {
      this.workspaceDeltaFlush.cancel();
      this.workspaceDeltaFlush = null;
    }
    this.pendingWorkspaceDeltas = [];
  }

  private applyWorkspaceDeltas(
    batch: ReadonlyArray<{ source: DirectorySourceToken; delta: WorkspaceDirectoryDelta }>,
  ): void {
    if (batch.length === 0) return;
    const mutations = this.workspaces.applyDeltas(batch.map((entry) => entry.delta));
    for (const { source, delta } of batch) {
      if (delta.kind !== "script_status" && this.extendsRefreshedBaseline(source)) {
        this.noteLiveCursor(
          "projectId" in delta || "project" in delta ? "projects" : "workspaces",
          delta,
        );
      }
    }
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations, this.cursors);
  }

  /**
   * A live event's sequence covers everything before it only when a refresh completed on the
   * subscriptions that delivered it. Before that (first sync still pending or failed) or after
   * they lapse, the client may have missed earlier changes, so the event updates rows but leaves
   * the cursor where the next refresh can still fetch what was missed.
   */
  private extendsRefreshedBaseline(source: DirectorySourceToken): boolean {
    const refreshed = this.satisfiedDemandSource;
    return (
      refreshed?.clientGeneration === source.clientGeneration &&
      refreshed.connectionEpoch === source.connectionEpoch
    );
  }

  private observeDirectoryEvents(): void {
    if (this.eventSubscription) return;
    const { client, source } = this.requireOnline();
    const subscription = client.observeEvents(["project.update"]);
    this.eventSubscription = subscription;
    subscription.subscribe({
      snapshot: () => {
        this.eventFeedBackoffMs = FEED_RETRY_INITIAL_MS;
      },
      update: (message) => {
        if (!this.isCurrent(client, source)) return;
        if (message.type === "project.update") this.receiveWorkspaceDelta(source, message.payload);
      },
    });
    this.watchFeed(
      subscription,
      () => this.eventSubscription,
      () => {
        this.eventSubscription = null;
      },
      () => this.scheduleEventFeedRetry(client, source),
    );
  }

  private scheduleEventFeedRetry(client: DaemonClient, source: DirectorySourceToken): void {
    if (this.eventFeedRetryTimer || !this.hasDemand() || !this.isCurrent(client, source)) return;
    const delay = this.eventFeedBackoffMs;
    this.eventFeedBackoffMs = Math.min(this.eventFeedBackoffMs * 2, FEED_RETRY_MAX_MS);
    this.eventFeedRetryTimer = setTimeout(() => {
      this.eventFeedRetryTimer = null;
      if (!this.hasDemand() || !this.isCurrent(client, source) || this.eventSubscription) return;
      this.observeDirectoryEvents();
    }, delay);
  }

  // Script status has its own subscription so a workspace screen can hold it without the directory.
  private observeScriptStatusEvents(): void {
    if (this.scriptStatusSubscription) return;
    const { client, source } = this.requireOnline();
    const subscription = client.observeEvents(["script_status_update"]);
    this.scriptStatusSubscription = subscription;
    subscription.subscribe({
      snapshot: () => {
        this.scriptStatusBackoffMs = FEED_RETRY_INITIAL_MS;
        for (const workspaceId of new Set(this.scriptStatusDemand.values()))
          void this.fetchScriptStatus(workspaceId).catch(() => undefined);
      },
      update: (message) => {
        if (!this.isCurrent(client, source) || message.type !== "script_status_update") return;
        this.receiveWorkspaceDelta(source, { kind: "script_status", update: message.payload });
      },
    });
    this.watchFeed(
      subscription,
      () => this.scriptStatusSubscription,
      () => {
        this.scriptStatusSubscription = null;
      },
      () => this.scheduleScriptStatusRetry(client, source),
    );
  }

  private scheduleScriptStatusRetry(client: DaemonClient, source: DirectorySourceToken): void {
    if (this.scriptStatusRetryTimer || !this.wantsScriptStatus() || !this.isCurrent(client, source))
      return;
    const delay = this.scriptStatusBackoffMs;
    this.scriptStatusBackoffMs = Math.min(this.scriptStatusBackoffMs * 2, FEED_RETRY_MAX_MS);
    this.scriptStatusRetryTimer = setTimeout(() => {
      this.scriptStatusRetryTimer = null;
      if (
        !this.wantsScriptStatus() ||
        !this.isCurrent(client, source) ||
        this.scriptStatusSubscription
      )
        return;
      this.observeScriptStatusEvents();
    }, delay);
  }

  private watchFeed<T>(
    subscription: OwnedSubscription<T>,
    current: () => OwnedSubscription<T> | null,
    clear: () => void,
    retry: () => void,
  ): void {
    void subscription.ready.catch(() => {
      if (current() !== subscription) return;
      clear();
      retry();
    });
  }

  private async fetchScriptStatus(workspaceId: string): Promise<void> {
    const { client, source } = this.requireOnline();
    const result = await client.listWorkspaceScripts(workspaceId);
    if (!this.isCurrent(client, source) || result.error || !result.scripts) return;
    this.receiveWorkspaceDelta(source, {
      kind: "script_status",
      update: { workspaceId, scripts: result.scripts },
    });
  }

  private hasDemand(): boolean {
    return this.fullDemandSources.size > 0 || this.routeDemandIds.size > 0;
  }

  private wantsScriptStatus(): boolean {
    return this.hasDemand() || this.scriptStatusDemand.size > 0;
  }

  private requestDemandRefresh(force = false): Promise<void> {
    if (this.demandRefresh) return this.demandRefresh;
    if (!this.hasDemand()) return Promise.resolve();
    if (!this.getOnlineConnection()) {
      return this.fullDemandSources.size > 0 ? this.loadCachedDirectory() : Promise.resolve();
    }
    this.observeDirectoryEvents();
    this.observeScriptStatusEvents();
    const source = this.connection.source;
    const subscriptionGeneration = this.subscriptionGeneration;
    if (
      !force &&
      this.satisfiedDemandSource?.clientGeneration === source.clientGeneration &&
      this.satisfiedDemandSource.connectionEpoch === source.connectionEpoch
    ) {
      return Promise.resolve();
    }
    const refresh =
      this.fullDemandSources.size > 0
        ? this.refreshAll()
        : Promise.all([
            this.refreshAgentsInternal({ subscribe: {} }, false),
            this.refreshWorkspacesInternal({ subscribe: true }, false),
          ]).then(() => undefined);
    this.demandRefresh = refresh
      .then(() => {
        if (this.subscriptionGeneration === subscriptionGeneration) {
          this.satisfiedDemandSource = source;
        }
        return undefined;
      })
      .finally(() => {
        this.demandRefresh = null;
        const current = this.connection.source;
        const sourceChanged =
          current.clientGeneration !== source.clientGeneration ||
          current.connectionEpoch !== source.connectionEpoch;
        const subscriptionsReleased = this.subscriptionGeneration !== subscriptionGeneration;
        if (this.hasDemand() && (sourceChanged || subscriptionsReleased)) {
          void this.requestDemandRefresh().catch(() => undefined);
        }
      });
    return this.demandRefresh;
  }

  refreshDemand(): Promise<void> {
    return this.requestDemandRefresh(true);
  }

  waitForPendingDemandRefresh(): Promise<void> {
    return this.demandRefresh ?? Promise.resolve();
  }

  async loadCachedAgent(agentId: string): Promise<void> {
    if (!this.checkpoints) return;
    if (useSessionStore.getState().sessions[this.serverId]?.agents.has(agentId)) return;
    const token = this.agents.captureCache(agentId);
    const agent = await this.checkpoints.readAgent(this.serverId, agentId);
    if (!agent) return;
    const session = useSessionStore.getState().sessions[this.serverId];
    if (!session || session.agents.has(agentId)) return;
    this.agents.commitCachedAgent(token, agent);
  }

  async prepareAgentRoute(agentId: string): Promise<void> {
    await this.loadCachedAgent(agentId);
    const agent = useSessionStore.getState().sessions[this.serverId]?.agents.get(agentId);
    if (agent?.workspaceId) await this.loadCachedWorkspace(agent.workspaceId);
  }

  async prepareWorkspaceRoute(workspaceId: string): Promise<void> {
    await this.loadCachedWorkspace(workspaceId);
  }

  private async loadCachedWorkspace(workspaceId: string): Promise<void> {
    if (!this.checkpoints) return;
    if (useSessionStore.getState().sessions[this.serverId]?.workspaces.has(workspaceId)) return;
    const revision = this.workspaceRevision;
    const cached = await this.checkpoints.readWorkspace(this.serverId, workspaceId);
    if (!cached) return;
    if (this.workspaceRevision !== revision) return;
    const session = useSessionStore.getState().sessions[this.serverId];
    if (!session) return;
    this.workspaces.commitCachedWorkspace(cached.workspace, cached.project);
  }

  private loadCachedDirectory(): Promise<void> {
    const checkpoints = this.checkpoints;
    if (!checkpoints) {
      useSessionStore.getState().markCachedDirectoryRestored(this.serverId);
      return Promise.resolve();
    }
    this.cacheLoad ??= (async () => {
      const revision = this.revision;
      const cached = await checkpoints.readDirectory(this.serverId);
      if (this.cacheAccepted) return;
      if (!useSessionStore.getState().sessions[this.serverId]) return;
      this.flushPendingWorkspaceDeltas();
      this.agents.commitCached(cached.agents);
      const hasWorkspaceSnapshot =
        cached.workspaces.size > 0 ||
        cached.projects.size > 0 ||
        (cached.checkpoint?.workspaces !== undefined && cached.checkpoint?.projects !== undefined);
      if (hasWorkspaceSnapshot) {
        this.workspaces.commitCached(cached);
      }
      if (this.revision === revision) {
        const checkpoint = cached.checkpoint ?? {};
        this.cursors = hasUnsettledCachedWorkspace(cached.workspaces)
          ? withoutWorkspaceCursor(checkpoint)
          : checkpoint;
      }
      this.cacheAccepted = true;
    })().finally(() => useSessionStore.getState().markCachedDirectoryRestored(this.serverId));
    return this.cacheLoad;
  }

  restoreCachedDirectory(): Promise<void> {
    return this.loadCachedDirectory();
  }

  applyAgentTurnLiveness(
    agentId: string,
    transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
  ): void {
    this.agents.applyTurnLiveness(agentId, transition);
  }

  acceptAgent(agent: Agent): Agent {
    return this.agents.accept(agent);
  }

  acceptFetchedAgent(fetched: FetchAgentsEntry): Agent {
    return this.agents.acceptFetched(fetched);
  }

  /**
   * Fetches a timeline page with in-flight deduplication without touching agent or permission
   * state or persisting a checkpoint. Used for speculative reads where applying a stale snapshot
   * on click could overwrite newer live approvals.
   */
  async prefetchTimeline(
    agentId: string,
    request: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
    options?: TimelineReadOptions,
  ): Promise<Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>> {
    const { client } = this.requireOnline();
    return fetchAgentTimelineOnce(client, agentId, request, options);
  }

  async fetchTimeline(
    agentId: string,
    request: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
    options?: TimelineReadOptions,
  ): Promise<Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>> {
    const { client } = this.requireOnline();
    const token = this.agents.captureTimeline(agentId);
    const page = await fetchAgentTimelineOnce(client, agentId, request, options);
    if (page.agent && this.agents.submitTimelineAgent(token, page.agent)) {
      this.revision += 1;
      this.persistCheckpoint();
    }
    return page;
  }

  /**
   * Captures these chats' lifecycle before a subscribe. The returned function keeps the agent rows
   * its answer carries, which is what a timeline fetch would have delivered for each of them.
   */
  captureSubscribedAgents(
    agentIds: string[],
  ): (agents: Record<string, AgentSnapshotPayload>) => void {
    const tokens = new Map(agentIds.map((id) => [id, this.agents.captureTimeline(id)]));
    return (agents) => {
      let accepted = false;
      for (const [agentId, agent] of Object.entries(agents)) {
        const token = tokens.get(agentId);
        if (token && this.agents.submitTimelineAgent(token, agent)) accepted = true;
      }
      if (!accepted) return;
      this.revision += 1;
      this.persistCheckpoint();
    };
  }

  async refreshAgents(
    input: RefreshAgentDirectoryInput = {},
  ): Promise<RefreshAgentDirectoryResult> {
    return this.refreshAgentsInternal(input, true);
  }

  private async refreshAgentsInternal(
    input: RefreshAgentDirectoryInput,
    loadDirectoryCache: boolean,
  ): Promise<RefreshAgentDirectoryResult> {
    if (loadDirectoryCache) {
      this.primeAgentTransactionForCacheLoad();
      await this.loadCachedDirectory();
    }
    const onlineConnection = this.getOnlineConnection();
    if (!onlineConnection) {
      this.callbacks.markAgentReady();
      return {
        agents: new Map(useSessionStore.getState().sessions[this.serverId]?.agents),
        subscriptionId: null,
      };
    }
    const { client, source } = onlineConnection;
    const transaction = this.agentTransactions.begin(source, () => ({
      entries: [],
      subscriptionId: null,
      syncRemovals: [],
    }));
    this.callbacks.markAgentLoading();
    try {
      await this.waitForSession(client, source);
      await this.fetchAgents(client, source, transaction, input);
      if (!this.isCurrent(client, source) || !this.hasMatchingSession(client, source)) {
        throw new DirectoryRefreshSupersededError("agent completion no longer current");
      }
      const completion = this.agentTransactions.complete(transaction);
      if (completion.kind === "stale") {
        throw new DirectoryRefreshSupersededError("agent completion was superseded");
      }
      this.revision += 1;
      const agents = this.commitAgentSnapshot(completion.snapshot, completion.deltas);
      this.persistAgentCursors(completion.snapshot, completion.deltas);
      this.persistCheckpoint();
      this.callbacks.markAgentReady();
      return { agents, subscriptionId: completion.snapshot.subscriptionId };
    } catch (error) {
      const deltas = this.agentTransactions.fail(transaction);
      if (deltas) for (const delta of deltas) this.agents.applyDelta(delta);
      if (!(error instanceof DirectoryRefreshSupersededError)) {
        this.callbacks.markAgentError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  async refreshWorkspaces(input?: { subscribe?: boolean }): Promise<void> {
    return this.refreshWorkspacesInternal(input, true);
  }

  private async refreshWorkspacesInternal(
    input: { subscribe?: boolean } | undefined,
    loadDirectoryCache: boolean,
  ): Promise<void> {
    if (loadDirectoryCache) {
      this.primeWorkspaceTransactionForCacheLoad();
      await this.loadCachedDirectory();
    }
    const onlineConnection = this.getOnlineConnection();
    if (!onlineConnection) return;
    const { client, source } = onlineConnection;
    const transaction = this.workspaceTransactions.begin(source, () =>
      this.createWorkspaceRefreshSnapshot(),
    );
    try {
      await this.waitForSessionMetadata(client, source);
      const serverInfo = useSessionStore.getState().sessions[this.serverId]?.serverInfo;
      const supportsProjectList = serverInfo?.features?.projectList === true;
      const supportsDirectorySync = serverInfo?.features?.directorySync === true;
      const projectsReady = supportsProjectList
        ? this.fetchProjectSnapshot(client, source, transaction, supportsDirectorySync)
        : Promise.resolve();
      await Promise.all([
        projectsReady,
        this.fetchWorkspaceSnapshot(
          client,
          source,
          transaction,
          input?.subscribe === true,
          supportsDirectorySync,
          projectsReady,
        ),
      ]);
      if (!supportsProjectList) {
        this.buildLegacyProjectSnapshot(transaction.snapshot);
        (transaction.snapshot.syncModes ??= {}).projects =
          transaction.snapshot.syncModes?.workspaces;
      }
      this.completeWorkspaceRefresh(client, source, transaction);
    } catch (error) {
      const deltas = this.workspaceTransactions.fail(transaction);
      if (deltas && deltas.length > 0) this.applyWorkspaceDeltaBatch(deltas);
      throw error;
    }
  }

  private async fetchWorkspaceSnapshot(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<WorkspaceRefreshSnapshot, WorkspaceDirectoryDelta>,
    initialSubscribe: boolean,
    supportsDirectorySync: boolean,
    projectsReady: Promise<void>,
  ): Promise<void> {
    let cursor: string | null = null;
    let subscribe = initialSubscribe;
    while (true) {
      const query: Parameters<DaemonClient["observeWorkspaces"]>[0] = {
        ...(client.supportsBackgroundWorkspaces() ? { includeBackground: true } : {}),
        sort: [{ key: "activity_at", direction: "desc" }],
        page: cursor ? { limit: PAGE_LIMIT, cursor } : { limit: PAGE_LIMIT },
        ...(supportsDirectorySync
          ? { sync: transaction.snapshot.requestCursors.workspaces ?? {} }
          : {}),
      };
      let payload: FetchWorkspacesPayload;
      if (subscribe) {
        void this.workspaceSubscription?.release().catch(() => undefined);
        const subscription = client.observeWorkspaces(query);
        this.workspaceSubscription = subscription;
        subscription.subscribe({
          snapshot: () => {},
          update: (message) => {
            if (message.type === "workspace_update" && this.isCurrent(client, source))
              this.receiveWorkspaceDelta(source, message.payload);
          },
        });
        payload = await subscription.ready;
      } else payload = await client.fetchWorkspaces(query);
      // Fetch both directories together, but apply the project baseline before the
      // workspace page's empty-project overlays, regardless of response order.
      await projectsReady;
      this.assertWorkspaceTransactionCurrent(client, source, transaction);
      applyWorkspaceSnapshotPage(transaction.snapshot, payload, cursor === null);
      if (!payload.pageInfo.hasMore || !payload.pageInfo.nextCursor) return;
      cursor = payload.pageInfo.nextCursor;
      subscribe = false;
    }
  }

  private buildLegacyProjectSnapshot(snapshot: WorkspaceDirectorySnapshot): void {
    for (const workspace of snapshot.workspaces.values()) {
      const project = legacyProjectDescriptorFromWorkspace(workspace);
      if (project && !snapshot.projects.has(project.projectId)) {
        snapshot.projects.set(project.projectId, project);
      }
    }
  }

  async refreshAll(): Promise<void> {
    await Promise.all([
      this.refreshAgents({ subscribe: {} }),
      this.refreshWorkspaces({ subscribe: true }),
    ]);
    this.flushPendingWorkspaceDeltas();
    this.checkpoints?.replaceDirectoryBaseline?.(this.serverId, {
      agents: this.agents.snapshot(),
      ...this.workspaces.snapshot(),
      checkpoint: this.cursors,
    });
    if (this.getOnlineConnection()) await this.connectWorkspaceLabels();
  }

  async connectWorkspaceLabels(): Promise<void> {
    const { client } = this.requireOnline();
    const serverInfo = client.getLastServerInfoMessage();
    await workspaceLabels.connect({
      serverId: this.serverId,
      client,
      supportsWorkspaceLabels: serverInfo?.features?.workspaceLabels === true,
    });
  }

  acceptWorkspaces(workspaces: readonly WorkspaceDescriptor[]): void {
    this.flushPendingWorkspaceDeltas();
    const mutations = this.workspaces.acceptWorkspaces(workspaces);
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
  }

  archiveAgent(agentId: string, archivedAt: string): void {
    this.agents.archive(agentId, archivedAt);
  }

  getObservedAgent(agentId: string): Agent | undefined {
    return this.agents.getObservedAgent(agentId);
  }

  getObservedArchiveState(agentId: string): "active" | "archived" | undefined {
    return this.agents.getObservedArchiveState(agentId);
  }

  setAgentArchiveOverlay(agentId: string, overlay: AgentArchiveOverlay | null): void {
    this.agents.setArchiveOverlay(agentId, overlay);
  }

  commitObservedAgentArchived(agentId: string, archivedAt: string): void {
    this.agents.commitObservedArchived(agentId, archivedAt);
  }

  commitObservedAgentActive(agentId: string, fallbackAgent?: Agent): void {
    this.agents.commitObservedActive(agentId, fallbackAgent);
  }

  removeAgent(agentId: string): void {
    this.agents.remove(agentId);
  }

  acceptProject(project: ProjectDescriptor): void {
    this.flushPendingWorkspaceDeltas();
    const mutations = this.workspaces.acceptProject(project);
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
  }

  removeWorkspace(workspaceId: string): void {
    this.flushPendingWorkspaceDeltas();
    const mutations = this.workspaces.removeWorkspaceSnapshot(workspaceId);
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
  }

  markWorkspacesHydrated(hydrated: boolean): void {
    useSessionStore.getState().setHasHydratedWorkspaces(this.serverId, hydrated);
  }

  private async fetchAgents(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<AgentSnapshot, AgentDirectoryDelta>,
    input: RefreshAgentDirectoryInput,
  ): Promise<void> {
    let cursor = input.page?.cursor ?? null;
    let subscribe = input.subscribe;
    while (true) {
      const limit = input.page?.limit ?? PAGE_LIMIT;
      const query: Omit<FetchAgentsOptions, "subscribe"> = {
        ...(input.filter ? { filter: input.filter } : { scope: "active" as const }),
        ...(client.supportsBackgroundWorkspaces() ? { includeBackground: true } : {}),
        sort: AGENT_SORT,
        page: cursor ? { limit, cursor } : { limit },
        ...(!input.filter && cursor === null && this.supportsDirectorySync()
          ? { sync: this.readCursors().agents ?? {} }
          : {}),
      };
      let payload: FetchAgentsPayload;
      if (subscribe) {
        if (subscribe.subscriptionId) throw new Error("Subscription IDs are assigned by the host");
        void this.agentSubscription?.release().catch(() => undefined);
        const subscription = client.observeAgents(query);
        this.agentSubscription = subscription;
        subscription.subscribe({
          snapshot: () => {},
          update: (message) => {
            if (message.type === "agent_update" && this.isCurrent(client, source))
              this.receiveAgentDelta(source, message.payload);
          },
        });
        payload = await subscription.ready;
      } else payload = await client.fetchAgents(query);
      this.assertAgentTransactionCurrent(client, source, transaction);
      transaction.snapshot.entries.push(...payload.entries);
      transaction.snapshot.subscriptionId ??= payload.subscriptionId ?? null;
      this.recordAgentSync(transaction.snapshot, payload.sync);
      const { hasMore, nextCursor } = resolveAgentNextPage(payload.pageInfo as AgentPageInfo);
      if (!hasMore || !nextCursor) break;
      cursor = nextCursor;
      subscribe = undefined;
    }
  }

  private assertAgentTransactionCurrent(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<AgentSnapshot, AgentDirectoryDelta>,
  ): void {
    if (!this.agentTransactions.isCurrent(transaction) || !this.isCurrent(client, source)) {
      throw new DirectoryRefreshSupersededError("agent page no longer current");
    }
  }

  private assertWorkspaceTransactionCurrent(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<WorkspaceRefreshSnapshot, WorkspaceDirectoryDelta>,
  ): void {
    if (!this.workspaceTransactions.isCurrent(transaction) || !this.isCurrent(client, source)) {
      throw new DirectoryRefreshSupersededError("workspace fetch no longer current");
    }
  }

  private requireOnline(): { client: DaemonClient; source: DirectorySourceToken } {
    const connection = this.getOnlineConnection();
    if (!connection) {
      throw new Error(`Host ${this.serverId} is not connected`);
    }
    return connection;
  }

  private getOnlineConnection(): { client: DaemonClient; source: DirectorySourceToken } | null {
    if (!this.connection.client || this.connection.status !== "online") return null;
    return { client: this.connection.client, source: this.connection.source };
  }

  private primeAgentTransactionForCacheLoad(): void {
    const connection = this.getOnlineConnection();
    if (!connection) return;
    this.agentTransactions.begin(connection.source, () => ({
      entries: [],
      subscriptionId: null,
      syncRemovals: [],
    }));
  }

  // Updates that arrive before a refresh completes have no trusted baseline to advance from.
  // Holding them keeps their cursor out of the cache until the refresh they are applied over.
  private primeWorkspaceTransactionForCacheLoad(): void {
    const connection = this.getOnlineConnection();
    if (!connection) return;
    this.workspaceTransactions.begin(connection.source, () =>
      this.createWorkspaceRefreshSnapshot(),
    );
  }

  private createWorkspaceRefreshSnapshot(): WorkspaceRefreshSnapshot {
    this.flushPendingWorkspaceDeltas();
    const baseline = this.workspaces.snapshot();
    return {
      workspaces: new Map(baseline.workspaces),
      projects: new Map(baseline.projects),
      // Cache hydration can advance the live replica while these requests await responses.
      // Every page must use the cursors belonging to the maps captured here.
      requestCursors: { ...this.cursors },
      syncCursors: {},
      syncModes: {},
      touchedWorkspaceIds: new Set(),
      touchedProjectIds: new Set(),
    };
  }

  private supportsDirectorySync(): boolean {
    return (
      useSessionStore.getState().sessions[this.serverId]?.serverInfo?.features?.directorySync ===
      true
    );
  }

  private commitAgentSnapshot(
    snapshot: AgentSnapshot,
    deltas: readonly AgentDirectoryDelta[],
  ): Map<string, Agent> {
    return snapshot.syncMode === "changes"
      ? this.agents.commitChanges(snapshot.entries, snapshot.syncRemovals, deltas)
      : this.agents.commitSnapshot(snapshot.entries, deltas);
  }

  private persistAgentCursors(
    snapshot: AgentSnapshot,
    deltas: readonly AgentDirectoryDelta[],
  ): void {
    if (snapshot.syncCursor) this.writeCursor("agents", snapshot.syncCursor);
    for (const delta of deltas) this.noteLiveCursor("agents", delta);
  }

  private async fetchProjectSnapshot(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<WorkspaceRefreshSnapshot, WorkspaceDirectoryDelta>,
    supportsDirectorySync: boolean,
  ): Promise<void> {
    const payload = await client.listProjects(
      supportsDirectorySync
        ? { sync: transaction.snapshot.requestCursors.projects ?? {} }
        : undefined,
    );
    this.assertWorkspaceTransactionCurrent(client, source, transaction);
    if (payload.sync?.mode !== "changes") transaction.snapshot.projects.clear();
    (transaction.snapshot.syncModes ??= {}).projects = payload.sync?.mode ?? "snapshot";
    for (const entry of payload.projects) {
      const project = normalizeProjectDescriptor(entry);
      transaction.snapshot.projects.set(project.projectId, project);
      (transaction.snapshot.touchedProjectIds ??= new Set()).add(project.projectId);
    }
    for (const removal of payload.sync?.removals ?? []) {
      transaction.snapshot.projects.delete(removal.id);
      (transaction.snapshot.touchedProjectIds ??= new Set()).add(removal.id);
    }
    if (payload.sync) {
      (transaction.snapshot.syncCursors ??= {}).projects = {
        generation: payload.sync.generation,
        afterSeq: payload.sync.headSeq,
      };
    }
  }

  private completeWorkspaceRefresh(
    client: DaemonClient,
    source: DirectorySourceToken,
    transaction: DirectoryTransaction<WorkspaceRefreshSnapshot, WorkspaceDirectoryDelta>,
  ): void {
    if (!this.isCurrent(client, source) || !this.hasMatchingSession(client, source)) {
      throw new DirectoryRefreshSupersededError("workspace completion no longer current");
    }
    const completion = this.workspaceTransactions.complete(transaction);
    if (completion.kind === "stale") {
      throw new DirectoryRefreshSupersededError("workspace completion was superseded");
    }
    this.revision += 1;
    this.workspaceRevision += 1;
    this.flushPendingWorkspaceDeltas();
    const previous = this.readWorkspaceState();
    const deltaMutations = this.workspaces.commitSnapshot(completion.snapshot, completion.deltas);
    const next = this.workspaces.snapshot();
    const workspaceIds =
      completion.snapshot.syncModes?.workspaces === "changes"
        ? new Set(completion.snapshot.touchedWorkspaceIds)
        : new Set([...previous.workspaces.keys(), ...next.workspaces.keys()]);
    const projectIds =
      completion.snapshot.syncModes?.projects === "changes"
        ? new Set(completion.snapshot.touchedProjectIds)
        : new Set([...previous.projects.keys(), ...next.projects.keys()]);
    for (const mutation of deltaMutations) {
      if (mutation.kind === "workspace") workspaceIds.add(mutation.id);
      if (mutation.kind === "project") projectIds.add(mutation.id);
    }
    this.persistWorkspaceChanges(previous, workspaceIds, projectIds);
    for (const [entity, cursor] of Object.entries(completion.snapshot.syncCursors ?? {})) {
      if (cursor) this.writeCursor(entity as "projects" | "workspaces", cursor);
    }
    for (const delta of completion.deltas) {
      if (delta.kind === "script_status") continue;
      const entity = "projectId" in delta || "project" in delta ? "projects" : "workspaces";
      this.noteLiveCursor(entity, delta);
    }
    this.persistCheckpoint();
  }

  private persistCheckpoint(): void {
    this.checkpoints?.commitDirectoryMutations(this.serverId, [], this.cursors);
  }

  private readWorkspaceState(): WorkspaceDirectorySnapshot {
    return this.workspaces.snapshot();
  }

  private applyWorkspaceDeltaBatch(deltas: readonly WorkspaceDirectoryDelta[]): void {
    const mutations = this.workspaces.applyDeltas(deltas);
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
  }

  private persistWorkspaceChanges(
    previous: WorkspaceDirectorySnapshot,
    workspaceIds: Set<string>,
    projectIds: Set<string>,
  ): void {
    const next = this.workspaces.snapshot();
    const mutations: DirectoryReplicaMutation[] = [];
    for (const id of workspaceIds) {
      const value = next.workspaces.get(id);
      if (value) mutations.push({ kind: "workspace", type: "upsert", id, value });
      else if (previous.workspaces.has(id))
        mutations.push({ kind: "workspace", type: "delete", id });
    }
    for (const id of projectIds) {
      const value = next.projects.get(id);
      if (value) mutations.push({ kind: "project", type: "upsert", id, value });
      else if (previous.projects.has(id)) mutations.push({ kind: "project", type: "delete", id });
    }
    this.checkpoints?.commitDirectoryMutations(this.serverId, mutations);
  }

  private recordAgentSync(
    snapshot: AgentSnapshot,
    sync: Awaited<ReturnType<DaemonClient["fetchAgents"]>>["sync"],
  ): void {
    if (!sync) return;
    snapshot.syncMode = sync.mode;
    snapshot.syncRemovals.push(...sync.removals);
    snapshot.syncCursor = { generation: sync.generation, afterSeq: sync.headSeq };
  }

  private noteLiveCursor(
    entity: keyof DirectoryCheckpoint,
    payload: { generation?: string; seq?: number },
  ): void {
    if (!payload.generation || payload.seq === undefined) return;
    this.writeCursor(entity, {
      generation: payload.generation,
      afterSeq: payload.seq,
    });
  }

  private readCursors(): DirectoryCheckpoint {
    return this.cursors;
  }

  private writeCursor(
    entity: keyof DirectoryCheckpoint,
    cursor: { generation: string; afterSeq: number },
  ): void {
    const current = this.readCursors();
    const previous = current[entity];
    if (previous?.generation === cursor.generation && previous.afterSeq >= cursor.afterSeq) return;
    this.cursors = { ...current, [entity]: cursor };
  }

  private isCurrent(client: DaemonClient, source: DirectorySourceToken): boolean {
    return (
      this.connection.client === client &&
      this.connection.status === "online" &&
      this.connection.source.clientGeneration === source.clientGeneration &&
      this.connection.source.connectionEpoch === source.connectionEpoch
    );
  }

  private async waitForSession(client: DaemonClient, source: DirectorySourceToken): Promise<void> {
    await this.waitForSessionState(client, source, () => this.hasMatchingSession(client, source));
  }

  private async waitForSessionMetadata(
    client: DaemonClient,
    source: DirectorySourceToken,
  ): Promise<void> {
    await this.waitForSessionState(client, source, () => {
      const session = useSessionStore.getState().sessions[this.serverId];
      return this.hasMatchingSession(client, source) && session?.serverInfo !== null;
    });
  }

  private async waitForSessionState(
    client: DaemonClient,
    source: DirectorySourceToken,
    matches: () => boolean,
  ): Promise<void> {
    if (matches()) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let unsubscribe: () => void = () => undefined;
      const finish = (result: "ready" | "aborted") => {
        if (settled) return;
        settled = true;
        unsubscribe();
        this.abortSessionWaits.delete(abort);
        if (result === "ready") resolve();
        else reject(new DirectoryRefreshSupersededError("session wait no longer current"));
      };
      const abort = () => finish("aborted");
      const check = () => {
        if (matches()) {
          finish("ready");
        } else if (!this.isCurrent(client, source)) {
          finish("aborted");
        }
      };
      this.abortSessionWaits.add(abort);
      unsubscribe = useSessionStore.subscribe(check);
      check();
    });
  }

  private hasMatchingSession(client: DaemonClient, source: DirectorySourceToken): boolean {
    const session = useSessionStore.getState().sessions[this.serverId];
    return session?.client === client && session.clientGeneration === source.clientGeneration;
  }

  private flushAbortedTransactions(): void {
    for (const delta of this.agentTransactions.abort()) this.agents.applyDelta(delta);
    const abortedWorkspaceDeltas = this.workspaceTransactions.abort();
    if (abortedWorkspaceDeltas.length > 0) this.applyWorkspaceDeltaBatch(abortedWorkspaceDeltas);
  }

  private abortPendingSessionWaits(): void {
    for (const abort of this.abortSessionWaits) abort();
  }
}

// Hosts without project updates only send project-owned workspaces.
function legacyProjectDescriptorFromWorkspace(
  workspace: WorkspaceDescriptor,
): ProjectDescriptor | null {
  if (workspace.projectId === null) {
    return null;
  }
  return {
    projectId: workspace.projectId,
    projectKey: null,
    projectDisplayName: workspace.projectDisplayName ?? workspace.projectId,
    projectCustomName: workspace.projectCustomName ?? null,
    projectRootPath: workspace.projectRootPath ?? workspace.workspaceDirectory,
    projectKind: workspace.projectKind ?? "non_git",
  };
}

export class DirectoryRefreshSupersededError extends Error {}

export type { DirectorySourceToken } from "./transaction";
