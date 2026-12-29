import { getAgentStatusPriority } from "@getpaseo/protocol/agent-state-bucket";
import { getParentAgentIdFromLabels, isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { textFieldsMatchClass, type MatchClass } from "@getpaseo/protocol/search/text-match";
import { prepareAgentHistoryQuery } from "../agent-history-search.js";
import type { AgentSnapshotPayload, ProjectPlacementPayload } from "../messages.js";
import { CursorError, type DecodedCursor } from "../pagination/cursor.js";
import {
  SortablePager,
  compareUtf8Binary,
  toSqliteAsciiLower,
  type SortSpec,
} from "../pagination/sortable-pager.js";
import {
  isStoredAgentProviderAvailable,
  resolveStoredAgentUpdatedAt,
} from "../persistence-hooks.js";
import { expandUserPath, isSameOrDescendantPath } from "../path-utils.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import {
  AGENT_STATUS_SORT_ORDER,
  projectStoredStatus,
  resolveAgentListActivityTime,
  resolveEffectiveThinkingOptionId,
} from "./agent-projections.js";
import {
  MAX_AGENT_QUERY_LIMIT,
  type AgentOrderKey,
  type AgentQueryFilter,
  type AgentQueryPosition,
  type AgentQueryRow,
  type AgentRowOrder,
  type AgentStorage,
  type StoredAgentRecord,
} from "./agent-storage.js";

/**
 * Which background agents a discovery read admits. An agent is effectively background when
 * it or its workspace is background.
 * - `false`: none, the default for lists.
 * - `true`: all of them.
 * - `"workspaces"`: only agents in background workspaces.
 *   COMPAT(backgroundAgents): added in v0.15.0, remove after 2027-05-03 once client floor
 *   >= v0.15.0. Inclusive reads from sources without `background_agents` use it: older apps
 *   replicate inclusively and auto-open a tab for every root agent.
 */
export type BackgroundVisibility = boolean | "workspaces";

interface AgentDirectoryFilter {
  workspaceIds?: Iterable<string>;
  /** Include parent chains by ID for workspace root classification. */
  includeAncestors?: boolean;
  labels?: Record<string, string>;
  includeArchived?: boolean;
  includeBackground?: BackgroundVisibility;
  includeUnavailablePersisted?: boolean;
}

/** An agent in a listing, whose record may not have been read yet. */
export interface ListedAgent {
  readonly id: string;
  readonly workspaceId: string | undefined;
  readonly title: string | null | undefined;
  /** Null once the record is gone. */
  load(): Promise<AgentSnapshotPayload | null>;
}

/** Rows read between two turns of the event loop once a page needs more than its first batch. */
const SCAN_BATCH_SIZE = MAX_AGENT_QUERY_LIMIT;

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Matches SQLite's `CAST(round(ifnull(unixepoch(..., 'subsec'), 0) * 1000) AS INTEGER)`. */
function orderTime(
  agent: Pick<StoredAgentRecord, "createdAt" | "updatedAt" | "lastActivityAt" | "archivedAt">,
  key: AgentOrderKey,
): number {
  if (key === "created_at") return parseTimestampMs(agent.createdAt);
  if (key === "updated_at") return parseTimestampMs(resolveStoredAgentUpdatedAt(agent));
  return agent.archivedAt ? parseTimestampMs(agent.archivedAt) : 0;
}

class DirectoryCandidate implements ListedAgent {
  private projected?: AgentSnapshotPayload;
  constructor(
    private readonly source: StoredAgentRecord | AgentSnapshotPayload,
    private readonly project: (record: StoredAgentRecord) => AgentSnapshotPayload,
  ) {}
  get id() {
    return this.source.id;
  }
  get workspaceId() {
    return this.source.workspaceId;
  }
  get archivedAt() {
    return this.source.archivedAt;
  }
  get title() {
    return this.source.title;
  }
  async load(): Promise<AgentSnapshotPayload> {
    return this.snapshot();
  }
  snapshot(): AgentSnapshotPayload {
    if (!("lastStatus" in this.source)) return this.source;
    return (this.projected ??= this.project(this.source));
  }
  static sortValue(
    candidate: DirectoryCandidate | AgentSnapshotPayload,
    key: FetchAgentsSortKey,
  ): number | string {
    const row = candidate instanceof DirectoryCandidate ? candidate.source : candidate;
    switch (key) {
      case "status_priority":
        if (candidate instanceof DirectoryCandidate && "lastStatus" in candidate.source) {
          return snapshotPriority(
            projectStoredStatus(candidate.source, () => candidate.snapshot()),
          );
        }
        return snapshotPriority(
          candidate instanceof DirectoryCandidate ? candidate.snapshot() : candidate,
        );
      case "title":
        return toSqliteAsciiLower(row.title ?? "");
      case "created_at":
      case "updated_at":
      case "archived_at":
        return orderTime(row, key);
    }
  }
}
export type AgentDirectoryCandidate = DirectoryCandidate;

function snapshotPriority(
  agent: Pick<
    AgentSnapshotPayload,
    | "status"
    | "requiresAttention"
    | "attentionReason"
    | "pendingPermissions"
    | "backgroundWork"
    | "waitingOn"
  >,
): number {
  return getAgentStatusPriority({
    status: agent.status,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
  });
}

interface DiscoverableAgent {
  workspaceId?: string;
  internal?: boolean;
  background?: boolean;
}

export const FETCH_AGENTS_SORT_KEYS = [
  "status_priority",
  "created_at",
  "updated_at",
  "title",
  "archived_at",
] as const;

export type FetchAgentsSortKey = (typeof FETCH_AGENTS_SORT_KEYS)[number];

export function createFetchAgentsPager() {
  return new SortablePager<AgentDirectoryCandidate | AgentSnapshotPayload, FetchAgentsSortKey>({
    validKeys: FETCH_AGENTS_SORT_KEYS,
    defaultSort: [{ key: "updated_at", direction: "desc" }],
    label: "fetch_agents",
    getId: (row) => row.id,
    getSortValue: DirectoryCandidate.sortValue,
    compareStrings: compareUtf8Binary,
  });
}

/** What a scan yields, for live and stored agents and under every sort. */
export type ScanAgentsFilter = Omit<AgentDirectoryFilter, "workspaceIds" | "includeAncestors"> &
  Pick<QueryAgentsInput, "statuses" | "archivedOnly" | "excludeSubagents"> & {
    workspaceId?: string;
  };

export interface ScanAgentsInput {
  filter: ScanAgentsFilter;
  sort: readonly SortSpec<FetchAgentsSortKey>[];
  cursor: DecodedCursor<FetchAgentsSortKey> | null;
  /** Rows the first batch reads: enough for the page the caller is filling. */
  firstBatchSize: number;
}

export interface QueryAgentsInput {
  query?: string;
  order?: "updated_at" | "attention";
  sort?: readonly SortSpec<FetchAgentsSortKey>[];
  workspaceId?: string;
  cwd?: string;
  statuses?: readonly AgentSnapshotPayload["status"][];
  labels?: Record<string, string>;
  projectKeys?: readonly string[];
  requiresAttention?: boolean;
  thinkingOptionId?: string | null;
  includeArchived?: boolean;
  /** Only archived agents; implies loading archived records unless active-scoped. */
  archivedOnly?: boolean;
  /** Leave out agents labelled with a parent agent. */
  excludeSubagents?: boolean;
  includeBackground?: BackgroundVisibility;
  includeUnavailablePersisted?: boolean;
  activePlacementsByWorkspaceId?: ReadonlyMap<string, ProjectPlacementPayload | null> | null;
  requireProjectPlacement?: boolean;
  includeProjectless?: boolean;
  limit?: number;
  cursor?: string;
}

export interface QueryAgentHistoryInput extends Omit<QueryAgentsInput, "order"> {
  /** Typo-tolerant history search matching title + workspace/branch/project names. */
  historySearch?: string;
}

export interface QueryAgentsEntry {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload | null;
}

