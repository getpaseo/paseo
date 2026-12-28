import equal from "fast-deep-equal";
import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import type { ViewedTimelineOwner } from "@/timeline/viewed-timeline-sync";
import type { AgentDirectoryEntry } from "@/types/agent-directory";
import {
  appendSubmittedUserMessage,
  isUnreconciledLocalUserMessage,
  handoffCreatedAgentUserMessageToStream,
  removeSubmittedUserMessage,
  type ProviderSwitchItem,
  type StreamItem,
  type TodoEntry,
  type UserMessageItem,
} from "@/types/stream";
import {
  acceptMessageSubmission,
  beginMessageSubmission,
  hasActiveMessageSubmission,
  observeMessageSubmissionCanonical,
  rejectMessageSubmission,
  type MessageSubmissionRecord,
  type MessageSubmissionRejectionOutcome,
} from "@/composer/submission/model";
import type { PendingPermission } from "@/types/shared";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import type {
  AgentPermissionRequest,
  AgentOptionControl,
  JsonValue,
  ProviderOptions,
  AgentProvider,
  AgentMode,
  AgentCapabilityFlags,
  AgentUsage,
  AgentMetric,
  AgentPersistenceHandle,
} from "@getpaseo/protocol/agent-types";
import type {
  AgentBackgroundWorkSummary,
  ServerInfoStatusPayload,
  ProjectPlacementPayload,
  ServerCapabilities,
  WorkspaceDescriptorPayload,
  WorkspaceProjectDescriptorPayload,
} from "@getpaseo/protocol/messages";
import {
  normalizeWorkspaceOpaqueId,
  normalizeWorkspacePath,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";
import {
  createAgentLastActivityCoalescer,
  type AgentLastActivityCommitter,
} from "@/runtime/activity";
import {
  createSessionAgentIndex,
  updateSessionAgentIndex,
  type SessionAgentIndex,
} from "@/stores/session-agent-index";
import {
  buildWorkspaceAgentActivityIndex,
  type WorkspaceAgentActivity,
} from "@/utils/workspace-agent-activity";
import {
  resolveTimelineTurnPresentation,
  resolveTurnPresentation,
  TURN_LIVENESS_IDLE,
  type TurnLiveness,
  type TurnPresentation,
  type UnsettledTurn,
} from "@/timeline/turn-liveness";

export interface AgentRuntimeInfo {
  provider: AgentProvider;
  sessionId: string | null;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  extra?: Record<string, unknown>;
}

export interface Agent {
  serverId: string;
  id: string;
  provider: AgentProvider;
  status: AgentLifecycleStatus;
  backgroundWork?: AgentBackgroundWorkSummary;
  /** Everything the agent waits on once its turn ends. Absent from older daemons. */
  waitingOn?: number;
  turn: TurnLiveness;
  createdAt: Date;
  updatedAt: Date;
  lastUserMessageAt: Date | null;
  lastActivityAt: Date;
  capabilities: AgentCapabilityFlags;
  currentModeId: string | null;
  availableModes: AgentMode[];
  pendingPermissions: AgentPermissionRequest[];
  persistence: AgentPersistenceHandle | null;
  runtimeInfo?: AgentRuntimeInfo;
  usageScopeKey?: string;
  lastUsage?: AgentUsage;
  /** What the provider reports about the session, as label and value rows. */
  sessionMetrics?: AgentMetric[];
  lastError?: string | null;
  title: string | null;
  cwd: string;
  workspaceId?: string;
  model: string | null;
  options?: ProviderOptions;
  controls?: AgentOptionControl[];
  thinkingOptionId?: string | null;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  attentionTimestamp?: Date | null;
  archivedAt?: Date | null;
  /** Background agents stay out of tabs, the subagent track and agent lists. Open them by id. */
  background?: boolean;
  parentAgentId: string | null;
  labels: Record<string, string>;
  metadata?: Record<string, JsonValue>;
  projectPlacement?: ProjectPlacementPayload | null;
}

export type AgentOverlay = (agent: Agent) => Agent;

export interface WorkspaceDescriptor {
  parentWorkspaceId?: string;
  createdAt: Date | null;
  lastUserMessageAt: Date | null;
  id: string;
  /** Null when the workspace belongs to no project. */
  projectId: string | null;
  projectDisplayName: string | null;
  projectCustomName?: string | null;
  projectCustomIconRevision?: string | null;
  projectRootPath: string | null;
  workspaceDirectory: string;
  worktreeSlug?: WorkspaceDescriptorPayload["worktreeSlug"];
  setupStatus?: WorkspaceDescriptorPayload["setupStatus"];
  projectKind: WorkspaceProjectDescriptorPayload["projectKind"] | null;
  workspaceKind: WorkspaceDescriptorPayload["workspaceKind"];
  background?: boolean;
  name: string;
  title?: string | null;
  branch?: string | null;
  pinnedAt?: string | null;
  labels?: string[];
  metadata?: Record<string, JsonValue>;
  status: WorkspaceDescriptorPayload["status"];
  statusEnteredAt: Date | null;
  /** What the workspace's agents wait on in total. Absent from older daemons. */
  waitingOn?: number;
  /** The active heartbeats on the workspace's agents. Absent from older daemons. */
  heartbeatCount?: number;
  archivingAt: string | null;
  diffStat: { additions: number; deletions: number } | null;
  scripts: WorkspaceDescriptorPayload["scripts"];
  gitRuntime?: WorkspaceDescriptorPayload["gitRuntime"];
  githubRuntime?: WorkspaceDescriptorPayload["githubRuntime"];
  forge?: WorkspaceDescriptorPayload["forge"];
  forgeWeb?: WorkspaceDescriptorPayload["forgeWeb"];
  project?: ProjectPlacementPayload;
}

/**
 * Resolves the display branch for a workspace descriptor.
 * When live `gitRuntime.currentBranch` is present (including `null` or `"HEAD"` for a detached
 * HEAD), it is authoritative; when `gitRuntime` has not been hydrated yet (cold-started idle
 * workspace), falls back to the persisted `workspace.branch`.
 */
export function resolveWorkspaceBranch(
  workspace: Pick<WorkspaceDescriptor, "gitRuntime" | "branch">,
): string | null {
  const raw =
    workspace.gitRuntime?.currentBranch !== undefined
      ? workspace.gitRuntime.currentBranch
      : workspace.branch;
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length === 0 || trimmed === "HEAD" ? null : trimmed;
}

function parseOptionalIsoDate(raw: string | null | undefined): Date | null {
  return typeof raw === "string" && raw.length > 0 ? new Date(raw) : null;
}

export function normalizeWorkspaceDescriptor(
  payload: WorkspaceDescriptorPayload,
): WorkspaceDescriptor {
  return {
    // COMPAT(workspaceSortTimes): added in v0.13.0, remove after 2027-04-22.
    createdAt: parseOptionalIsoDate(payload.createdAt),
    lastUserMessageAt: parseOptionalIsoDate(payload.lastUserMessageAt),
    id: normalizeWorkspaceOpaqueId(payload.id) ?? payload.id,
    projectId: payload.projectId,
    projectDisplayName: payload.projectDisplayName,
    projectCustomName: payload.projectCustomName ?? null,
    projectCustomIconRevision: payload.projectCustomIconRevision ?? null,
    projectRootPath: payload.projectRootPath,
    // Canonicalize the workspace directory once, at the store boundary, so every
    // consumer can read workspace.workspaceDirectory directly. Empty means "no
    // usable directory" (older daemons may omit it; the wire field is optional).
    workspaceDirectory: normalizeWorkspacePath(payload.workspaceDirectory) ?? "",
    worktreeSlug: payload.worktreeSlug,
    // COMPAT(workspaceSetupObservation): added in v0.12.0, old hosts omit metadata; remove after 2027-04-19.
    setupStatus: payload.setupStatus ?? null,
    projectKind: payload.projectKind,
    workspaceKind: payload.workspaceKind,
    background: payload.background ?? false,
    parentWorkspaceId: normalizeWorkspaceOpaqueId(payload.parentWorkspaceId) ?? undefined,
    name: payload.name,
    title: payload.title ?? null,
    branch: payload.branch ?? null,
    pinnedAt: payload.pinnedAt ?? null,
    // COMPAT(workspaceLabels): old daemons omit assignments.
    labels: payload.labels ?? [],
    metadata: payload.metadata ?? {},
    status: payload.status,
    statusEnteredAt: parseOptionalIsoDate(payload.statusEnteredAt),
    waitingOn: payload.waitingOn,
    heartbeatCount: payload.heartbeatCount,
    archivingAt: payload.archivingAt ?? null,
    diffStat: payload.diffStat ?? null,
    scripts: (payload.scripts ?? []).map((s) => Object.assign({}, s)),
    gitRuntime: payload.gitRuntime,
    githubRuntime: payload.githubRuntime,
    forge: payload.forge,
    forgeWeb: payload.forgeWeb,
    project: payload.project,
  };
}

export interface ProjectDescriptor {
  projectId: string;
  projectKey?: string | null;
  projectDisplayName: string;
  projectCustomName: string | null;
  projectCustomIconRevision?: string | null;
  projectIconRevision?: string;
  projectRootPath: string;
  projectKind: WorkspaceProjectDescriptorPayload["projectKind"];
}

export function normalizeProjectDescriptor(
  payload: WorkspaceProjectDescriptorPayload,
): ProjectDescriptor {
  return {
    projectId: payload.projectId,
    projectKey: payload.projectKey ?? null,
    projectDisplayName: payload.projectDisplayName,
    projectCustomName: payload.projectCustomName ?? null,
    projectCustomIconRevision: payload.projectCustomIconRevision ?? null,
    projectIconRevision: payload.projectIconRevision,
    projectRootPath: payload.projectRootPath,
    projectKind: payload.projectKind,
  };
}

function preserveWorkspaceDescriptorIdentity(
  incoming: WorkspaceDescriptor,
  existing?: WorkspaceDescriptor | null,
): WorkspaceDescriptor {
  if (existing && equal(existing, incoming)) {
    return existing;
  }
  return incoming;
}

function preserveMapIdentity<Key, Value>(
  existing: Map<Key, Value>,
  incoming: Map<Key, Value>,
): Map<Key, Value> {
  if (existing === incoming) {
    return existing;
  }

  const next = new Map<Key, Value>();
  let changed = existing.size !== incoming.size;
  const existingEntries = existing.entries();

  for (const [key, workspace] of incoming) {
    const existingWorkspace = existing.get(key);
    const nextWorkspace =
      existingWorkspace && equal(existingWorkspace, workspace) ? existingWorkspace : workspace;
    next.set(key, nextWorkspace);
    const existingEntry = existingEntries.next().value;
    if (!existingEntry || existingEntry[0] !== key || existingEntry[1] !== nextWorkspace) {
      changed = true;
    }
  }

  return changed ? next : existing;
}

function preserveAgentFieldIdentity(previous: Agent | undefined, incoming: Agent): Agent {
  if (!previous || previous === incoming) return incoming;
  const next = { ...incoming };
  let changed = Object.keys(previous).length !== Object.keys(next).length;
  for (const key of Object.keys(next) as (keyof Agent)[]) {
    if (next[key] === previous[key]) continue;
    if (key in previous && equal(next[key], previous[key])) {
      Object.assign(next, { [key]: previous[key] });
    } else {
      changed = true;
    }
  }
  return changed ? next : previous;
}

function buildServerBaseView(
  current: Map<string, Agent>,
  bases: Map<string, Agent>,
): Map<string, Agent> {
  let baseView = current;
  let copied = false;
  for (const [id, base] of bases) {
    if (!current.has(id)) continue;
    if (!copied) {
      baseView = new Map(current);
      copied = true;
    }
    baseView.set(id, base);
  }
  return baseView;
}

function shouldDropOverlay(
  serverAgent: Agent | undefined,
  oldBase: Agent | undefined,
): serverAgent is undefined {
  if (!serverAgent) return true;
  if (serverAgent.archivedAt != null) return true;
  return oldBase !== undefined && serverAgent.provider !== oldBase.provider;
}

function projectAgentMapWithOverlays(input: {
  current: Map<string, Agent>;
  otherMap: Map<string, Agent>;
  updater: Map<string, Agent> | ((prev: Map<string, Agent>) => Map<string, Agent>);
  overlays: Map<string, AgentOverlay>;
  bases: Map<string, Agent>;
}): {
  agents: Map<string, Agent>;
  overlays: Map<string, AgentOverlay>;
  bases: Map<string, Agent>;
} | null {
  if (input.overlays.size === 0) {
    const next = typeof input.updater === "function" ? input.updater(input.current) : input.updater;
    return next === input.current
      ? null
      : { agents: next, overlays: input.overlays, bases: input.bases };
  }

  const baseView =
    typeof input.updater === "function"
      ? buildServerBaseView(input.current, input.bases)
      : input.current;
  const rawNext = typeof input.updater === "function" ? input.updater(baseView) : input.updater;
  if (rawNext === baseView) return null;

  const nextAgents = new Map(rawNext);
  let nextOverlays = input.overlays;
  let nextBases = input.bases;
  for (const [id, overlay] of input.overlays) {
    const serverAgent = rawNext.get(id);
    const oldBase = input.bases.get(id);
    if (shouldDropOverlay(serverAgent, oldBase)) {
      // Keep the session overlay when this map dropped the id because it lives in the other map
      // (for example, `agentDetails` clearing after `agents` accepted the directory delta).
      if (!serverAgent && input.otherMap.has(id)) continue;
      if (oldBase && !input.current.has(id)) continue;
      if (nextOverlays === input.overlays) nextOverlays = new Map(input.overlays);
      if (nextBases === input.bases) nextBases = new Map(input.bases);
      nextOverlays.delete(id);
      nextBases.delete(id);
      continue;
    }
    if (nextBases === input.bases) nextBases = new Map(input.bases);
    nextBases.set(id, serverAgent);
    nextAgents.set(id, preserveAgentFieldIdentity(input.current.get(id), overlay(serverAgent)));
  }
  return { agents: nextAgents, overlays: nextOverlays, bases: nextBases };
}

/** Reads the un-overlaid remote snapshot of an agent (used by optimistic mutation queues). */
export function getSessionAgentBase(serverId: string, agentId: string): Agent | null {
  const session = useSessionStore.getState().sessions[serverId];
  if (!session) return null;
  return (
    session.agentOverlayBases.get(agentId) ??
    session.agents.get(agentId) ??
    session.agentDetails.get(agentId) ??
    null
  );
}

export type ExplorerEntryKind = "file" | "directory";

export interface ExplorerEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: ExplorerEntryKind;
  readonly size: number;
  readonly modifiedAt: string;
}