export interface QueryAgentsResult {
  entries: QueryAgentsEntry[];
  totalCount: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface QueryAgentHistoryResult {
  entries: QueryAgentsEntry[];
  hasMore: boolean;
  nextCursor: string | null;
}

const AGENT_MATCH_CLASS_CURSOR_ORDER: Record<MatchClass, number> = {
  word: 0,
  "inside-word": 1,
  scattered: 2,
};

interface AgentQueryCursor {
  mode: "agent_query";
  query: string;
  matchClassRank: number;
  recencyMs: number;
  id: string;
}

function encodeAgentQueryCursor(input: {
  query: string;
  matchClass: MatchClass;
  recencyMs: number;
  id: string;
}): string {
  const payload: AgentQueryCursor = {
    mode: "agent_query",
    query: input.query,
    matchClassRank: AGENT_MATCH_CLASS_CURSOR_ORDER[input.matchClass],
    recencyMs: input.recencyMs,
    id: input.id,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeAgentQueryCursor(token: string, query: string): AgentQueryCursor {
  const invalid = new CursorError("Invalid fetch_agents cursor");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw invalid;
  }
  if (!parsed || typeof parsed !== "object") {
    throw invalid;
  }
  const candidate = parsed as Partial<AgentQueryCursor>;
  if (
    candidate.mode !== "agent_query" ||
    typeof candidate.query !== "string" ||
    typeof candidate.matchClassRank !== "number" ||
    !Number.isInteger(candidate.matchClassRank) ||
    candidate.matchClassRank < 0 ||
    candidate.matchClassRank > 2 ||
    typeof candidate.recencyMs !== "number" ||
    !Number.isFinite(candidate.recencyMs) ||
    typeof candidate.id !== "string"
  ) {
    throw invalid;
  }
  if (candidate.query !== query) {
    throw new CursorError("fetch_agents cursor does not match current query");
  }
  return candidate as AgentQueryCursor;
}

function isAfterAgentQueryCursor(
  item: { id: string; matchClass: MatchClass; recencyMs: number },
  cursor: AgentQueryCursor,
): boolean {
  const itemRank = AGENT_MATCH_CLASS_CURSOR_ORDER[item.matchClass];
  if (itemRank !== cursor.matchClassRank) {
    return itemRank > cursor.matchClassRank;
  }
  if (item.recencyMs !== cursor.recencyMs) {
    return item.recencyMs < cursor.recencyMs;
  }
  return compareUtf8Binary(item.id, cursor.id) > 0;
}

interface AgentAttentionCursor {
  mode: "agent_attention";
  requiresAttention: boolean;
  statusRank: number;
  recencyMs: number;
  id: string;
}

function encodeAgentAttentionCursor(agent: AgentSnapshotPayload): string {
  const payload: AgentAttentionCursor = {
    mode: "agent_attention",
    requiresAttention: agent.requiresAttention ?? false,
    statusRank: AGENT_STATUS_SORT_ORDER[agent.status] ?? 4,
    recencyMs: resolveAgentListActivityTime(agent),
    id: agent.id,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeAgentAttentionCursor(token: string): AgentAttentionCursor {
  const invalid = new CursorError("Invalid fetch_agents cursor");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw invalid;
  }
  if (!parsed || typeof parsed !== "object") {
    throw invalid;
  }
  const candidate = parsed as Partial<AgentAttentionCursor>;
  if (
    candidate.mode !== "agent_attention" ||
    typeof candidate.requiresAttention !== "boolean" ||
    typeof candidate.statusRank !== "number" ||
    !Number.isFinite(candidate.statusRank) ||
    typeof candidate.recencyMs !== "number" ||
    !Number.isFinite(candidate.recencyMs) ||
    typeof candidate.id !== "string"
  ) {
    throw invalid;
  }
  return candidate as AgentAttentionCursor;
}

type ListingState = Pick<AgentSnapshotPayload, "status" | "archivedAt" | "labels">;

/** The filters an agent's own record answers, without projecting it. */
function matchesListingState(
  agent: ListingState,
  filter: Pick<QueryAgentsInput, "statuses" | "archivedOnly" | "excludeSubagents">,
): boolean {
  if (filter.statuses?.length && !filter.statuses.includes(agent.status)) return false;
  if (filter.archivedOnly && !agent.archivedAt) return false;
  return !(filter.excludeSubagents && isDelegatedAgent(agent));
}

export function matchesAgentSnapshotFilters(
  agent: AgentSnapshotPayload,
  filter: {
    cwd?: string;
    statuses?: readonly AgentSnapshotPayload["status"][];
    requiresAttention?: boolean;
    thinkingOptionId?: string | null;
    archivedOnly?: boolean;
    excludeSubagents?: boolean;
  },
  cwdMatcher: (filterCwd: string | undefined, candidateCwd: string) => boolean = matchesAgentCwd,
): boolean {
  if (!matchesListingState(agent, filter)) {
    return false;
  }
  if (!cwdMatcher(filter.cwd, agent.cwd)) {
    return false;
  }
  if (
    typeof filter.requiresAttention === "boolean" &&
    (agent.requiresAttention ?? false) !== filter.requiresAttention
  ) {
    return false;
  }
  if (!thinkingOptionMatches(agent, filter.thinkingOptionId)) {
    return false;
  }
  return true;
}

export function matchesAgentCwd(filterCwd: string | undefined, candidateCwd: string): boolean {
  const trimmed = filterCwd?.trim();
  if (!trimmed) return true;
  return isSameOrDescendantPath(expandUserPath(trimmed), expandUserPath(candidateCwd));
}

export type AgentQueryMatchable = Pick<
  AgentSnapshotPayload,
  "id" | "title" | "cwd" | "provider"
> & {
  model?: string | null;
  runtimeInfo?: { model?: string | null } | null;
};

export function agentQueryMatchClass(
  query: string,
  agent: AgentQueryMatchable,
  project: ProjectPlacementPayload | null,
  workspace?: PersistedWorkspaceRecord | null,
): MatchClass | null {
  const trimmed = query.trim();
  if (!trimmed) return "word";
  const model = agent.runtimeInfo?.model ?? agent.model ?? "";
  const fields = [
    agent.title ?? "",
    agent.id,
    agent.cwd,
    project?.workspaceName ?? workspace?.title ?? workspace?.displayName ?? "",
    project?.checkout.currentBranch ?? workspace?.branch ?? "",
    project?.projectName ?? "",
    agent.provider,
    model,
    model ? `${agent.provider}/${model}` : "",
  ];
  return textFieldsMatchClass(trimmed, fields);
}

function thinkingOptionMatches(
  agent: AgentSnapshotPayload,
  thinkingOptionId: string | null | undefined,
): boolean {
  if (thinkingOptionId === undefined) return true;
  const expected = resolveEffectiveThinkingOptionId({
    configuredThinkingOptionId: thinkingOptionId ?? null,
  });
  const resolved =
    agent.effectiveThinkingOptionId ??
    resolveEffectiveThinkingOptionId({
      runtimeInfo: agent.runtimeInfo,
      configuredThinkingOptionId: agent.thinkingOptionId ?? null,
    });
  return resolved === expected;
}

type OrderedDirectoryItem =
  | {
      kind: "overlay";
      id: string;
      workspaceId: string | undefined;
      title: string | null;
      provider: string;
      cwd: string;
      model: string | null;
      snapshot: AgentSnapshotPayload;
      sortValues: readonly (number | string)[];
    }
  | {
      kind: "stored";
      id: string;
      workspaceId: string;
      title: string | null;
      provider: string;
      cwd: string;
      model: string | null;
      row: AgentQueryRow;
      sortValues: readonly (number | string)[];
    };

type ResolvedWorkspaceScope =
  | { kind: "empty" }
  | {
      kind: "allow";
      workspaceIds: string[];
      allowedSet: ReadonlySet<string>;
      excludeBackgroundAgents: boolean;
      validated: boolean;
    }
  | {
      kind: "all";
      excludeWorkspaceIds: string[];
      excludedSet: ReadonlySet<string>;
      excludeBackgroundAgents: boolean;
      validated: boolean;
    };

interface NormalizedBoundedFilter {
  workspaceId?: string;
  cwd?: string;
  statuses?: readonly AgentSnapshotPayload["status"][];
  labels?: Record<string, string>;
  projectKeys: readonly string[];
  requiresAttention?: boolean;
  thinkingOptionId?: string | null;
  archived: "exclude" | "include" | "only";
  archivedOnly: boolean;
  excludeSubagents: boolean;
  includeBackground: BackgroundVisibility;
  includeUnavailablePersisted: boolean;
  activePlacementsByWorkspaceId: ReadonlyMap<string, ProjectPlacementPayload | null> | null;
  requireProjectPlacement: boolean;
  includeProjectless: boolean;
  requireWorkspaceId: boolean;
}

function orderDirections(order: AgentRowOrder): readonly ("asc" | "desc")[] {
  if (order.kind === "attention") return ["desc", "asc", "desc"];
  if (order.kind === "activity") return ["desc"];
  return order.specs.map((spec) => spec.direction);
}

function compareOrderScalar(left: number | string, right: number | string): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }
  return compareUtf8Binary(String(left), String(right));
}

function comparePositions(
  left: AgentQueryPosition,
  right: AgentQueryPosition,
  order: AgentRowOrder,
): number {
  const directions = orderDirections(order);
  for (let i = 0; i < directions.length; i++) {
    const cmp = compareOrderScalar(left.values[i]!, right.values[i]!);
    if (cmp !== 0) {
      return directions[i] === "asc" ? cmp : -cmp;
    }
  }
  return compareUtf8Binary(left.id, right.id);
}

function computeSnapshotSortValues(
  snapshot: AgentSnapshotPayload,
  order: AgentRowOrder,
): Array<number | string> {
  if (order.kind === "attention") {
    return [
      snapshot.requiresAttention ? 1 : 0,
      AGENT_STATUS_SORT_ORDER[snapshot.status] ?? 4,
      resolveAgentListActivityTime(snapshot),
    ];
  }
  if (order.kind === "activity") {
    return [resolveAgentListActivityTime(snapshot)];
  }
  return order.specs.map((spec) => DirectoryCandidate.sortValue(snapshot, spec.key));
}

function decodeSortCursorToPosition(
  cursor: DecodedCursor<FetchAgentsSortKey>,
  specs: readonly SortSpec<FetchAgentsSortKey>[],
): AgentQueryPosition {
  const values: Array<number | string> = [];
  for (const spec of specs) {
    const raw = cursor.values[spec.key];
    if (spec.key === "title") {
      if (typeof raw !== "string") {
        throw new CursorError("Invalid fetch_agents cursor");
      }
      values.push(raw);
    } else {
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        throw new CursorError("Invalid fetch_agents cursor");
      }
      values.push(raw);
    }
  }
  return { values, id: cursor.id };
}

function attentionCursorToPosition(cursor: AgentAttentionCursor): AgentQueryPosition {
  return {
    values: [cursor.requiresAttention ? 1 : 0, cursor.statusRank, cursor.recencyMs],
    id: cursor.id,
  };
}