export interface ExplorerDirectory {
  readonly path: string;
  readonly entries: readonly ExplorerEntry[];
}

interface ExplorerRequestState {
  path: string;
  mode: "list";
}

export interface AgentFileExplorerState {
  listingGeneration: number;
  directories: Map<string, ExplorerDirectory>;
  isLoading: boolean;
  lastError: string | null;
  pendingRequest: ExplorerRequestState | null;
  currentPath: string;
  history: string[];
  lastVisitedPath: string;
  selectedEntryPath: string | null;
}

export interface DaemonServerInfo {
  serverId: string;
  hostname: string | null;
  version: string | null;
  machineKind?: string | null;
  desktopManaged?: boolean;
  passwordConfigured?: boolean;
  passwordManagedByEnv?: boolean;
  localCredentialAuth?: boolean;
  permissions?: ServerInfoStatusPayload["permissions"];
  /** The account this connection signed in as. A reconnect can sign in as another one. */
  currentAccount?: ServerInfoStatusPayload["currentAccount"];
  /** The device credential this connection was admitted with: null for none, absent on older hosts. */
  currentCredentialId?: ServerInfoStatusPayload["currentCredentialId"];
  capabilities?: ServerCapabilities;
  features?: ServerInfoStatusPayload["features"];
}

export function toDaemonServerInfo(serverInfo: ServerInfoStatusPayload): DaemonServerInfo {
  return {
    serverId: serverInfo.serverId,
    hostname: serverInfo.hostname ?? null,
    version: serverInfo.version ?? null,
    ...(serverInfo.machineKind !== undefined ? { machineKind: serverInfo.machineKind } : {}),
    ...(serverInfo.desktopManaged !== undefined
      ? { desktopManaged: serverInfo.desktopManaged }
      : {}),
    ...(serverInfo.passwordConfigured !== undefined
      ? { passwordConfigured: serverInfo.passwordConfigured }
      : {}),
    ...(serverInfo.passwordManagedByEnv !== undefined
      ? { passwordManagedByEnv: serverInfo.passwordManagedByEnv }
      : {}),
    ...(serverInfo.localCredentialAuth !== undefined
      ? { localCredentialAuth: serverInfo.localCredentialAuth }
      : {}),
    ...(serverInfo.permissions ? { permissions: serverInfo.permissions } : {}),
    ...(serverInfo.currentAccount ? { currentAccount: serverInfo.currentAccount } : {}),
    ...(serverInfo.currentCredentialId !== undefined
      ? { currentCredentialId: serverInfo.currentCredentialId }
      : {}),
    ...(serverInfo.capabilities ? { capabilities: serverInfo.capabilities } : {}),
    ...(serverInfo.features ? { features: serverInfo.features } : {}),
  };
}

export interface AgentTimelineCursorState {
  epoch: string;
  startSeq: number;
  endSeq: number;
  activeSegmentStartSeq?: number;
  retainedRanges?: Array<{
    startSeq: number;
    endSeq: number;
    hasOlder?: boolean;
  }>;
}

/** The latest conversation rewind applied to an agent's history, by its sequence number. */
export interface AgentTimelineRewind {
  epoch: string;
  seq: number;
}

/** What of the daemon's history is loaded. A live row can start `range` before the first page. */
interface AgentTimelineCoverage {
  range: AgentTimelineCursorState | null;
  older: "available" | "none";
}

export type AgentTimelineState = AgentTimelineCoverage &
  (
    | { status: "cold" }
    | { status: "painted"; items: StreamItem[] }
    | { status: "synced"; items: StreamItem[]; newer: "available" | "none" }
  );

/** The agent's cached history has been read, so a cold timeline now waits on the host. */
export function hasRestoredCachedTimeline(
  session: SessionState | undefined,
  agentId: string,
): boolean {
  return session?.agentCachedTimelineRestored.get(agentId) === true;
}

/** What a loading agent pane waits for, and whether the cache can still answer or only the host. */
export interface AgentLoadingWait {
  waitingFor: "agent" | "history";
  source: "cache" | "host";
}

export function selectAgentLoadingWait(
  session: SessionState | undefined,
  agentId: string,
): AgentLoadingWait {
  const hasAgent = Boolean(session?.agents.has(agentId) || session?.agentDetails.has(agentId));
  if (!hasAgent) {
    return {
      waitingFor: "agent",
      source: session?.hasRestoredCachedDirectory ? "host" : "cache",
    };
  }
  return {
    waitingFor: "history",
    source: hasRestoredCachedTimeline(session, agentId) ? "host" : "cache",
  };
}

export function selectAgentTimelineState(
  session: SessionState | undefined,
  agentId: string,
): AgentTimelineState {
  if (!session) return { status: "cold", range: null, older: "none" };
  const items = session.agentStreamTail.get(agentId) ?? [];
  const coverage: AgentTimelineCoverage = {
    range: session.agentTimelineCursor.get(agentId) ?? null,
    older: session.agentTimelineHasOlder.get(agentId) === true ? "available" : "none",
  };
  if (session.agentAuthoritativeHistoryApplied.get(agentId) === true) {
    return {
      status: "synced",
      ...coverage,
      items,
      newer: session.agentTimelineHasNewer.get(agentId) === true ? "available" : "none",
    };
  }
  // The first rows of a new chat can still be streaming, with nothing settled below them yet.
  const isStreamingFirstRows =
    coverage.range !== null && (session.agentStreamHead.get(agentId)?.length ?? 0) > 0;
  if (items.length === 0 && !isStreamingFirstRows) return { status: "cold", ...coverage };
  return { status: "painted", ...coverage, items };
}

/** Where the loaded history ends, live rows included. A display-only saved copy has no such place. */
export function selectLoadedTimelineEnd(
  session: SessionState | undefined,
  agentId: string,
): { epoch: string; endSeq: number } | undefined {
  const { range } = selectAgentTimelineState(session, agentId);
  return range ? { epoch: range.epoch, endSeq: range.endSeq } : undefined;
}

/** Text of the loaded user messages, newest first, with back-to-back repeats collapsed. */
export function selectAgentSentMessages(
  session: SessionState | undefined,
  agentId: string,
): string[] {
  if (!session) return [];
  const items = [
    ...(session.agentStreamTail.get(agentId) ?? []),
    ...(session.agentStreamHead.get(agentId) ?? []),
  ];
  const messages: string[] = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== "user_message" || item.text.trim().length === 0) continue;
    if (messages[messages.length - 1] === item.text) continue;
    messages.push(item.text);
  }
  return messages;
}

export function selectAgentTurnPresentation(
  session: SessionState | undefined,
  agentId: string,
): TurnPresentation {
  return resolveTurnPresentation(
    session?.agents.get(agentId)?.turn ??
      session?.agentDetails.get(agentId)?.turn ??
      TURN_LIVENESS_IDLE,
    hasActiveMessageSubmission(session?.messageSubmissions.get(agentId)),
  );
}

/** Turn state for the chat's own timeline. Every other surface reads the true status above. */
export function selectAgentTimelineTurnPresentation(
  session: SessionState | undefined,
  agentId: string,
): TurnPresentation {
  return resolveTimelineTurnPresentation(
    selectAgentTurnPresentation(session, agentId),
    session?.agentTimelineUnsettledTurn.get(agentId),
  );
}

/** The unsettled turn a chat's messages carry: the one open right now, or the one it holds. */
export function selectAgentUnsettledTurn(
  session: SessionState | undefined,
  agentId: string,
): UnsettledTurn | undefined {
  const turn = session?.agents.get(agentId)?.turn ?? session?.agentDetails.get(agentId)?.turn;
  if (turn?.phase === "open") return { turnId: turn.turnId, startedAt: turn.startedAt };
  return session?.agentTimelineUnsettledTurn.get(agentId);
}

function withUnsettledTurn(
  current: Map<string, UnsettledTurn>,
  agentId: string,
  turn: UnsettledTurn,
): Map<string, UnsettledTurn> {
  const held = current.get(agentId);
  // COMPAT(agentTurnIdentity): added in v0.2.6, remove after 2027-01-31 once daemon floor >= v0.2.6.
  // Hosts without turn ids report null for every turn, so only the start time tells two turns apart.
  if (held?.turnId === turn.turnId && held?.startedAt?.getTime() === turn.startedAt?.getTime()) {
    return current;
  }
  const next = new Map(current);
  next.set(agentId, turn);
  return next;
}

// Both keep the map's identity when nothing changes.
function withEntry<V>(current: Map<string, V>, key: string, value: V): Map<string, V> {
  if (current.has(key) && current.get(key) === value) return current;
  return new Map(current).set(key, value);
}

function withoutEntry<V>(current: Map<string, V>, key: string): Map<string, V> {
  if (!current.has(key)) return current;
  const next = new Map(current);
  next.delete(key);
  return next;
}

function observeSubmissions(
  current: SessionState["messageSubmissions"],
  agentId: string,
  acknowledgedClientMessageIds: readonly string[],
): SessionState["messageSubmissions"] {
  const held = current.get(agentId) ?? [];
  const observed = observeMessageSubmissionCanonical(held, acknowledgedClientMessageIds);
  if (observed === held) return current;
  return observed.length > 0
    ? withEntry(current, agentId, observed)
    : withoutEntry(current, agentId);
}

/** Publishes the fields that differ, or returns `prev` so that no subscriber runs. */
function commitSessionFields<State extends { sessions: Record<string, SessionState> }>(
  prev: State,
  serverId: string,
  next: Partial<SessionState>,
): State {
  const session = prev.sessions[serverId];
  const fields = Object.keys(next) as (keyof SessionState)[];
  if (fields.every((field) => next[field] === session[field])) return prev;
  return { ...prev, sessions: { ...prev.sessions, [serverId]: { ...session, ...next } } };
}

// The messages that bring a chat current settle its turn in this same commit.
function commitUnsettledTurn(
  current: Map<string, UnsettledTurn>,
  agentId: string,
  commit: { synchronized: boolean; unsettledTurn?: UnsettledTurn },
): Map<string, UnsettledTurn> {
  if (commit.synchronized) return withoutEntry(current, agentId);
  if (commit.unsettledTurn) return withUnsettledTurn(current, agentId, commit.unsettledTurn);
  return current;
}

function latestTasksFromStream(items: readonly StreamItem[]): TodoEntry[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "todo_list") return item.items;
  }
  return [];
}

function updateAgentTasks(
  current: Map<string, TodoEntry[]>,
  agentId: string,
  taskSnapshot: TodoEntry[] | undefined,
): Map<string, TodoEntry[]> {
  if (taskSnapshot === undefined || equal(current.get(agentId) ?? [], taskSnapshot)) return current;
  const next = new Map(current);
  if (taskSnapshot.length > 0) next.set(agentId, taskSnapshot);
  else next.delete(agentId);
  return next;
}

// Must exceed the host queue's 100-item cap so a full-batch dispatch never evicts earlier IDs
// before the server removes the batch from the queue.
const MAX_OBSERVED_DELIVERED_QUEUE_IDS = 256;

function mergeObservedDeliveredQueueIds(
  current: Map<string, ReadonlySet<string>>,
  agentId: string,
  incoming: readonly string[] | undefined,
): Map<string, ReadonlySet<string>> {
  if (!incoming || incoming.length === 0) return current;
  const existing = current.get(agentId);
  let hasNew = false;
  for (const id of incoming) {
    if (!existing?.has(id)) {
      hasNew = true;
      break;
    }
  }
  if (!hasNew) return current;
  const merged = new Set(existing);
  for (const id of incoming) {
    merged.delete(id);
    merged.add(id);
  }
  while (merged.size > MAX_OBSERVED_DELIVERED_QUEUE_IDS) {
    const oldest = merged.values().next().value;
    if (oldest === undefined) break;
    merged.delete(oldest);
  }
  const next = new Map(current);
  next.set(agentId, merged);
  return next;
}

export type WorkspaceRestoreStatus = "restoring" | "failed" | "needs-host-upgrade";

// Per-session state
export interface SessionState {
  serverId: string;

  // Daemon client (immutable reference)
  client: DaemonClient | null;
  clientGeneration: number;
  viewedTimelineSync: ViewedTimelineOwner | null;

  // Server metadata (from server_info handshake)
  serverInfo: DaemonServerInfo | null;
  /** The accounts on this host as it last listed them, null while that is not known yet. */
  accounts: readonly AccessAccountSummary[] | null;

  // Hydration status
  hasHydratedAgents: boolean;
  hasHydratedWorkspaces: boolean;
  hasWorkspaceDirectorySnapshot: boolean;
  /** The cached directory has been read, so whatever it holds is in this session. */
  hasRestoredCachedDirectory: boolean;

  // Audio state
  isPlayingAudio: boolean;

  // Focus
  focusedAgentId: string | null;
  focusedTerminalId: string | null;