function mergeSortedItems(
  overlay: readonly OrderedDirectoryItem[],
  stored: readonly OrderedDirectoryItem[],
  order: AgentRowOrder,
): OrderedDirectoryItem[] {
  if (overlay.length === 0) return stored as OrderedDirectoryItem[];
  if (stored.length === 0) return overlay as OrderedDirectoryItem[];
  const merged: OrderedDirectoryItem[] = [];
  let i = 0;
  let j = 0;
  while (i < overlay.length && j < stored.length) {
    const left = overlay[i]!;
    const right = stored[j]!;
    if (
      comparePositions(
        { values: left.sortValues, id: left.id },
        { values: right.sortValues, id: right.id },
        order,
      ) <= 0
    ) {
      merged.push(left);
      i++;
    } else {
      merged.push(right);
      j++;
    }
  }
  while (i < overlay.length) merged.push(overlay[i++]!);
  while (j < stored.length) merged.push(stored[j++]!);
  return merged;
}

function toStoredDirectoryItem(row: AgentQueryRow): OrderedDirectoryItem {
  return {
    kind: "stored",
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    provider: row.provider,
    cwd: row.cwd,
    model: row.model,
    row,
    sortValues: row.sortValues,
  };
}

function toOverlayDirectoryItem(
  snapshot: AgentSnapshotPayload,
  order: AgentRowOrder,
): OrderedDirectoryItem {
  return {
    kind: "overlay",
    id: snapshot.id,
    workspaceId: snapshot.workspaceId,
    title: snapshot.title ?? null,
    provider: snapshot.provider,
    cwd: snapshot.cwd,
    model: snapshot.runtimeInfo?.model ?? snapshot.model ?? null,
    snapshot,
    sortValues: computeSnapshotSortValues(snapshot, order),
  };
}

function sortIncludesStatusPriority(order: AgentRowOrder): boolean {
  return order.kind === "sort" && order.specs.some((spec) => spec.key === "status_priority");
}

function resolveArchivedMode(
  input: QueryAgentsInput,
  activePlacements: ReadonlyMap<string, ProjectPlacementPayload | null> | null,
): "exclude" | "include" | "only" {
  if (activePlacements) return "exclude";
  if (input.archivedOnly) return "only";
  if (input.includeArchived) return "include";
  return "exclude";
}

function normalizeBoundedFilter(
  input: QueryAgentsInput,
  options: { requireWorkspaceId: boolean },
): NormalizedBoundedFilter {
  const activePlacements = input.activePlacementsByWorkspaceId ?? null;
  const archivedOnly = input.archivedOnly === true;
  const archived = resolveArchivedMode(input, activePlacements);
  const projectKeys = (input.projectKeys ?? [])
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
  return {
    workspaceId: input.workspaceId?.trim() || undefined,
    cwd: input.cwd?.trim() || undefined,
    statuses: input.statuses?.length ? input.statuses : undefined,
    labels: input.labels && Object.keys(input.labels).length > 0 ? input.labels : undefined,
    projectKeys,
    requiresAttention: input.requiresAttention,
    thinkingOptionId: input.thinkingOptionId,
    archived,
    archivedOnly,
    excludeSubagents: input.excludeSubagents === true,
    includeBackground: input.includeBackground ?? false,
    includeUnavailablePersisted: input.includeUnavailablePersisted === true,
    activePlacementsByWorkspaceId: activePlacements,
    requireProjectPlacement: input.requireProjectPlacement === true,
    includeProjectless: input.includeProjectless !== false,
    requireWorkspaceId: options.requireWorkspaceId,
  };
}

/** Public agent discovery owns background visibility for live and durable records. */
export class AgentDirectory {
  private readonly pager = createFetchAgentsPager();

  constructor(
    private readonly deps: {
      manager: Pick<AgentManager, "listAgents" | "listBusyAgentIds">;
      storage: Pick<
        AgentStorage,
        | "get"
        | "getMany"
        | "queryRows"
        | "countByWorkspace"
        | "listActive"
        | "listByWorkspaces"
        | "lastUserMessageAtByWorkspace"
      >;
      workspaces: Pick<WorkspaceRegistry, "get" | "listMetadataByIds" | "listWorkspaceIdsByFilter">;
      listWorkspaceProjectKeys?(
        workspaceIds: readonly string[],
      ): Promise<ReadonlyMap<string, string | null>>;
      resolveProjectPlacement?(workspaceId: string): Promise<ProjectPlacementPayload | null>;
      projectLive(agent: ManagedAgent): Promise<AgentSnapshotPayload>;
      projectStored(
        record: StoredAgentRecord,
        providers: ReadonlySet<string>,
      ): AgentSnapshotPayload;
      isProviderVisible(provider: string): boolean;
      registeredProviders(): readonly string[];
    },
  ) {}

  /** Human prompt recency includes archived/unavailable agents without projecting their UI payloads. */
  async workspaceLastUserMessageTimes(
    workspaceIds?: Iterable<string>,
  ): Promise<Map<string, string>> {
    const requested = workspaceIds ? new Set(workspaceIds) : undefined;
    const live = this.deps.manager.listAgents();
    const times = new Map(
      await this.deps.storage.lastUserMessageAtByWorkspace(requested, {
        excludeAgentIds: live.map((agent) => agent.id),
      }),
    );
    for (const agent of live) {
      if (agent.internal || agent.background || !agent.workspaceId || !agent.lastUserMessageAt)
        continue;
      if (requested && !requested.has(agent.workspaceId)) continue;
      const at = agent.lastUserMessageAt.toISOString();
      if (at > (times.get(agent.workspaceId) ?? "")) times.set(agent.workspaceId, at);
    }
    return times;
  }

  async includes(
    agent: DiscoverableAgent,
    visibility: BackgroundVisibility = false,
  ): Promise<boolean> {
    const workspace = agent.workspaceId ? await this.deps.workspaces.get(agent.workspaceId) : null;
    return admits(agent, workspace?.background === true, visibility);
  }

  private async appendAncestors(
    live: ManagedAgent[],
    selectedLive: ManagedAgent[],
    records: StoredAgentRecord[],
  ): Promise<void> {
    const selectedIds = new Set([...selectedLive, ...records].map((agent) => agent.id));
    const liveById = new Map(live.map((agent) => [agent.id, agent]));
    const pending = [...selectedLive, ...records];
    for (const agent of pending) {
      const parentId = getParentAgentIdFromLabels(agent.labels);
      if (!parentId || selectedIds.has(parentId)) continue;
      selectedIds.add(parentId);
      const liveParent = liveById.get(parentId);
      if (liveParent) {
        pending.push(liveParent);
        selectedLive.push(liveParent);
      } else {
        const storedParent = await this.deps.storage.get(parentId);
        if (storedParent) {
          pending.push(storedParent);
          records.push(storedParent);
        }
      }
    }
  }

  async list(filter?: AgentDirectoryFilter): Promise<AgentSnapshotPayload[]> {
    return (await this.listCandidates(filter)).map((row) => row.snapshot());
  }

  async listCandidates(filter?: AgentDirectoryFilter): Promise<AgentDirectoryCandidate[]> {
    const requested = filter?.workspaceIds ? new Set(filter.workspaceIds) : null;
    const live = this.deps.manager.listAgents();
    const liveIds = new Set(live.map((agent) => agent.id));
    const visibility = filter?.includeBackground ?? false;
    const records = requested
      ? await this.deps.storage.listByWorkspaces(requested, filter)
      : await this.deps.storage.listActive(filter);
    const selectedLive = requested
      ? live.filter((agent) => requested.has(agent.workspaceId ?? ""))
      : live;
    if (filter?.includeAncestors && requested) {
      await this.appendAncestors(live, selectedLive, records);
    }

    const backgroundWorkspaceIds = await this.backgroundWorkspaceIds(
      [...selectedLive, ...records],
      visibility,
    );
    const matches = (agent: FilterableAgent) =>
      matchesDirectoryFilter(agent, filter, backgroundWorkspaceIds);
    const providers = new Set(this.deps.registeredProviders());
    const project = (record: StoredAgentRecord) => this.deps.projectStored(record, providers);
    const listing = { liveIds, providers, includeUnavailable: filter?.includeUnavailablePersisted };
    const stored = records
      .filter((record) => matches(record) && this.listsStored(record, listing))
      .map((record) => new DirectoryCandidate(record, project));
    return [...(await this.liveCandidates(selectedLive, matches, project)), ...stored];
  }

  private async liveCandidates(
    live: ManagedAgent[],
    matches: (agent: FilterableAgent) => boolean,
    project: (record: StoredAgentRecord) => AgentSnapshotPayload,
  ): Promise<AgentDirectoryCandidate[]> {
    const active = await Promise.all(
      live.filter(matches).map((agent) => this.deps.projectLive(agent)),
    );
    return active
      .filter((agent) => matches(agent) && this.deps.isProviderVisible(agent.provider))
      .map((agent) => new DirectoryCandidate(agent, project));
  }

  /** A stored agent is listed unless it is live, hidden, or left without its provider. */
  private listsStored(
    agent: Pick<StoredAgentRecord, "id" | "provider">,
    listing: {
      liveIds: ReadonlySet<string>;
      providers: ReadonlySet<string>;
      includeUnavailable: boolean | undefined;
    },
  ): boolean {
    return (
      !listing.liveIds.has(agent.id) &&
      this.deps.isProviderVisible(agent.provider) &&
      (listing.includeUnavailable || isStoredAgentProviderAvailable(agent, listing.providers))
    );
  }

  private async backgroundWorkspaceIds(
    agents: readonly { workspaceId?: string }[],
    visibility: BackgroundVisibility,
  ): Promise<Set<string>> {
    const background = new Set<string>();
    if (visibility === true) return background;
    const workspaceIds = new Set<string>();
    for (const agent of agents) {
      if (agent.workspaceId) workspaceIds.add(agent.workspaceId);
    }
    if (workspaceIds.size === 0) return background;
    const metadataById = await this.deps.workspaces.listMetadataByIds([...workspaceIds]);
    for (const [id, meta] of metadataById) {
      if (meta.background) background.add(id);
    }
    return background;
  }

  /**
   * Agents after `cursor` in `sort` order, a strictly bounded batch at a time across every sort key
   * (including `title`, `status_priority`, and multi-key sorts), without reading `record_json`.
   * A listing files agents under their workspace, so one without a workspace is never yielded.
   */
  async *scan(input: ScanAgentsInput): AsyncGenerator<ListedAgent[]> {
    const sort = this.pager.normalizeSort(input.sort);
    const order: AgentRowOrder = { kind: "sort", specs: sort };
    const after = input.cursor ? decodeSortCursorToPosition(input.cursor, sort) : undefined;
    const filter = normalizeBoundedFilter(
      {
        workspaceId: input.filter.workspaceId,
        labels: input.filter.labels,
        statuses: input.filter.statuses,
        includeArchived: input.filter.includeArchived,
        archivedOnly: input.filter.archivedOnly,
        excludeSubagents: input.filter.excludeSubagents,
        includeBackground: input.filter.includeBackground,
        includeUnavailablePersisted: input.filter.includeUnavailablePersisted,
        requireProjectPlacement: false,
        includeProjectless: true,
      },
      { requireWorkspaceId: true },
    );

    const getPlacement = this.createCachedPlacementLoader(null);
    const workspaceValidator = this.createWorkspaceValidator(filter, getPlacement);
    const workspaceScope = await this.resolveWorkspaceScope(filter, workspaceValidator);
    if (workspaceScope.kind === "empty") return;

    const providers = new Set(this.deps.registeredProviders());
    const project = (record: StoredAgentRecord) => this.deps.projectStored(record, providers);
    const { overlay, overlayExcludeIds } = await this.buildOverlay(
      filter,
      workspaceScope,
      order,
      providers,
    );

    for await (const batch of this.streamOrderedItems({
      filter,
      workspaceScope,
      order,
      after,
      overlay,
      overlayExcludeIds,
      firstBatchSize: input.firstBatchSize,
    })) {
      yield batch.map((item): ListedAgent => {
        if (item.kind === "overlay") {
          return {
            id: item.id,
            workspaceId: item.workspaceId,
            title: item.title,
            load: async () => item.snapshot,
          };
        }
        return {
          id: item.id,
          workspaceId: item.workspaceId,
          title: item.title,
          load: () => this.loadStored(item.id, project),
        };
      });
    }
  }

  private async loadStored(
    agentId: string,
    project: (record: StoredAgentRecord) => AgentSnapshotPayload,
  ): Promise<AgentSnapshotPayload | null> {
    const record = await this.deps.storage.get(agentId);
    return record && project(record);
  }

  /**
   * Bounded agent listing for `fetch_agents_request` (sorted, unsorted, `order: "attention"`, and
   * ranked/filtered `query`) and MCP `list_agents`. Returns exact `totalCount` without reading
   * `record_json` for non-page rows.
   */
  async queryAgents(input: QueryAgentsInput = {}): Promise<QueryAgentsResult> {
    const result = await this.executeBoundedQuery(input, {
      historySearch: undefined,
      includeTotalCount: true,
    });
    return {
      entries: result.entries,
      totalCount: result.totalCount ?? 0,
      hasMore: result.hasMore,
      nextCursor: result.nextCursor,
    };
  }

  /**
   * Bounded agent history listing for `fetch_agent_history_request`. Supports all sort keys,
   * multi-key sorts, and typo-tolerant search over slim rows before hydration; omits `totalCount`.
   */
  async queryAgentHistory(input: QueryAgentHistoryInput = {}): Promise<QueryAgentHistoryResult> {
    const result = await this.executeBoundedQuery(
      {
        ...input,
        sort: this.pager.normalizeSort(input.sort),
      },
      {
        historySearch: input.historySearch?.trim() || undefined,
        includeTotalCount: false,
      },
    );
    return {
      entries: result.entries,
      hasMore: result.hasMore,
      nextCursor: result.nextCursor,
    };
  }

  private decodeBoundedQueryPlan(input: QueryAgentsInput, queryText: string): BoundedQueryPlan {
    const explicitSort = input.sort?.length ? this.pager.normalizeSort(input.sort) : null;
    if (!explicitSort && queryText.length > 0) {
      return {
        kind: "ranked_query",
        cursor: input.cursor ? decodeAgentQueryCursor(input.cursor, queryText) : null,
      };
    }
    if (!explicitSort && input.order === "attention") {
      const decoded = input.cursor ? decodeAgentAttentionCursor(input.cursor) : null;
      return {
        kind: "attention",
        order: { kind: "attention" },
        after: decoded ? attentionCursorToPosition(decoded) : undefined,
      };
    }
    const specs = explicitSort ?? this.pager.normalizeSort(undefined);
    const decoded = input.cursor ? this.pager.decode(input.cursor, specs) : null;
    return {
      kind: "sort",
      specs,
      order: { kind: "sort", specs },
      after: decoded ? decodeSortCursorToPosition(decoded, specs) : undefined,
    };
  }

  private async executeBoundedQuery(
    input: QueryAgentsInput,
    options: { historySearch: string | undefined; includeTotalCount: boolean },
  ): Promise<{
    entries: QueryAgentsEntry[];
    totalCount?: number;
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const queryText = input.query?.trim() ?? "";
    const plan = this.decodeBoundedQueryPlan(input, queryText);
    const filter = normalizeBoundedFilter(input, {
      requireWorkspaceId: requiresWorkspaceId(input),
    });

    const getPlacement = this.createCachedPlacementLoader(filter.activePlacementsByWorkspaceId);
    const getWorkspaceRecord = this.createCachedWorkspaceLoader();
    const workspaceValidator = this.createWorkspaceValidator(filter, getPlacement);
    const workspaceScope = await this.resolveWorkspaceScope(filter, workspaceValidator);
    if (workspaceScope.kind === "empty") {
      return {
        entries: [],
        ...(options.includeTotalCount ? { totalCount: 0 } : {}),
        hasMore: false,
        nextCursor: null,
      };
    }

    const providers = new Set(this.deps.registeredProviders());
    if (plan.kind === "ranked_query") {
      return this.rankSlimAgentsByQuery({
        filter,
        workspaceScope,
        workspaceValidator,
        queryText,
        cursor: plan.cursor,
        limit: input.limit,
        providers,
        getPlacement,
        getWorkspaceRecord,
        includeTotalCount: options.includeTotalCount,
      });
    }

    const { overlay, overlayExcludeIds } = await this.buildOverlay(
      filter,
      workspaceScope,
      plan.order,
      providers,
    );

    const page = await this.collectBoundedPage({
      filter,
      workspaceScope,
      workspaceValidator,
      order: plan.order,
      after: plan.after,
      overlay,
      overlayExcludeIds,
      limit: input.limit,
      queryText,
      historySearch: options.historySearch,
      providers,
      getPlacement,
      getWorkspaceRecord,
    });

    const nextCursor = this.encodePageNextCursor(plan, page);
    if (!options.includeTotalCount) {
      return { entries: page.entries, hasMore: page.hasMore, nextCursor };
    }

    const totalCount = await this.resolveBoundedTotalCount({
      input,
      page,
      filter,
      workspaceScope,
      workspaceValidator,
      overlay,
      overlayExcludeIds,
      queryText,
      historySearch: options.historySearch,
      getPlacement,
      getWorkspaceRecord,
    });

    return { entries: page.entries, totalCount, hasMore: page.hasMore, nextCursor };
  }

  private encodePageNextCursor(
    plan: Exclude<BoundedQueryPlan, { kind: "ranked_query" }>,
    page: { entries: QueryAgentsEntry[]; hasMore: boolean },
  ): string | null {
    const lastEntry = page.entries.at(-1);
    if (!page.hasMore || !lastEntry) return null;
    if (plan.kind === "attention") return encodeAgentAttentionCursor(lastEntry.agent);
    return this.pager.encode(lastEntry.agent, plan.specs);
  }

  private async resolveBoundedTotalCount(input: {
    input: QueryAgentsInput;
    page: { entries: QueryAgentsEntry[]; hasMore: boolean };
    filter: NormalizedBoundedFilter;
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>;
    workspaceValidator: WorkspaceValidator;
    overlay: readonly OrderedDirectoryItem[];
    overlayExcludeIds: readonly string[];
    queryText: string;
    historySearch: string | undefined;
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>;
    getWorkspaceRecord: (
      workspaceId: string | undefined,
    ) => Promise<PersistedWorkspaceRecord | null>;
  }): Promise<number> {
    const { input: req, page, queryText, historySearch } = input;
    if (!req.cursor && !page.hasMore && (req.limit === undefined || req.limit > 0)) {
      return page.entries.length;
    }
    if (queryText.length > 0 || historySearch) {
      return this.countSlimSearchMatches({
        filter: input.filter,
        workspaceScope: input.workspaceScope,
        workspaceValidator: input.workspaceValidator,
        overlay: input.overlay,
        overlayExcludeIds: input.overlayExcludeIds,
        queryText,
        historySearch,
        getPlacement: input.getPlacement,
        getWorkspaceRecord: input.getWorkspaceRecord,
      });
    }
    return this.countMatchingAgents({
      filter: input.filter,
      workspaceScope: input.workspaceScope,
      workspaceValidator: input.workspaceValidator,
      overlay: input.overlay,
      overlayExcludeIds: input.overlayExcludeIds,
    });
  }