  // Stream state (head/tail model)
  agentStreamTail: Map<string, StreamItem[]>;
  agentStreamHead: Map<string, StreamItem[]>;
  agentTasks: Map<string, TodoEntry[]>;
  messageSubmissions: Map<string, MessageSubmissionRecord[]>;
  /** Accepted queued message IDs already committed to the live timeline (bounded per agent). */
  observedDeliveredQueueIds: Map<string, ReadonlySet<string>>;
  agentTimelineCursor: Map<string, AgentTimelineCursorState>;
  agentTimelineUnsettledTurn: Map<string, UnsettledTurn>;
  agentTimelineHasOlder: Map<string, boolean>;
  agentTimelineHasNewer: Map<string, boolean>;
  agentTimelineLatestRewind: Map<string, AgentTimelineRewind>;
  agentTimelineOlderFetchInFlight: Map<string, boolean>;
  historySyncGeneration: number;
  agentHistorySyncGeneration: Map<string, number>;
  agentAuthoritativeHistoryApplied: Map<string, boolean>;
  /**
   * How many mounted views render each chat's transcript, shown or not. A mounted chat keeps its
   * transcript; the count lives here so it outlasts a replaced timeline owner.
   */
  mountedAgentTimelines: Map<string, number>;
  /** Chats in the order they were last shown, as the previous timeline owner left them. */
  shownAgentTimelines: readonly string[];
  agentCachedTimelineRestored: Map<string, boolean>;

  // Initializing agents (used for UI loading state)
  initializingAgents: Map<string, boolean>;

  // Agents
  agents: Map<string, Agent>;
  // Derived from `agents`; every write to `agents` updates both of these.
  agentIndex: SessionAgentIndex;
  workspaceAgentActivity: Map<string, WorkspaceAgentActivity>;
  agentDetails: Map<string, Agent>;
  // Pending optimistic projections layered onto `agents` / `agentDetails`.
  // `agentOverlayBases` keeps the un-overlaid remote snapshot only for overlaid ids.
  agentOverlays: Map<string, AgentOverlay>;
  agentOverlayBases: Map<string, Agent>;
  workspaces: Map<string, WorkspaceDescriptor>;
  // All active project descriptors, keyed by host-local projectId.
  projects: Map<string, ProjectDescriptor>;
  // Transient restore state for archived workspaces, keyed by normalized
  // workspaceId. Cleared in mergeWorkspaces when the descriptor lands.
  restoringWorkspaces: Map<string, WorkspaceRestoreStatus>;

  // Permissions
  pendingPermissions: Map<string, PendingPermission>;

  // File explorer
  fileExplorer: Map<string, AgentFileExplorerState>;
}

// Global store state
interface SessionStoreState {
  sessions: Record<string, SessionState>;

  // Agent activity timestamps (top-level, keyed by agentId to prevent cascade rerenders)
  agentLastActivity: Map<string, Date>;
}

// Action types
interface SessionStoreActions {
  // Session management
  initializeSession: (
    serverId: string,
    client: DaemonClient | null,
    clientGeneration?: number,
  ) => void;
  clearSession: (serverId: string) => void;
  getSession: (serverId: string) => SessionState | undefined;
  updateSessionClient: (serverId: string, client: DaemonClient, clientGeneration?: number) => void;
  setViewedTimelineSync: (serverId: string, sync: ViewedTimelineOwner | null) => void;
  updateSessionServerInfo: (serverId: string, info: DaemonServerInfo) => void;
  setAccounts: (serverId: string, accounts: readonly AccessAccountSummary[]) => void;

  // Audio state
  setIsPlayingAudio: (serverId: string, playing: boolean) => void;

  // Focus
  setFocusedAgentId: (serverId: string, agentId: string | null) => void;
  setFocusedTerminalId: (serverId: string, terminalId: string | null) => void;

  // Stream state (head/tail model)
  setAgentStreamTail: (
    serverId: string,
    state:
      | Map<string, StreamItem[]>
      | ((prev: Map<string, StreamItem[]>) => Map<string, StreamItem[]>),
  ) => void;
  setAgentStreamHead: (
    serverId: string,
    state:
      | Map<string, StreamItem[]>
      | ((prev: Map<string, StreamItem[]>) => Map<string, StreamItem[]>),
  ) => void;
  setAgentStreamState: (
    serverId: string,
    agentId: string,
    state: {
      tail?: StreamItem[];
      head?: StreamItem[];
      acknowledgedClientMessageIds?: readonly string[];
      deliveredQueueMessageIds?: readonly string[];
      taskSnapshot?: TodoEntry[];
    },
  ) => void;
  beginAgentMessageSubmission: (
    serverId: string,
    agentId: string,
    message: UserMessageItem,
    options?: { providerSwitch?: ProviderSwitchItem },
  ) => void;
  acceptAgentMessageSubmission: (
    serverId: string,
    agentId: string,
    clientMessageId: string,
  ) => void;
  releaseAgentMessageSubmission: (
    serverId: string,
    agentId: string,
    clientMessageId: string,
  ) => void;
  rejectAgentMessageSubmission: (
    serverId: string,
    agentId: string,
    clientMessageId: string,
  ) => MessageSubmissionRejectionOutcome;
  handoffCreatedAgentUserMessage: (
    serverId: string,
    agentId: string,
    message: UserMessageItem,
  ) => boolean;
  clearAgentStreamHead: (serverId: string, agentId: string) => void;
  /** Drops every piece of one chat's resident transcript: rows, cursors, paging and sync marks. */
  releaseAgentTimeline: (serverId: string, agentId: string) => void;
  /** Records a mounted view of one chat's transcript. Call the result when it unmounts. */
  mountAgentTimeline: (serverId: string, agentId: string) => () => void;
  rememberShownAgentTimelines: (serverId: string, agentIds: readonly string[]) => void;
  setAgentTimelineCursor: (
    serverId: string,
    state:
      | Map<string, AgentTimelineCursorState>
      | ((prev: Map<string, AgentTimelineCursorState>) => Map<string, AgentTimelineCursorState>),
  ) => void;
  setAgentTimelineHasOlder: (
    serverId: string,
    state: Map<string, boolean> | ((prev: Map<string, boolean>) => Map<string, boolean>),
  ) => void;
  /** Records a rewind applied to the agent's history; an older one of the same history is ignored. */
  recordAgentTimelineRewind: (
    serverId: string,
    agentId: string,
    rewind: AgentTimelineRewind,
  ) => void;
  setAgentTimelineOlderFetchInFlight: (
    serverId: string,
    state: Map<string, boolean> | ((prev: Map<string, boolean>) => Map<string, boolean>),
  ) => void;
  bumpHistorySyncGeneration: (serverId: string) => void;
  setAgentAuthoritativeHistoryApplied: (
    serverId: string,
    agentId: string,
    applied: boolean,
  ) => void;
  applyAgentTimelineResponseState: (
    serverId: string,
    agentId: string,
    state: {
      items: StreamItem[];
      head: StreamItem[];
      range: AgentTimelineCursorState | null;
      older: "available" | "none" | "unchanged";
      newer: boolean;
      synchronized: boolean;
      acknowledgedClientMessageIds: string[];
      unsettledTurn?: UnsettledTurn;
    },
    /** Whether the response changed anything held. */
  ) => boolean;
  /** A page that repeats rows already held: only what it says about the chat applies. */
  applyDiscardedTimelineResponse: (
    serverId: string,
    agentId: string,
    state: { newer: boolean; synchronized: boolean; acknowledgedClientMessageIds: string[] },
    /** Whether the response changed anything held. */
  ) => boolean;
  setAgentTimelineUnsettledTurn: (
    serverId: string,
    agentId: string,
    turn: UnsettledTurn | null,
  ) => void;

  // Initializing agents
  setInitializingAgents: (
    serverId: string,
    state: Map<string, boolean> | ((prev: Map<string, boolean>) => Map<string, boolean>),
  ) => void;

  // Agents
  setAgents: (
    serverId: string,
    agents: Map<string, Agent> | ((prev: Map<string, Agent>) => Map<string, Agent>),
  ) => void;
  setAgentDetails: (
    serverId: string,
    agents: Map<string, Agent> | ((prev: Map<string, Agent>) => Map<string, Agent>),
  ) => void;
  setAgentOverlay: (serverId: string, agentId: string, overlay: AgentOverlay | null) => void;
  setWorkspaces: (
    serverId: string,
    workspaces:
      | Map<string, WorkspaceDescriptor>
      | ((prev: Map<string, WorkspaceDescriptor>) => Map<string, WorkspaceDescriptor>),
  ) => void;
  mergeWorkspaces: (serverId: string, workspaces: Iterable<WorkspaceDescriptor>) => void;
  removeWorkspace: (serverId: string, workspaceId: string) => void;
  setProjects: (serverId: string, projects: Iterable<ProjectDescriptor>) => void;
  upsertProject: (serverId: string, project: ProjectDescriptor) => void;
  removeProject: (serverId: string, projectId: string) => void;
  setWorkspaceRestoreStatus: (
    serverId: string,
    workspaceId: string,
    status: WorkspaceRestoreStatus,
  ) => void;
  clearWorkspaceRestoreStatus: (serverId: string, workspaceId: string) => void;

  // Agent activity timestamps
  setAgentLastActivity: (agentId: string, timestamp: Date) => void;
  setAgentLastActivityBatch: (
    updates: Map<string, Date> | ((prev: Map<string, Date>) => Map<string, Date>),
  ) => void;
  flushAgentLastActivity: () => void;

  // Permissions
  setPendingPermissions: (
    serverId: string,
    perms:
      | Map<string, PendingPermission>
      | ((prev: Map<string, PendingPermission>) => Map<string, PendingPermission>),
  ) => void;

  // File explorer
  setFileExplorer: (
    serverId: string,
    state:
      | Map<string, AgentFileExplorerState>
      | ((prev: Map<string, AgentFileExplorerState>) => Map<string, AgentFileExplorerState>),
  ) => void;