  private async resolveWorkspaceScope(
    filter: NormalizedBoundedFilter,
    validator: WorkspaceValidator,
  ): Promise<ResolvedWorkspaceScope> {
    if (filter.activePlacementsByWorkspaceId) {
      return this.resolveActiveWorkspaceScope(filter, filter.activePlacementsByWorkspaceId);
    }
    if (filter.workspaceId) {
      return this.resolveSingleWorkspaceScope(filter, filter.workspaceId, validator);
    }
    if (filter.projectKeys.length > 0) {
      return this.resolveProjectKeysWorkspaceScope(filter, validator);
    }
    return this.resolveUnscopedWorkspaceScope(filter);
  }

  private async resolveActiveWorkspaceScope(
    filter: NormalizedBoundedFilter,
    activePlacements: ReadonlyMap<string, ProjectPlacementPayload | null>,
  ): Promise<ResolvedWorkspaceScope> {
    if (filter.archivedOnly) return { kind: "empty" };
    const excludeBackgroundAgents = filter.includeBackground !== true;
    const excludeBackgroundWorkspaces = filter.includeBackground === false;
    const projectKeySet = filter.projectKeys.length > 0 ? new Set(filter.projectKeys) : null;

    let candidateIds: string[];
    if (filter.workspaceId) {
      candidateIds = activePlacements.has(filter.workspaceId) ? [filter.workspaceId] : [];
    } else {
      candidateIds = Array.from(activePlacements.keys());
    }

    candidateIds = candidateIds.filter((id) => {
      const placement = activePlacements.get(id) ?? null;
      if (!filter.includeProjectless && !placement) return false;
      return !projectKeySet || Boolean(placement && projectKeySet.has(placement.projectKey));
    });
    if (candidateIds.length === 0) return { kind: "empty" };

    if (excludeBackgroundWorkspaces) {
      candidateIds = await this.filterOutBackgroundWorkspaces(candidateIds);
      if (candidateIds.length === 0) return { kind: "empty" };
    }
    return {
      kind: "allow",
      workspaceIds: candidateIds,
      allowedSet: new Set(candidateIds),
      excludeBackgroundAgents,
      validated: true,
    };
  }

  private async resolveSingleWorkspaceScope(
    filter: NormalizedBoundedFilter,
    workspaceId: string,
    validator: WorkspaceValidator,
  ): Promise<ResolvedWorkspaceScope> {
    if (filter.includeBackground === false) {
      const metadataById = await this.deps.workspaces.listMetadataByIds([workspaceId]);
      if (metadataById.get(workspaceId)?.background === true) {
        return { kind: "empty" };
      }
    }
    const needsValidation =
      filter.requireProjectPlacement || !filter.includeProjectless || filter.projectKeys.length > 0;
    if (needsValidation) {
      await validator.ensureValidated([workspaceId]);
      if (!validator.isValid(workspaceId)) {
        return { kind: "empty" };
      }
    }
    return {
      kind: "allow",
      workspaceIds: [workspaceId],
      allowedSet: new Set([workspaceId]),
      excludeBackgroundAgents: filter.includeBackground !== true,
      validated: true,
    };
  }

  private async resolveProjectKeysWorkspaceScope(
    filter: NormalizedBoundedFilter,
    validator: WorkspaceValidator,
  ): Promise<ResolvedWorkspaceScope> {
    let candidateIds = await this.deps.workspaces.listWorkspaceIdsByFilter({
      projectIds: filter.projectKeys,
    });
    if (candidateIds.length === 0) return { kind: "empty" };
    if (filter.includeBackground === false) {
      candidateIds = await this.filterOutBackgroundWorkspaces(candidateIds);
      if (candidateIds.length === 0) return { kind: "empty" };
    }
    await validator.ensureValidated(candidateIds);
    candidateIds = candidateIds.filter((id) => validator.isValid(id));
    if (candidateIds.length === 0) return { kind: "empty" };
    return {
      kind: "allow",
      workspaceIds: candidateIds,
      allowedSet: new Set(candidateIds),
      excludeBackgroundAgents: filter.includeBackground !== true,
      validated: true,
    };
  }

  private async resolveUnscopedWorkspaceScope(
    filter: NormalizedBoundedFilter,
  ): Promise<ResolvedWorkspaceScope> {
    const excluded = new Set<string>();
    if (filter.includeBackground === false) {
      for (const id of await this.deps.workspaces.listWorkspaceIdsByFilter({
        backgroundOnly: true,
      })) {
        excluded.add(id);
      }
    }
    if (!filter.includeProjectless) {
      for (const id of await this.deps.workspaces.listWorkspaceIdsByFilter({
        projectlessOnly: true,
      })) {
        excluded.add(id);
      }
    }
    return {
      kind: "all",
      excludeWorkspaceIds: [...excluded],
      excludedSet: excluded,
      excludeBackgroundAgents: filter.includeBackground !== true,
      validated: !filter.requireProjectPlacement && filter.includeProjectless,
    };
  }

  private async filterOutBackgroundWorkspaces(workspaceIds: readonly string[]): Promise<string[]> {
    const metadataById = await this.deps.workspaces.listMetadataByIds(workspaceIds);
    return workspaceIds.filter((id) => metadataById.get(id)?.background !== true);
  }

  private toSqlFilter(
    filter: NormalizedBoundedFilter,
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>,
    excludeIds: readonly string[],
  ): { filter: AgentQueryFilter; checkProviderVisibleInJs: boolean } {
    const registered = this.deps.registeredProviders();
    let allowedProviders: string[] | undefined;
    let excludedProviders: string[] | undefined;
    let checkProviderVisibleInJs = false;
    if (filter.includeUnavailablePersisted) {
      excludedProviders = registered.filter((provider) => !this.deps.isProviderVisible(provider));
      checkProviderVisibleInJs = true;
    } else {
      allowedProviders = registered.filter((provider) => this.deps.isProviderVisible(provider));
    }

    const sqlFilter: AgentQueryFilter = {
      ...workspaceScopeSqlFilter(workspaceScope),
      archived: filter.archived,
      excludeBackgroundAgents: workspaceScope.excludeBackgroundAgents,
      ...(filter.statuses ? { statuses: filter.statuses } : {}),
      ...(filter.labels ? { labels: filter.labels } : {}),
      ...(filter.excludeSubagents ? { excludeSubagents: true } : {}),
      ...(filter.cwd
        ? { cwd: { normalizedBase: expandUserPath(filter.cwd), platform: process.platform } }
        : {}),
      ...(typeof filter.requiresAttention === "boolean"
        ? { requiresAttention: filter.requiresAttention }
        : {}),
      ...(filter.thinkingOptionId !== undefined
        ? { thinkingOptionId: filter.thinkingOptionId }
        : {}),
      ...(allowedProviders !== undefined ? { allowedProviders } : {}),
      ...(excludedProviders?.length ? { excludedProviders } : {}),
      ...(excludeIds.length > 0 ? { excludeIds } : {}),
    };
    return { filter: sqlFilter, checkProviderVisibleInJs };
  }

  private async buildOverlay(
    filter: NormalizedBoundedFilter,
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>,
    order: AgentRowOrder,
    providers: ReadonlySet<string>,
  ): Promise<{ overlay: OrderedDirectoryItem[]; overlayExcludeIds: string[] }> {
    const allLive = this.deps.manager.listAgents();
    const liveIds = new Set(allLive.map((agent) => agent.id));
    const overlayExcludeIds = Array.from(liveIds);

    const eligibleLive = allLive.filter(
      (agent) => !agent.internal && this.deps.isProviderVisible(agent.provider),
    );
    const liveSnapshots = await Promise.all(
      eligibleLive.map((agent) => this.deps.projectLive(agent)),
    );

    const overlay: OrderedDirectoryItem[] = [];
    for (const snapshot of liveSnapshots) {
      if (this.matchesOverlaySnapshot(snapshot, filter, workspaceScope)) {
        overlay.push(toOverlayDirectoryItem(snapshot, order));
      }
    }

    // When sorting by `status_priority`, unarchived non-live stored agents with active background
    // work or awaited subagents have priority 2 in memory even while SQLite has `last_status = idle`.
    if (sortIncludesStatusPriority(order) && filter.archived !== "only") {
      const nonLiveBusyIds = this.deps.manager.listBusyAgentIds().filter((id) => !liveIds.has(id));
      if (nonLiveBusyIds.length > 0) {
        const busyRecords = await this.hydrateStoredIds(nonLiveBusyIds);
        for (const record of busyRecords.values()) {
          if (record.internal || record.archivedAt) continue;
          overlayExcludeIds.push(record.id);
          if (!this.deps.isProviderVisible(record.provider)) continue;
          if (
            !filter.includeUnavailablePersisted &&
            !isStoredAgentProviderAvailable(record, providers)
          ) {
            continue;
          }
          const snapshot = this.deps.projectStored(record, providers);
          if (this.matchesOverlaySnapshot(snapshot, filter, workspaceScope)) {
            overlay.push(toOverlayDirectoryItem(snapshot, order));
          }
        }
      }
    }

    overlay.sort((left, right) =>
      comparePositions(
        { values: left.sortValues, id: left.id },
        { values: right.sortValues, id: right.id },
        order,
      ),
    );
    return { overlay, overlayExcludeIds };
  }

  private matchesOverlaySnapshot(
    snapshot: AgentSnapshotPayload,
    filter: NormalizedBoundedFilter,
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>,
  ): boolean {
    if (snapshot.internal) return false;
    if (!this.deps.isProviderVisible(snapshot.provider)) return false;
    if (snapshot.background && workspaceScope.excludeBackgroundAgents) return false;

    if (filter.archived === "exclude" && snapshot.archivedAt) return false;
    if (filter.archived === "only" && !snapshot.archivedAt) return false;

    if (workspaceScope.kind === "allow") {
      if (!snapshot.workspaceId || !workspaceScope.allowedSet.has(snapshot.workspaceId)) {
        return false;
      }
    } else {
      if (filter.requireWorkspaceId && !snapshot.workspaceId) return false;
      if (snapshot.workspaceId && workspaceScope.excludedSet.has(snapshot.workspaceId)) {
        return false;
      }
    }

    if (filter.labels) {
      for (const [key, value] of Object.entries(filter.labels)) {
        if (snapshot.labels[key] !== value) return false;
      }
    }
    return matchesAgentSnapshotFilters(snapshot, filter);
  }

  private async *streamOrderedItems(input: {
    filter: NormalizedBoundedFilter;
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>;
    order: AgentRowOrder;
    after?: AgentQueryPosition;
    overlay: readonly OrderedDirectoryItem[];
    overlayExcludeIds: readonly string[];
    firstBatchSize: number;
  }): AsyncGenerator<OrderedDirectoryItem[]> {
    const { filter, workspaceScope, order, after, overlayExcludeIds } = input;
    let pendingOverlay = after
      ? input.overlay.filter(
          (item) => comparePositions({ values: item.sortValues, id: item.id }, after, order) > 0,
        )
      : [...input.overlay];

    const { filter: sqlFilter, checkProviderVisibleInJs } = this.toSqlFilter(
      filter,
      workspaceScope,
      overlayExcludeIds,
    );

    let currentAfter = after;
    let batchSize = Math.min(MAX_AGENT_QUERY_LIMIT, Math.max(1, Math.trunc(input.firstBatchSize)));

    for (;;) {
      const batch = await this.deps.storage.queryRows({
        filter: sqlFilter,
        order,
        ...(currentAfter ? { after: currentAfter } : {}),
        limit: batchSize,
      });

      const storedItems: OrderedDirectoryItem[] = [];
      for (const row of batch.rows) {
        if (checkProviderVisibleInJs && !this.deps.isProviderVisible(row.provider)) {
          continue;
        }
        storedItems.push(toStoredDirectoryItem(row));
      }

      let dueOverlay: OrderedDirectoryItem[];
      if (batch.endPosition === null) {
        dueOverlay = pendingOverlay;
        pendingOverlay = [];
      } else {
        let split = 0;
        while (
          split < pendingOverlay.length &&
          comparePositions(
            { values: pendingOverlay[split]!.sortValues, id: pendingOverlay[split]!.id },
            batch.endPosition,
            order,
          ) <= 0
        ) {
          split++;
        }
        dueOverlay = pendingOverlay.slice(0, split);
        pendingOverlay = pendingOverlay.slice(split);
      }

      const merged = mergeSortedItems(dueOverlay, storedItems, order);
      if (merged.length > 0) {
        yield merged;
      }

      if (batch.endPosition === null) {
        return;
      }
      currentAfter = batch.endPosition;
      batchSize = SCAN_BATCH_SIZE;
      await yieldToEventLoop();
    }
  }

  private async collectBoundedPage(input: {
    filter: NormalizedBoundedFilter;
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>;
    workspaceValidator: WorkspaceValidator;
    order: AgentRowOrder;
    after?: AgentQueryPosition;
    overlay: readonly OrderedDirectoryItem[];
    overlayExcludeIds: readonly string[];
    limit: number | undefined;
    queryText: string;
    historySearch: string | undefined;
    providers: ReadonlySet<string>;
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>;
    getWorkspaceRecord: (
      workspaceId: string | undefined,
    ) => Promise<PersistedWorkspaceRecord | null>;
  }): Promise<{ entries: QueryAgentsEntry[]; hasMore: boolean }> {
    const {
      filter,
      workspaceScope,
      workspaceValidator,
      order,
      after,
      overlay,
      overlayExcludeIds,
      limit,
      queryText,
      historySearch,
      providers,
      getPlacement,
      getWorkspaceRecord,
    } = input;

    const matchesHistory = historySearch
      ? prepareAgentHistoryQuery(historySearch, { oneWorkspace: Boolean(filter.workspaceId) })
      : null;
    const hasSearch = queryText.length > 0 || matchesHistory !== null;

    const firstBatchSize = resolveInitialBatchSize(hasSearch, limit);

    const stream = this.streamOrderedItems({
      filter,
      workspaceScope,
      order,
      after,
      overlay,
      overlayExcludeIds,
      firstBatchSize,
    });
    const iterator = stream[Symbol.asyncIterator]();

    interface BufferedSlimItem {
      item: OrderedDirectoryItem;
      /** Resolved during search, or undefined to defer placement lookup until page selection. */
      project: ProjectPlacementPayload | null | undefined;
    }

    const bufferedSlim: BufferedSlimItem[] = [];
    let streamDone = false;

    const pullMatchingSlimUntil = async (targetCount: number | null): Promise<void> => {
      while (!streamDone) {
        if (targetCount !== null && bufferedSlim.length >= targetCount) break;
        const next = await iterator.next();
        if (next.done) {
          streamDone = true;
          break;
        }
        const batch = next.value;
        if (!workspaceScope.validated) {
          await workspaceValidator.ensureValidated(
            batch
              .map((item) => item.workspaceId)
              .filter((id): id is string => typeof id === "string" && id.length > 0),
          );
        }
        for (const item of batch) {
          if (!workspaceScope.validated) {
            if (!item.workspaceId || !workspaceValidator.isValid(item.workspaceId)) {
              continue;
            }
          }
          if (hasSearch) {
            const project = await getPlacement(item.workspaceId);
            const workspace =
              !project && item.workspaceId ? await getWorkspaceRecord(item.workspaceId) : null;
            if (
              queryText.length > 0 &&
              !agentQueryMatchClass(queryText, item, project, workspace)
            ) {
              continue;
            }
            if (
              matchesHistory &&
              !matchesHistory({ agent: { title: item.title }, project, workspace })
            ) {
              continue;
            }
            bufferedSlim.push({ item, project });
          } else {
            bufferedSlim.push({ item, project: undefined });
          }
        }
      }
    };

    try {
      if (limit === 0) {
        await pullMatchingSlimUntil(1);
        return { entries: [], hasMore: bufferedSlim.length > 0 };
      }

      if (limit === undefined) {
        await pullMatchingSlimUntil(null);
        const entries = await this.hydrateSelectedSlimItems(bufferedSlim, providers, getPlacement);
        return { entries, hasMore: false };
      }

      const entries: QueryAgentsEntry[] = [];
      while (entries.length < limit) {
        const needed = limit - entries.length;
        await pullMatchingSlimUntil(needed + 1);
        if (bufferedSlim.length === 0) break;

        const batchToHydrate = bufferedSlim.splice(0, needed);
        const hydrated = await this.hydrateSelectedSlimItems(
          batchToHydrate,
          providers,
          getPlacement,
        );
        entries.push(...hydrated);
      }

      if (entries.length === limit && bufferedSlim.length === 0 && !streamDone) {
        await pullMatchingSlimUntil(1);
      }

      return { entries, hasMore: bufferedSlim.length > 0 };
    } finally {
      await iterator.return?.(undefined);
    }
  }

  private async hydrateSelectedSlimItems(
    items: ReadonlyArray<{
      item: OrderedDirectoryItem;
      project: ProjectPlacementPayload | null | undefined;
    }>,
    providers: ReadonlySet<string>,
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>,
  ): Promise<QueryAgentsEntry[]> {
    const storedIds = items
      .filter((entry) => entry.item.kind === "stored")
      .map((entry) => entry.item.id);
    const recordsById = await this.hydrateStoredIds(storedIds);

    const hydrated: Array<{
      agent: AgentSnapshotPayload;
      project: ProjectPlacementPayload | null | undefined;
    }> = [];
    for (const { item, project } of items) {
      if (item.kind === "overlay") {
        hydrated.push({ agent: item.snapshot, project });
        continue;
      }
      const record = recordsById.get(item.id);
      if (!record) continue;
      hydrated.push({ agent: this.deps.projectStored(record, providers), project });
    }

    return Promise.all(
      hydrated.map(async ({ agent, project }) => ({
        agent,
        project: project !== undefined ? project : await getPlacement(agent.workspaceId),
      })),
    );
  }

  private async hydrateStoredIds(
    storedIds: readonly string[],
  ): Promise<Map<string, StoredAgentRecord>> {
    if (storedIds.length === 0) return new Map();
    if (storedIds.length <= MAX_AGENT_QUERY_LIMIT) {
      return this.deps.storage.getMany(storedIds);
    }
    const records = new Map<string, StoredAgentRecord>();
    for (let offset = 0; offset < storedIds.length; offset += MAX_AGENT_QUERY_LIMIT) {
      const chunk = storedIds.slice(offset, offset + MAX_AGENT_QUERY_LIMIT);
      for (const [id, record] of await this.deps.storage.getMany(chunk)) {
        records.set(id, record);
      }
    }
    return records;
  }