  // Hydration
  setHasHydratedAgents: (serverId: string, hydrated: boolean) => void;
  setHasHydratedWorkspaces: (serverId: string, hydrated: boolean) => void;
  setHasWorkspaceDirectorySnapshot: (serverId: string, available: boolean) => void;
  markCachedDirectoryRestored: (serverId: string) => void;
  markCachedTimelineRestored: (serverId: string, agentId: string) => void;

  // Agent directory (derived from agents)
  getAgentDirectory: (serverId: string) => AgentDirectoryEntry[] | undefined;
}

type SessionStore = SessionStoreState & SessionStoreActions;

const agentLastActivityCoalescer = createAgentLastActivityCoalescer();

// Helper to create initial session state
function createInitialSessionState(
  serverId: string,
  client: DaemonClient | null,
  clientGeneration = 0,
): SessionState {
  return {
    serverId,
    client,
    clientGeneration,
    viewedTimelineSync: null,
    serverInfo: null,
    accounts: null,
    hasHydratedAgents: false,
    hasHydratedWorkspaces: false,
    hasWorkspaceDirectorySnapshot: false,
    hasRestoredCachedDirectory: false,
    isPlayingAudio: false,
    focusedAgentId: null,
    focusedTerminalId: null,
    agentStreamTail: new Map(),
    agentStreamHead: new Map(),
    agentTasks: new Map(),
    messageSubmissions: new Map(),
    observedDeliveredQueueIds: new Map(),
    agentTimelineCursor: new Map(),
    agentTimelineUnsettledTurn: new Map(),
    agentTimelineHasOlder: new Map(),
    agentTimelineHasNewer: new Map(),
    agentTimelineLatestRewind: new Map(),
    agentTimelineOlderFetchInFlight: new Map(),
    historySyncGeneration: 0,
    agentHistorySyncGeneration: new Map(),
    agentAuthoritativeHistoryApplied: new Map(),
    mountedAgentTimelines: new Map(),
    shownAgentTimelines: [],
    agentCachedTimelineRestored: new Map(),
    initializingAgents: new Map(),
    agents: new Map(),
    agentIndex: createSessionAgentIndex(),
    workspaceAgentActivity: new Map(),
    agentDetails: new Map(),
    agentOverlays: new Map(),
    agentOverlayBases: new Map(),
    workspaces: new Map(),
    projects: new Map(),
    restoringWorkspaces: new Map(),
    pendingPermissions: new Map(),
    fileExplorer: new Map(),
  };
}

/** The only way to write `agents`, so what is derived from it cannot fall behind. */
function replaceSessionAgents(
  session: SessionState,
  agents: Map<string, Agent>,
): Pick<SessionState, "agents" | "agentIndex" | "workspaceAgentActivity"> {
  if (agents === session.agents) {
    const { agentIndex, workspaceAgentActivity } = session;
    return { agents, agentIndex, workspaceAgentActivity };
  }
  return {
    agents,
    agentIndex: updateSessionAgentIndex({
      index: session.agentIndex,
      serverId: session.serverId,
      previous: session.agents,
      next: agents,
    }),
    workspaceAgentActivity: buildWorkspaceAgentActivityIndex(
      agents,
      session.workspaceAgentActivity,
    ),
  };
}

function areServerCapabilitiesEqual(
  current: ServerCapabilities | undefined,
  next: ServerCapabilities | undefined,
): boolean {
  return JSON.stringify(current ?? null) === JSON.stringify(next ?? null);
}

function areServerInfoFeaturesEqual(
  current: ServerInfoStatusPayload["features"] | undefined,
  next: ServerInfoStatusPayload["features"] | undefined,
): boolean {
  return JSON.stringify(current ?? null) === JSON.stringify(next ?? null);
}

function areServerInfoPermissionsEqual(
  left: ServerInfoStatusPayload["permissions"] | undefined,
  right: ServerInfoStatusPayload["permissions"] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((permission, index) => permission === right[index]);
}

function areServerInfoAuthFieldsEqual(
  currentServerInfo: DaemonServerInfo,
  input: {
    nextPasswordConfigured: boolean | undefined;
    nextPasswordManagedByEnv: boolean | undefined;
    nextLocalCredentialAuth: boolean | undefined;
    nextPermissions: ServerInfoStatusPayload["permissions"] | undefined;
    nextCurrentAccount: ServerInfoStatusPayload["currentAccount"];
    nextCurrentCredentialId: ServerInfoStatusPayload["currentCredentialId"];
  },
): boolean {
  const account = currentServerInfo.currentAccount;
  const nextAccount = input.nextCurrentAccount;
  return (
    currentServerInfo.passwordConfigured === input.nextPasswordConfigured &&
    currentServerInfo.passwordManagedByEnv === input.nextPasswordManagedByEnv &&
    currentServerInfo.localCredentialAuth === input.nextLocalCredentialAuth &&
    areServerInfoPermissionsEqual(currentServerInfo.permissions, input.nextPermissions) &&
    currentServerInfo.currentCredentialId === input.nextCurrentCredentialId &&
    account?.id === nextAccount?.id &&
    account?.label === nextAccount?.label &&
    account?.avatarRevision === nextAccount?.avatarRevision
  );
}

function isSessionServerInfoUnchanged(input: {
  currentServerInfo: SessionState["serverInfo"] | undefined;
  nextHostname: string | null;
  nextVersion: string | null;
  nextMachineKind: string | null;
  nextDesktopManaged: boolean | undefined;
  nextPasswordConfigured: boolean | undefined;
  nextPasswordManagedByEnv: boolean | undefined;
  nextLocalCredentialAuth: boolean | undefined;
  nextPermissions: ServerInfoStatusPayload["permissions"] | undefined;
  nextCurrentAccount: ServerInfoStatusPayload["currentAccount"];
  nextCurrentCredentialId: ServerInfoStatusPayload["currentCredentialId"];
  nextCapabilities: ServerCapabilities | undefined;
  nextFeatures: ServerInfoStatusPayload["features"] | undefined;
  nextServerId: string;
}): boolean {
  const { currentServerInfo } = input;
  if (!currentServerInfo) {
    return false;
  }
  const prevHostname = currentServerInfo.hostname?.trim() || null;
  const prevVersion = currentServerInfo.version?.trim() || null;
  const prevMachineKind = currentServerInfo.machineKind?.trim() || null;
  return (
    currentServerInfo.serverId === input.nextServerId &&
    prevHostname === input.nextHostname &&
    prevVersion === input.nextVersion &&
    prevMachineKind === input.nextMachineKind &&
    currentServerInfo.desktopManaged === input.nextDesktopManaged &&
    areServerInfoAuthFieldsEqual(currentServerInfo, input) &&
    areServerCapabilitiesEqual(currentServerInfo.capabilities, input.nextCapabilities) &&
    areServerInfoFeaturesEqual(currentServerInfo.features, input.nextFeatures)
  );
}

export const useSessionStore = create<SessionStore>()(
  subscribeWithSelector((set, get) => {
    const commitActivityUpdates: AgentLastActivityCommitter = (updates) => {
      set((prev) => {
        let nextActivity: Map<string, Date> | null = null;
        for (const [agentId, timestamp] of updates.entries()) {
          const current = prev.agentLastActivity.get(agentId);
          if (current && current.getTime() >= timestamp.getTime()) {
            continue;
          }
          if (!nextActivity) {
            nextActivity = new Map(prev.agentLastActivity);
          }
          nextActivity.set(agentId, timestamp);
        }
        if (!nextActivity) {
          return prev;
        }
        return {
          ...prev,
          agentLastActivity: nextActivity,
        };
      });
    };
    agentLastActivityCoalescer.setCommitter(commitActivityUpdates);

    return {
      sessions: {},
      agentLastActivity: new Map(),

      // Session management
      initializeSession: (serverId, client, clientGeneration) => {
        set((prev) => {
          if (prev.sessions[serverId]) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: createInitialSessionState(serverId, client, clientGeneration),
            },
          };
        });
      },

      clearSession: (serverId) => {
        agentLastActivityCoalescer.flushNow();
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextSessions = { ...prev.sessions };
          delete nextSessions[serverId];
          let nextActivity = prev.agentLastActivity;
          if (session.agents.size > 0 || session.agentDetails.size > 0) {
            const candidate = new Map(prev.agentLastActivity);
            let changed = false;
            for (const agentId of new Set([
              ...session.agents.keys(),
              ...session.agentDetails.keys(),
            ])) {
              if (candidate.delete(agentId)) {
                changed = true;
              }
              agentLastActivityCoalescer.deletePending(agentId);
            }
            if (changed) {
              nextActivity = candidate;
            }
          }
          return {
            ...prev,
            sessions: nextSessions,
            agentLastActivity: nextActivity,
          };
        });
      },

      updateSessionClient: (serverId, client, clientGeneration = 0) => {
        set((prev) => {
          const session = prev.sessions[serverId];

          if (!session) {
            return prev;
          }

          if (session.client === client && session.clientGeneration === clientGeneration) {
            return prev;
          }

          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                client,
                clientGeneration,
              },
            },
          };
        });
      },

      setViewedTimelineSync: (serverId, viewedTimelineSync) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.viewedTimelineSync === viewedTimelineSync) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, viewedTimelineSync },
            },
          };
        });
      },

      setAccounts: (serverId, accounts) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          return {
            ...prev,
            sessions: { ...prev.sessions, [serverId]: { ...session, accounts } },
          };
        });
      },

      updateSessionServerInfo: (serverId, info) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }

          const nextHostname = info.hostname?.trim() || null;
          const nextVersion = info.version?.trim() || null;
          const nextMachineKind = info.machineKind?.trim() || null;
          const nextDesktopManaged = info.desktopManaged;
          const nextPasswordConfigured = info.passwordConfigured;
          const nextPasswordManagedByEnv = info.passwordManagedByEnv;
          const nextLocalCredentialAuth = info.localCredentialAuth;
          const nextPermissions = info.permissions;
          const nextCurrentAccount = info.currentAccount;
          const nextCurrentCredentialId = info.currentCredentialId;
          const nextCapabilities = info.capabilities;
          const nextFeatures = info.features;

          if (
            isSessionServerInfoUnchanged({
              currentServerInfo: session.serverInfo,
              nextHostname,
              nextVersion,
              nextMachineKind,
              nextDesktopManaged,
              nextPasswordConfigured,
              nextPasswordManagedByEnv,
              nextLocalCredentialAuth,
              nextPermissions,
              nextCurrentAccount,
              nextCurrentCredentialId,
              nextCapabilities,
              nextFeatures,
              nextServerId: info.serverId,
            })
          ) {
            return prev;
          }

          const { machineKind: _untrimmed, ...converted } = info;
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                serverInfo: {
                  ...converted,
                  hostname: nextHostname,
                  version: nextVersion,
                  ...(nextMachineKind !== null ? { machineKind: nextMachineKind } : {}),
                },
              },
            },
          };
        });
      },

      getSession: (serverId) => {
        return get().sessions[serverId];
      },

      // Audio state
      setIsPlayingAudio: (serverId, playing) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.isPlayingAudio === playing) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, isPlayingAudio: playing },
            },
          };
        });
      },

      // Focus
      setFocusedAgentId: (serverId, agentId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.focusedAgentId === agentId) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                focusedAgentId: agentId,
              },
            },
          };
        });
      },

      setFocusedTerminalId: (serverId, terminalId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.focusedTerminalId === terminalId) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                focusedTerminalId: terminalId,
              },
            },
          };
        });
      },

      // Stream state (head/tail model)
      setAgentStreamTail: (serverId, state) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextState = typeof state === "function" ? state(session.agentStreamTail) : state;
          if (session.agentStreamTail === nextState) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentStreamTail: nextState },
            },
          };
        });
      },

      setAgentStreamHead: (serverId, state) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextState = typeof state === "function" ? state(session.agentStreamHead) : state;
          if (session.agentStreamHead === nextState) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentStreamHead: nextState },
            },
          };
        });
      },

      setAgentStreamState: (serverId, agentId, state) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }

          let nextTail = session.agentStreamTail;
          let nextHead = session.agentStreamHead;
          let changedTail = false;
          let changedHead = false;

          if (state.tail !== undefined) {
            const existingTail = session.agentStreamTail.get(agentId);
            if (existingTail !== state.tail) {
              nextTail = new Map(session.agentStreamTail);
              nextTail.set(agentId, state.tail);
              changedTail = true;
            }
          }

          if (state.head !== undefined) {
            const existingHead = session.agentStreamHead.get(agentId);
            const shouldDeleteHead = state.head.length === 0;
            if (shouldDeleteHead) {
              if (session.agentStreamHead.has(agentId)) {
                nextHead = new Map(session.agentStreamHead);
                nextHead.delete(agentId);
                changedHead = true;
              }
            } else if (existingHead !== state.head) {
              nextHead = new Map(session.agentStreamHead);
              nextHead.set(agentId, state.head);
              changedHead = true;
            }
          }

          const messageSubmissions = observeSubmissions(
            session.messageSubmissions,
            agentId,
            state.acknowledgedClientMessageIds ?? [],
          );
          const changedSubmissions = messageSubmissions !== session.messageSubmissions;
          const agentTasks = updateAgentTasks(session.agentTasks, agentId, state.taskSnapshot);
          const changedTasks = agentTasks !== session.agentTasks;
          const observedDeliveredQueueIds = mergeObservedDeliveredQueueIds(
            session.observedDeliveredQueueIds,
            agentId,
            state.deliveredQueueMessageIds,
          );
          const changedDelivered = observedDeliveredQueueIds !== session.observedDeliveredQueueIds;

          if (
            !changedTail &&
            !changedHead &&
            !changedSubmissions &&
            !changedTasks &&
            !changedDelivered
          ) {
            return prev;
          }

          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                agentStreamTail: nextTail,
                agentStreamHead: nextHead,
                agentTasks,
                messageSubmissions,
                observedDeliveredQueueIds,
              },
            },
          };
        });
      },

      beginAgentMessageSubmission: (serverId, agentId, message, options) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          if (!message.clientMessageId) {
            throw new Error("Beginning a message submission requires client identity");
          }
          const currentTail = session.agentStreamTail.get(agentId) ?? [];
          const currentHead = session.agentStreamHead.get(agentId) ?? [];
          const stream = appendSubmittedUserMessage({
            tail: currentTail,
            head: currentHead,
            message,
            providerSwitch: options?.providerSwitch,
          });
          const existing = [...currentTail, ...currentHead].find(
            (item) =>
              item.kind === "user_message" && item.clientMessageId === message.clientMessageId,
          );
          const existingTimelineRow =
            existing?.kind === "user_message" && !isUnreconciledLocalUserMessage(existing);
          const submissions = beginMessageSubmission(
            session.messageSubmissions.get(agentId) ?? [],
            {
              clientMessageId: message.clientMessageId,
              ...(existingTimelineRow ? { existingTimelineRow: true as const } : {}),
            },
          );
          const messageSubmissions = new Map(session.messageSubmissions);
          messageSubmissions.set(agentId, submissions);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                agentStreamTail:
                  stream.tail === currentTail
                    ? session.agentStreamTail
                    : new Map(session.agentStreamTail).set(agentId, stream.tail),
                agentStreamHead:
                  stream.head === currentHead
                    ? session.agentStreamHead
                    : new Map(session.agentStreamHead).set(agentId, stream.head),
                messageSubmissions,
              },
            },
          };
        });
      },

      acceptAgentMessageSubmission: (serverId, agentId, clientMessageId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const currentSubmissions = session.messageSubmissions.get(agentId) ?? [];
          const submissions = acceptMessageSubmission(currentSubmissions, clientMessageId);
          if (submissions === currentSubmissions) return prev;
          const messageSubmissions = new Map(session.messageSubmissions);
          if (submissions.length > 0) {
            messageSubmissions.set(agentId, submissions);
          } else {
            messageSubmissions.delete(agentId);
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, messageSubmissions },
            },
          };
        });
      },

      // Uncertainty ends the local request spinner, but keeps the stable timeline row.
      releaseAgentMessageSubmission: (serverId, agentId, clientMessageId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const messageSubmissions = new Map(session.messageSubmissions);
          const remaining = (messageSubmissions.get(agentId) ?? []).filter(
            (item) => item.clientMessageId !== clientMessageId,
          );
          if (remaining.length) messageSubmissions.set(agentId, remaining);
          else messageSubmissions.delete(agentId);
          return {
            ...prev,
            sessions: { ...prev.sessions, [serverId]: { ...session, messageSubmissions } },
          };
        });
      },

      rejectAgentMessageSubmission: (serverId, agentId, clientMessageId) => {
        let outcome: MessageSubmissionRejectionOutcome = "unknown";
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const currentTail = session.agentStreamTail.get(agentId) ?? [];
          const currentHead = session.agentStreamHead.get(agentId) ?? [];
          const currentSubmissions = session.messageSubmissions.get(agentId) ?? [];
          const result = rejectMessageSubmission(currentSubmissions, clientMessageId);
          outcome = result.outcome;
          if (outcome === "unknown" && result.submissions === currentSubmissions) return prev;
          const stream =
            outcome === "rejected" &&
            !currentSubmissions.some(
              (item) => item.clientMessageId === clientMessageId && item.existingTimelineRow,
            )
              ? removeSubmittedUserMessage({
                  tail: currentTail,
                  head: currentHead,
                  clientMessageId,
                })
              : { tail: currentTail, head: currentHead };
          const messageSubmissions = new Map(session.messageSubmissions);
          if (result.submissions.length > 0) {
            messageSubmissions.set(agentId, result.submissions);
          } else {
            messageSubmissions.delete(agentId);
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                agentStreamTail:
                  stream.tail === currentTail
                    ? session.agentStreamTail
                    : new Map(session.agentStreamTail).set(agentId, stream.tail),
                agentStreamHead:
                  stream.head === currentHead
                    ? session.agentStreamHead
                    : new Map(session.agentStreamHead).set(agentId, stream.head),
                messageSubmissions,
              },
            },
          };
        });
        return outcome;
      },

      handoffCreatedAgentUserMessage: (serverId, agentId, message) => {
        let didHandoff = false;
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }

          const currentTail = session.agentStreamTail.get(agentId) ?? [];
          const currentHead = session.agentStreamHead.get(agentId) ?? [];
          const result = handoffCreatedAgentUserMessageToStream({
            tail: currentTail,
            head: currentHead,
            message,
          });
          if (!result.changedTail && !result.changedHead) {
            return prev;
          }

          const nextTail = result.changedTail
            ? new Map(session.agentStreamTail).set(agentId, result.tail)
            : session.agentStreamTail;
          const nextHead = result.changedHead
            ? new Map(session.agentStreamHead).set(agentId, result.head)
            : session.agentStreamHead;
          didHandoff = true;

          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                agentStreamTail: nextTail,
                agentStreamHead: nextHead,
              },
            },
          };
        });
        return didHandoff;
      },

      clearAgentStreamHead: (serverId, agentId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          if (!session.agentStreamHead.has(agentId)) {
            return prev;
          }
          const nextHead = new Map(session.agentStreamHead);
          nextHead.delete(agentId);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentStreamHead: nextHead },
            },
          };
        });
      },

      releaseAgentTimeline: (serverId, agentId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const timelineKeys = [
            "agentStreamTail",
            "agentStreamHead",
            "agentTasks",
            "observedDeliveredQueueIds",
            "agentTimelineCursor",
            "agentTimelineUnsettledTurn",
            "agentTimelineHasOlder",
            "agentTimelineHasNewer",
            "agentTimelineOlderFetchInFlight",
            "agentHistorySyncGeneration",
            "agentAuthoritativeHistoryApplied",
            "agentCachedTimelineRestored",
          ] as const satisfies readonly (keyof SessionState)[];
          let next: SessionState | null = null;
          for (const key of timelineKeys) {
            const current: Map<string, unknown> = session[key];
            if (!current.has(agentId)) continue;
            const without = new Map(current);
            without.delete(agentId);
            next = { ...(next ?? session), [key]: without };
          }
          if (!next) return prev;
          return { ...prev, sessions: { ...prev.sessions, [serverId]: next } };
        });
      },

      mountAgentTimeline: (serverId, agentId) => {
        const count = (delta: number) => {
          set((prev) => {
            const session = prev.sessions[serverId];
            if (!session) return prev;
            const mounted = new Map(session.mountedAgentTimelines);
            const views = (mounted.get(agentId) ?? 0) + delta;
            if (views > 0) mounted.set(agentId, views);
            else mounted.delete(agentId);
            return {
              ...prev,
              sessions: {
                ...prev.sessions,
                [serverId]: { ...session, mountedAgentTimelines: mounted },
              },
            };
          });
        };
        count(1);
        return () => count(-1);
      },

      rememberShownAgentTimelines: (serverId, agentIds) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, shownAgentTimelines: agentIds },
            },
          };
        });
      },

      setAgentTimelineCursor: (serverId, state) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextState =
            typeof state === "function" ? state(session.agentTimelineCursor) : state;
          if (session.agentTimelineCursor === nextState) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentTimelineCursor: nextState },
            },
          };
        });
      },

      setAgentTimelineHasOlder: (serverId, state) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextState =
            typeof state === "function" ? state(session.agentTimelineHasOlder) : state;
          if (session.agentTimelineHasOlder === nextState) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentTimelineHasOlder: nextState },
            },
          };
        });
      },

      recordAgentTimelineRewind: (serverId, agentId, rewind) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const current = session.agentTimelineLatestRewind.get(agentId);
          if (current && current.epoch === rewind.epoch && current.seq >= rewind.seq) return prev;
          const next = new Map(session.agentTimelineLatestRewind);
          next.set(agentId, rewind);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentTimelineLatestRewind: next },
            },
          };
        });
      },

      setAgentTimelineOlderFetchInFlight: (serverId, state) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextState =
            typeof state === "function" ? state(session.agentTimelineOlderFetchInFlight) : state;
          if (session.agentTimelineOlderFetchInFlight === nextState) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentTimelineOlderFetchInFlight: nextState },
            },
          };
        });
      },

      bumpHistorySyncGeneration: (serverId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextGeneration = session.historySyncGeneration + 1;
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                historySyncGeneration: nextGeneration,
              },
            },
          };
        });
      },

      setAgentAuthoritativeHistoryApplied: (serverId, agentId, applied) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }

          const previousApplied = session.agentAuthoritativeHistoryApplied.get(agentId) ?? false;
          if (previousApplied === applied) {
            return prev;
          }

          const nextApplied = new Map(session.agentAuthoritativeHistoryApplied);
          if (applied) {
            nextApplied.set(agentId, true);
          } else {
            nextApplied.delete(agentId);
          }

          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                agentAuthoritativeHistoryApplied: nextApplied,
              },
            },
          };
        });
      },

      applyAgentTimelineResponseState: (serverId, agentId, state) => {
        let changed = false;
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;

          const nextTail = withEntry(session.agentStreamTail, agentId, state.items);
          const nextHead =
            state.head.length > 0
              ? withEntry(session.agentStreamHead, agentId, state.head)
              : withoutEntry(session.agentStreamHead, agentId);
          const nextCursor = state.range
            ? withEntry(session.agentTimelineCursor, agentId, state.range)
            : withoutEntry(session.agentTimelineCursor, agentId);
          const nextHasOlder =
            state.older === "unchanged"
              ? session.agentTimelineHasOlder
              : withEntry(session.agentTimelineHasOlder, agentId, state.older === "available");
          const nextHasNewer = withEntry(session.agentTimelineHasNewer, agentId, state.newer);
          let nextAuthoritative = session.agentAuthoritativeHistoryApplied;
          let nextSyncGeneration = session.agentHistorySyncGeneration;
          const messageSubmissions = observeSubmissions(
            session.messageSubmissions,
            agentId,
            state.acknowledgedClientMessageIds,
          );
          if (state.synchronized) {
            nextAuthoritative = withEntry(nextAuthoritative, agentId, true);
            nextSyncGeneration = withEntry(
              nextSyncGeneration,
              agentId,
              session.historySyncGeneration,
            );
          }
          const agentTimelineUnsettledTurn = commitUnsettledTurn(
            session.agentTimelineUnsettledTurn,
            agentId,
            state,
          );
          const agentTasks = updateAgentTasks(
            session.agentTasks,
            agentId,
            latestTasksFromStream([...state.items, ...state.head]),
          );
          const next = {
            agentStreamTail: nextTail,
            agentStreamHead: nextHead,
            agentTasks,
            agentTimelineCursor: nextCursor,
            agentTimelineHasOlder: nextHasOlder,
            agentTimelineHasNewer: nextHasNewer,
            agentTimelineUnsettledTurn,
            agentAuthoritativeHistoryApplied: nextAuthoritative,
            agentHistorySyncGeneration: nextSyncGeneration,
            messageSubmissions,
          };
          const committed = commitSessionFields(prev, serverId, next);
          changed = committed !== prev;
          return committed;
        });
        return changed;
      },

      applyDiscardedTimelineResponse: (serverId, agentId, state) => {
        let changed = false;
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const committed = commitSessionFields(prev, serverId, {
            agentTimelineHasNewer: withEntry(session.agentTimelineHasNewer, agentId, state.newer),
            agentAuthoritativeHistoryApplied: state.synchronized
              ? withEntry(session.agentAuthoritativeHistoryApplied, agentId, true)
              : session.agentAuthoritativeHistoryApplied,
            agentHistorySyncGeneration: withEntry(
              session.agentHistorySyncGeneration,
              agentId,
              session.historySyncGeneration,
            ),
            agentTimelineUnsettledTurn: state.synchronized
              ? withoutEntry(session.agentTimelineUnsettledTurn, agentId)
              : session.agentTimelineUnsettledTurn,
            messageSubmissions: observeSubmissions(
              session.messageSubmissions,
              agentId,
              state.acknowledgedClientMessageIds,
            ),
          });
          changed = committed !== prev;
          return committed;
        });
        return changed;
      },

      setAgentTimelineUnsettledTurn: (serverId, agentId, turn) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const current = session.agentTimelineUnsettledTurn;
          const next = turn
            ? withUnsettledTurn(current, agentId, turn)
            : withoutEntry(current, agentId);
          if (next === current) return prev;
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentTimelineUnsettledTurn: next },
            },
          };
        });
      },

      // Initializing agents
      setInitializingAgents: (serverId, state) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextState = typeof state === "function" ? state(session.initializingAgents) : state;
          if (session.initializingAgents === nextState) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, initializingAgents: nextState },
            },
          };
        });
      },

      // Agents
      setAgents: (serverId, agents) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const projected = projectAgentMapWithOverlays({
            current: session.agents,
            otherMap: session.agentDetails,
            updater: agents,
            overlays: session.agentOverlays,
            bases: session.agentOverlayBases,
          });
          if (!projected) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                ...replaceSessionAgents(session, projected.agents),
                agentOverlays: projected.overlays,
                agentOverlayBases: projected.bases,
              },
            },
          };
        });
      },

      setAgentDetails: (serverId, agents) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const projected = projectAgentMapWithOverlays({
            current: session.agentDetails,
            otherMap: session.agents,
            updater: agents,
            overlays: session.agentOverlays,
            bases: session.agentOverlayBases,
          });
          if (!projected) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                agentDetails: projected.agents,
                agentOverlays: projected.overlays,
                agentOverlayBases: projected.bases,
              },
            },
          };
        });
      },

      setAgentOverlay: (serverId, agentId, overlay) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const inAgents = session.agents.has(agentId);
          const inDetails = !inAgents && session.agentDetails.has(agentId);
          if (!inAgents && !inDetails) {
            if (!session.agentOverlays.has(agentId) && !session.agentOverlayBases.has(agentId)) {
              return prev;
            }
            const agentOverlays = new Map(session.agentOverlays);
            const agentOverlayBases = new Map(session.agentOverlayBases);
            agentOverlays.delete(agentId);
            agentOverlayBases.delete(agentId);
            return {
              ...prev,
              sessions: {
                ...prev.sessions,
                [serverId]: { ...session, agentOverlays, agentOverlayBases },
              },
            };
          }
          const targetMap = inAgents ? session.agents : session.agentDetails;
          const currentProjected = targetMap.get(agentId)!;
          const base = session.agentOverlayBases.get(agentId) ?? currentProjected;
          const agentOverlays = new Map(session.agentOverlays);
          const agentOverlayBases = new Map(session.agentOverlayBases);
          let nextAgent: Agent;
          if (overlay === null) {
            if (!agentOverlays.has(agentId) && !agentOverlayBases.has(agentId)) return prev;
            agentOverlays.delete(agentId);
            agentOverlayBases.delete(agentId);
            nextAgent = preserveAgentFieldIdentity(currentProjected, base);
          } else {
            agentOverlays.set(agentId, overlay);
            agentOverlayBases.set(agentId, base);
            nextAgent = preserveAgentFieldIdentity(currentProjected, overlay(base));
          }
          const nextMap =
            nextAgent === currentProjected ? targetMap : new Map(targetMap).set(agentId, nextAgent);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                agentOverlays,
                agentOverlayBases,
                ...(inAgents ? replaceSessionAgents(session, nextMap) : { agentDetails: nextMap }),
              },
            },
          };
        });
      },

      setWorkspaces: (serverId, workspaces) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextWorkspaces =
            typeof workspaces === "function" ? workspaces(session.workspaces) : workspaces;
          const preservedWorkspaces = preserveMapIdentity(session.workspaces, nextWorkspaces);
          if (session.workspaces === preservedWorkspaces) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, workspaces: preservedWorkspaces },
            },
          };
        });
      },

      setProjects: (serverId, projects) => {
        const next = new Map<string, ProjectDescriptor>();
        for (const project of projects) next.set(project.projectId, project);
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) return prev;
          const preservedProjects = preserveMapIdentity(session.projects, next);
          if (session.projects === preservedProjects) return prev;
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, projects: preservedProjects },
            },
          };
        });
      },

      upsertProject: (serverId, project) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || equal(session.projects.get(project.projectId), project)) return prev;
          const projects = new Map(session.projects);
          projects.set(project.projectId, project);
          return {
            ...prev,
            sessions: { ...prev.sessions, [serverId]: { ...session, projects } },
          };
        });
      },

      removeProject: (serverId, projectId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session?.projects.has(projectId)) return prev;
          const projects = new Map(session.projects);
          projects.delete(projectId);
          return {
            ...prev,
            sessions: { ...prev.sessions, [serverId]: { ...session, projects } },
          };
        });
      },

      setWorkspaceRestoreStatus: (serverId, workspaceId, status) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          if (session.restoringWorkspaces.get(workspaceId) === status) {
            return prev;
          }
          // A late dir-gone timeout must not override a successful restore:
          // only mark failed while still restoring and the descriptor is absent.
          if (
            status === "failed" &&
            (session.restoringWorkspaces.get(workspaceId) !== "restoring" ||
              session.workspaces.has(workspaceId))
          ) {
            return prev;
          }
          const next = new Map(session.restoringWorkspaces);
          next.set(workspaceId, status);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, restoringWorkspaces: next },
            },
          };
        });
      },

      clearWorkspaceRestoreStatus: (serverId, workspaceId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || !session.restoringWorkspaces.has(workspaceId)) {
            return prev;
          }
          const next = new Map(session.restoringWorkspaces);
          next.delete(workspaceId);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, restoringWorkspaces: next },
            },
          };
        });
      },

      mergeWorkspaces: (serverId, workspaces) => {
        const nextEntries = Array.from(workspaces);
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || nextEntries.length === 0) {
            return prev;
          }
          let next: Map<string, WorkspaceDescriptor> | undefined;
          // A descriptor arriving is the success signal for a pending restore:
          // clear it at the source so every entry point converges to "ready".
          let nextRestoring: Map<string, WorkspaceRestoreStatus> | null = null;
          for (const workspace of nextEntries) {
            if (session.restoringWorkspaces.has(workspace.id)) {
              nextRestoring ??= new Map(session.restoringWorkspaces);
              nextRestoring.delete(workspace.id);
            }
            const existing = (next ?? session.workspaces).get(workspace.id);
            const nextWorkspace = preserveWorkspaceDescriptorIdentity(workspace, existing);
            if (existing === nextWorkspace) {
              continue;
            }
            (next ??= new Map(session.workspaces)).set(workspace.id, nextWorkspace);
          }
          if (!next && !nextRestoring) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...session,
                workspaces: next ?? session.workspaces,
                restoringWorkspaces: nextRestoring ?? session.restoringWorkspaces,
              },
            },
          };
        });
      },

      removeWorkspace: (serverId, workspaceId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          const workspaceKey = resolveWorkspaceMapKeyByIdentity({
            workspaces: session?.workspaces,
            workspaceId,
          });
          if (!session || !workspaceKey) {
            return prev;
          }
          const next = new Map(session.workspaces);
          next.delete(workspaceKey);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, workspaces: next },
            },
          };
        });
      },

      // Agent activity timestamps (top-level, does NOT mutate session object)
      setAgentLastActivity: (agentId, timestamp) => {
        agentLastActivityCoalescer.enqueue(agentId, timestamp);
      },

      setAgentLastActivityBatch: (updates) => {
        set((prev) => {
          const nextActivity =
            typeof updates === "function" ? updates(prev.agentLastActivity) : updates;
          if (nextActivity === prev.agentLastActivity) {
            return prev;
          }
          if (nextActivity.size === 0) {
            if (prev.agentLastActivity.size === 0) {
              return prev;
            }
            return {
              ...prev,
              agentLastActivity: new Map(),
            };
          }
          let changed = false;
          for (const [agentId, timestamp] of nextActivity.entries()) {
            const currentTimestamp = prev.agentLastActivity.get(agentId);
            if (!currentTimestamp || currentTimestamp.getTime() !== timestamp.getTime()) {
              changed = true;
              break;
            }
          }
          if (!changed && nextActivity.size === prev.agentLastActivity.size) {
            return prev;
          }
          return {
            ...prev,
            agentLastActivity: new Map(nextActivity),
          };
        });
      },

      flushAgentLastActivity: () => {
        agentLastActivityCoalescer.flushNow();
      },

      // Permissions
      setPendingPermissions: (serverId, perms) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextPerms = typeof perms === "function" ? perms(session.pendingPermissions) : perms;
          if (session.pendingPermissions === nextPerms) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, pendingPermissions: nextPerms },
            },
          };
        });
      },

      // File explorer
      setFileExplorer: (serverId, state) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session) {
            return prev;
          }
          const nextState = typeof state === "function" ? state(session.fileExplorer) : state;
          if (session.fileExplorer === nextState) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, fileExplorer: nextState },
            },
          };
        });
      },

      // Hydration
      setHasHydratedAgents: (serverId, hydrated) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.hasHydratedAgents === hydrated) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, hasHydratedAgents: hydrated },
            },
          };
        });
      },

      setHasHydratedWorkspaces: (serverId, hydrated) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.hasHydratedWorkspaces === hydrated) {
            return prev;
          }
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, hasHydratedWorkspaces: hydrated },
            },
          };
        });
      },

      setHasWorkspaceDirectorySnapshot: (serverId, available) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.hasWorkspaceDirectorySnapshot === available) return prev;
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, hasWorkspaceDirectorySnapshot: available },
            },
          };
        });
      },

      markCachedDirectoryRestored: (serverId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.hasRestoredCachedDirectory) return prev;
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, hasRestoredCachedDirectory: true },
            },
          };
        });
      },

      markCachedTimelineRestored: (serverId, agentId) => {
        set((prev) => {
          const session = prev.sessions[serverId];
          if (!session || session.agentCachedTimelineRestored.get(agentId) === true) return prev;
          const restored = new Map(session.agentCachedTimelineRestored);
          restored.set(agentId, true);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: { ...session, agentCachedTimelineRestored: restored },
            },
          };
        });
      },

      // Agent directory - derived from agents (computed on-demand)
      getAgentDirectory: (serverId) => {
        const state = get();
        const session = state.sessions[serverId];
        if (!session) {
          return undefined;
        }

        const entries: AgentDirectoryEntry[] = [];
        for (const agent of session.agents.values()) {
          // Get lastActivityAt from top-level slice, fallback to agent.lastActivityAt
          const lastActivityAt = state.agentLastActivity.get(agent.id) ?? agent.lastActivityAt;
          entries.push({
            id: agent.id,
            serverId,
            title: agent.title ?? null,
            status: agent.status,
            turn: agent.turn,
            lastActivityAt,
            cwd: agent.cwd,
            provider: agent.provider,
            pendingPermissionCount: agent.pendingPermissions.length,
            requiresAttention: agent.requiresAttention ?? false,
            attentionReason: agent.attentionReason ?? null,
            attentionTimestamp: agent.attentionTimestamp ?? null,
            createdAt: agent.createdAt,
            labels: agent.labels,
          });
        }
        return entries;
      },
    };
  }),
);

export function useWorkspaceRestoreStatus(
  serverId: string | null,
  workspaceId: string | null,
): WorkspaceRestoreStatus | null {
  return useSessionStore((state) =>
    serverId && workspaceId
      ? (state.sessions[serverId]?.restoringWorkspaces.get(workspaceId) ?? null)
      : null,
  );
}