  private async rankSlimAgentsByQuery(input: {
    filter: NormalizedBoundedFilter;
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>;
    workspaceValidator: WorkspaceValidator;
    queryText: string;
    cursor: AgentQueryCursor | null;
    limit: number | undefined;
    providers: ReadonlySet<string>;
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>;
    getWorkspaceRecord: (
      workspaceId: string | undefined,
    ) => Promise<PersistedWorkspaceRecord | null>;
    includeTotalCount: boolean;
  }): Promise<{
    entries: QueryAgentsEntry[];
    totalCount?: number;
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const {
      filter,
      workspaceScope,
      workspaceValidator,
      queryText,
      cursor,
      limit,
      providers,
      getPlacement,
      getWorkspaceRecord,
      includeTotalCount,
    } = input;

    const order: AgentRowOrder = { kind: "activity" };
    const { overlay, overlayExcludeIds } = await this.buildOverlay(
      filter,
      workspaceScope,
      order,
      providers,
    );

    const droppedMissingIds = new Set<string>();

    for (;;) {
      const scan = await this.collectRankedSlimBuckets({
        filter,
        workspaceScope,
        workspaceValidator,
        order,
        overlay,
        overlayExcludeIds,
        queryText,
        cursor,
        limit,
        droppedMissingIds,
        getPlacement,
        getWorkspaceRecord,
      });

      if (limit === 0) {
        return {
          entries: [],
          ...(includeTotalCount ? { totalCount: scan.totalCount } : {}),
          hasMore: scan.afterCursorCount > 0,
          nextCursor: null,
        };
      }

      const hydrated = await this.hydrateRankedBuckets({
        buckets: scan.buckets,
        bucketOverflowed: scan.bucketOverflowed,
        limit,
        providers,
        droppedMissingIds,
      });

      if (hydrated.needsOverflowRescan && hydrated.missingCount > 0) {
        continue;
      }

      const effectiveTotalCount = Math.max(
        hydrated.entries.length,
        scan.totalCount - hydrated.missingCount,
      );
      const effectiveAfterCursor = Math.max(
        hydrated.entries.length,
        scan.afterCursorCount - hydrated.missingCount,
      );
      const hasMore = limit !== undefined && hydrated.entries.length < effectiveAfterCursor;
      const lastSelected = hydrated.entries.at(-1);
      const nextCursor =
        hasMore && lastSelected
          ? encodeAgentQueryCursor({
              query: queryText,
              matchClass: lastSelected.matchClass,
              recencyMs: lastSelected.recencyMs,
              id: lastSelected.entry.agent.id,
            })
          : null;

      return {
        entries: hydrated.entries.map((item) => item.entry),
        ...(includeTotalCount ? { totalCount: effectiveTotalCount } : {}),
        hasMore,
        nextCursor,
      };
    }
  }

  private async collectRankedSlimBuckets(input: {
    filter: NormalizedBoundedFilter;
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>;
    workspaceValidator: WorkspaceValidator;
    order: AgentRowOrder;
    overlay: readonly OrderedDirectoryItem[];
    overlayExcludeIds: readonly string[];
    queryText: string;
    cursor: AgentQueryCursor | null;
    limit: number | undefined;
    droppedMissingIds: ReadonlySet<string>;
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>;
    getWorkspaceRecord: (
      workspaceId: string | undefined,
    ) => Promise<PersistedWorkspaceRecord | null>;
  }): Promise<{
    buckets: [RankedSlimCandidate[], RankedSlimCandidate[], RankedSlimCandidate[]];
    bucketOverflowed: [boolean, boolean, boolean];
    totalCount: number;
    afterCursorCount: number;
  }> {
    const {
      filter,
      workspaceScope,
      workspaceValidator,
      order,
      overlay,
      overlayExcludeIds,
      queryText,
      cursor,
      limit,
      droppedMissingIds,
      getPlacement,
      getWorkspaceRecord,
    } = input;
    const buckets: [RankedSlimCandidate[], RankedSlimCandidate[], RankedSlimCandidate[]] = [
      [],
      [],
      [],
    ];
    const bucketOverflowed: [boolean, boolean, boolean] = [false, false, false];
    const bucketCap = limit === undefined ? null : limit + 1;
    let totalCount = 0;
    let afterCursorCount = 0;

    for await (const batch of this.streamOrderedItems({
      filter,
      workspaceScope,
      order,
      overlay,
      overlayExcludeIds,
      firstBatchSize: SCAN_BATCH_SIZE,
    })) {
      if (!workspaceScope.validated) {
        await workspaceValidator.ensureValidated(
          batch
            .map((item) => item.workspaceId)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        );
      }
      for (const item of batch) {
        if (droppedMissingIds.has(item.id)) continue;
        if (
          !workspaceScope.validated &&
          (!item.workspaceId || !workspaceValidator.isValid(item.workspaceId))
        ) {
          continue;
        }
        const project = await getPlacement(item.workspaceId);
        const workspace =
          !project && item.workspaceId ? await getWorkspaceRecord(item.workspaceId) : null;
        const matchClass = agentQueryMatchClass(queryText, item, project, workspace);
        if (!matchClass) continue;

        totalCount += 1;
        const recencyMs = Number(item.sortValues[0]);
        if (cursor && !isAfterAgentQueryCursor({ id: item.id, matchClass, recencyMs }, cursor)) {
          continue;
        }
        afterCursorCount += 1;
        const rank = AGENT_MATCH_CLASS_CURSOR_ORDER[matchClass];
        if (bucketCap === null || buckets[rank]!.length < bucketCap) {
          buckets[rank]!.push({ item, project, matchClass, recencyMs });
        } else {
          bucketOverflowed[rank] = true;
        }
      }
    }

    return { buckets, bucketOverflowed, totalCount, afterCursorCount };
  }

  private async hydrateRankedBuckets(input: {
    buckets: readonly [RankedSlimCandidate[], RankedSlimCandidate[], RankedSlimCandidate[]];
    bucketOverflowed: readonly [boolean, boolean, boolean];
    limit: number | undefined;
    providers: ReadonlySet<string>;
    droppedMissingIds: Set<string>;
  }): Promise<{
    entries: Array<{ entry: QueryAgentsEntry; matchClass: MatchClass; recencyMs: number }>;
    missingCount: number;
    needsOverflowRescan: boolean;
  }> {
    const { buckets, bucketOverflowed, limit, providers, droppedMissingIds } = input;
    const entries: Array<{ entry: QueryAgentsEntry; matchClass: MatchClass; recencyMs: number }> =
      [];
    let missingCount = 0;

    for (let rank = 0; rank < buckets.length; rank++) {
      const bucket = buckets[rank]!;
      const hydrated = await this.hydrateSingleRankedBucket({
        bucket,
        remaining: limit === undefined ? bucket.length : limit - entries.length,
        providers,
        droppedMissingIds,
      });
      entries.push(...hydrated.entries);
      missingCount += hydrated.missingCount;

      // Never fall through to a lower match class while a higher class had truncated matches.
      if (limit !== undefined && entries.length < limit && bucketOverflowed[rank]) {
        return { entries, missingCount, needsOverflowRescan: true };
      }
      if (limit !== undefined && entries.length >= limit) {
        break;
      }
    }

    return { entries, missingCount, needsOverflowRescan: false };
  }

  private async hydrateSingleRankedBucket(input: {
    bucket: readonly RankedSlimCandidate[];
    remaining: number;
    providers: ReadonlySet<string>;
    droppedMissingIds: Set<string>;
  }): Promise<{
    entries: Array<{ entry: QueryAgentsEntry; matchClass: MatchClass; recencyMs: number }>;
    missingCount: number;
  }> {
    const { bucket, remaining, providers, droppedMissingIds } = input;
    const entries: Array<{ entry: QueryAgentsEntry; matchClass: MatchClass; recencyMs: number }> =
      [];
    let index = 0;
    let missingCount = 0;

    while (entries.length < remaining && index < bucket.length) {
      const needed = remaining - entries.length;
      const slice = bucket.slice(index, index + needed);
      index += slice.length;

      const storedIds = slice
        .filter((candidate) => candidate.item.kind === "stored")
        .map((candidate) => candidate.item.id);
      const recordsById = await this.hydrateStoredIds(storedIds);

      for (const candidate of slice) {
        if (candidate.item.kind === "overlay") {
          entries.push({
            entry: { agent: candidate.item.snapshot, project: candidate.project },
            matchClass: candidate.matchClass,
            recencyMs: candidate.recencyMs,
          });
          continue;
        }
        const record = recordsById.get(candidate.item.id);
        if (!record) {
          droppedMissingIds.add(candidate.item.id);
          missingCount += 1;
          continue;
        }
        entries.push({
          entry: {
            agent: this.deps.projectStored(record, providers),
            project: candidate.project,
          },
          matchClass: candidate.matchClass,
          recencyMs: candidate.recencyMs,
        });
      }
    }

    return { entries, missingCount };
  }

  private async countSlimSearchMatches(input: {
    filter: NormalizedBoundedFilter;
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>;
    workspaceValidator: WorkspaceValidator;
    overlay: readonly OrderedDirectoryItem[];
    overlayExcludeIds: readonly string[];
    queryText: string;
    historySearch: string | undefined;
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>;
    getWorkspaceRecord: (
      workspaceId: string | undefined,
    ) => Promise<PersistedWorkspaceRecord | null>;
  }): Promise<number> {
    const {
      filter,
      workspaceScope,
      workspaceValidator,
      overlay,
      overlayExcludeIds,
      queryText,
      historySearch,
      getPlacement,
      getWorkspaceRecord,
    } = input;
    const matchesHistory = historySearch
      ? prepareAgentHistoryQuery(historySearch, { oneWorkspace: Boolean(filter.workspaceId) })
      : null;
    let total = 0;

    for await (const batch of this.streamOrderedItems({
      filter,
      workspaceScope,
      order: { kind: "activity" },
      overlay,
      overlayExcludeIds,
      firstBatchSize: SCAN_BATCH_SIZE,
    })) {
      if (!workspaceScope.validated) {
        await workspaceValidator.ensureValidated(
          batch
            .map((item) => item.workspaceId)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        );
      }
      for (const item of batch) {
        if (!workspaceScope.validated) {
          if (!item.workspaceId || !workspaceValidator.isValid(item.workspaceId)) continue;
        }
        const project = await getPlacement(item.workspaceId);
        const workspace =
          !project && item.workspaceId ? await getWorkspaceRecord(item.workspaceId) : null;
        if (queryText.length > 0 && !agentQueryMatchClass(queryText, item, project, workspace)) {
          continue;
        }
        if (
          matchesHistory &&
          !matchesHistory({ agent: { title: item.title }, project, workspace })
        ) {
          continue;
        }
        total += 1;
      }
    }
    return total;
  }

  private async countMatchingAgents(input: {
    filter: NormalizedBoundedFilter;
    workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>;
    workspaceValidator: WorkspaceValidator;
    overlay: readonly OrderedDirectoryItem[];
    overlayExcludeIds: readonly string[];
  }): Promise<number> {
    const { filter, workspaceScope, workspaceValidator, overlay, overlayExcludeIds } = input;
    const { filter: sqlFilter, checkProviderVisibleInJs } = this.toSqlFilter(
      filter,
      workspaceScope,
      overlayExcludeIds,
    );

    // When `includeUnavailablePersisted` is set alongside `totalCount`, `isProviderVisible` may
    // exclude unregistered providers that SQL cannot enumerate, so count via bounded slim batches.
    if (checkProviderVisibleInJs) {
      let total = 0;
      for await (const batch of this.streamOrderedItems({
        filter,
        workspaceScope,
        order: { kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] },
        overlay,
        overlayExcludeIds,
        firstBatchSize: SCAN_BATCH_SIZE,
      })) {
        if (!workspaceScope.validated) {
          await workspaceValidator.ensureValidated(
            batch
              .map((item) => item.workspaceId)
              .filter((id): id is string => typeof id === "string" && id.length > 0),
          );
        }
        for (const item of batch) {
          if (
            !workspaceScope.validated &&
            (!item.workspaceId || !workspaceValidator.isValid(item.workspaceId))
          ) {
            continue;
          }
          total += 1;
        }
      }
      return total;
    }

    const countsByWorkspace = await this.deps.storage.countByWorkspace(sqlFilter);

    if (workspaceScope.validated) {
      let total = overlay.length;
      for (const count of countsByWorkspace.values()) {
        total += count;
      }
      return total;
    }

    const candidateWorkspaceIds = new Set<string>(countsByWorkspace.keys());
    for (const item of overlay) {
      if (item.workspaceId) candidateWorkspaceIds.add(item.workspaceId);
    }
    await workspaceValidator.ensureValidated([...candidateWorkspaceIds]);

    let total = 0;
    for (const [workspaceId, count] of countsByWorkspace) {
      if (workspaceValidator.isValid(workspaceId)) {
        total += count;
      }
    }
    for (const item of overlay) {
      if (item.workspaceId && workspaceValidator.isValid(item.workspaceId)) {
        total += 1;
      }
    }
    return total;
  }

  private createWorkspaceValidator(
    filter: NormalizedBoundedFilter,
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>,
  ): WorkspaceValidator {
    const cache = new Map<string, boolean>();
    const projectKeySet = filter.projectKeys.length > 0 ? new Set(filter.projectKeys) : null;

    return {
      ensureValidated: async (workspaceIds: readonly string[]) => {
        const unknown = Array.from(new Set(workspaceIds.filter((id) => !cache.has(id))));
        if (unknown.length === 0) return;

        if (this.deps.listWorkspaceProjectKeys) {
          const projectKeysByWorkspaceId = await this.deps.listWorkspaceProjectKeys(unknown);
          for (const id of unknown) {
            if (!projectKeysByWorkspaceId.has(id)) {
              cache.set(id, false);
              continue;
            }
            const projectKey = projectKeysByWorkspaceId.get(id) ?? null;
            if (!projectKeySet) {
              cache.set(id, filter.includeProjectless || projectKey !== null);
            } else {
              cache.set(id, projectKey !== null && projectKeySet.has(projectKey));
            }
          }
          return;
        }

        const metadataById = await this.deps.workspaces.listMetadataByIds(unknown);
        await Promise.all(
          unknown.map(async (id) => {
            const meta = metadataById.get(id);
            if (!meta) {
              cache.set(id, false);
              return;
            }
            if (meta.projectId === null) {
              cache.set(id, filter.includeProjectless && !projectKeySet);
              return;
            }
            const placement = await getPlacement(id);
            if (!placement) {
              cache.set(id, false);
              return;
            }
            cache.set(id, !projectKeySet || projectKeySet.has(placement.projectKey));
          }),
        );
      },
      isValid: (workspaceId: string) => cache.get(workspaceId) === true,
    };
  }

  private createCachedPlacementLoader(
    activePlacements: ReadonlyMap<string, ProjectPlacementPayload | null> | null,
  ): (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null> {
    const cache = new Map<string, Promise<ProjectPlacementPayload | null>>();
    return (workspaceId) => {
      if (!workspaceId) return Promise.resolve(null);
      if (activePlacements) {
        return Promise.resolve(activePlacements.get(workspaceId) ?? null);
      }
      const cached = cache.get(workspaceId);
      if (cached) return cached;
      const promise = this.deps.resolveProjectPlacement
        ? this.deps.resolveProjectPlacement(workspaceId)
        : Promise.resolve(null);
      cache.set(workspaceId, promise);
      return promise;
    };
  }

  private createCachedWorkspaceLoader(): (
    workspaceId: string | undefined,
  ) => Promise<PersistedWorkspaceRecord | null> {
    const cache = new Map<string, Promise<PersistedWorkspaceRecord | null>>();
    return (workspaceId) => {
      if (!workspaceId) return Promise.resolve(null);
      const cached = cache.get(workspaceId);
      if (cached) return cached;
      const promise = this.deps.workspaces.get(workspaceId);
      cache.set(workspaceId, promise);
      return promise;
    };
  }
}

interface WorkspaceValidator {
  ensureValidated(workspaceIds: readonly string[]): Promise<void>;
  isValid(workspaceId: string): boolean;
}

type BoundedQueryPlan =
  | { kind: "ranked_query"; cursor: AgentQueryCursor | null }
  | { kind: "attention"; order: { kind: "attention" }; after: AgentQueryPosition | undefined }
  | {
      kind: "sort";
      specs: SortSpec<FetchAgentsSortKey>[];
      order: { kind: "sort"; specs: SortSpec<FetchAgentsSortKey>[] };
      after: AgentQueryPosition | undefined;
    };

interface RankedSlimCandidate {
  item: OrderedDirectoryItem;
  project: ProjectPlacementPayload | null;
  matchClass: MatchClass;
  recencyMs: number;
}

function requiresWorkspaceId(input: QueryAgentsInput): boolean {
  if (input.requireProjectPlacement) return true;
  if (input.activePlacementsByWorkspaceId) return true;
  if (input.includeProjectless === false) return true;
  return Boolean(input.projectKeys?.some((key) => key.trim().length > 0));
}

function workspaceScopeSqlFilter(
  workspaceScope: Exclude<ResolvedWorkspaceScope, { kind: "empty" }>,
): Pick<AgentQueryFilter, "workspaceIds" | "excludeWorkspaceIds"> {
  if (workspaceScope.kind === "allow") {
    return { workspaceIds: workspaceScope.workspaceIds };
  }
  if (workspaceScope.excludeWorkspaceIds.length > 0) {
    return { excludeWorkspaceIds: workspaceScope.excludeWorkspaceIds };
  }
  return {};
}

function resolveInitialBatchSize(hasSearch: boolean, limit: number | undefined): number {
  if (hasSearch || limit === undefined) return SCAN_BATCH_SIZE;
  if (limit === 0) return 1;
  return Math.min(SCAN_BATCH_SIZE, limit + 1);
}

type FilterableAgent = DiscoverableAgent & {
  archivedAt?: string | null;
  labels?: Record<string, string>;
};

function matchesDirectoryFilter(
  agent: FilterableAgent,
  filter: AgentDirectoryFilter | undefined,
  backgroundWorkspaceIds: ReadonlySet<string>,
): boolean {
  return (
    (filter?.includeArchived || !agent.archivedAt) &&
    admitsIn(agent, backgroundWorkspaceIds, filter?.includeBackground ?? false) &&
    Object.entries(filter?.labels ?? {}).every(([key, value]) => agent.labels?.[key] === value)
  );
}

function admitsIn(
  agent: DiscoverableAgent,
  backgroundWorkspaceIds: ReadonlySet<string>,
  visibility: BackgroundVisibility,
): boolean {
  return admits(
    agent,
    agent.workspaceId !== undefined && backgroundWorkspaceIds.has(agent.workspaceId),
    visibility,
  );
}

function admits(
  agent: DiscoverableAgent,
  inBackgroundWorkspace: boolean,
  visibility: BackgroundVisibility,
): boolean {
  if (agent.internal) return false;
  if (agent.background) return visibility === true;
  return !inBackgroundWorkspace || visibility !== false;
}
