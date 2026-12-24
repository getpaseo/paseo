import { getAgentStatusPriority } from "@getpaseo/protocol/agent-state-bucket";
import { getParentAgentIdFromLabels, isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { textFieldsMatchClass, type MatchClass } from "@getpaseo/protocol/search/text-match";
import type { AgentSnapshotPayload, ProjectPlacementPayload } from "../messages.js";
import { CursorError, type DecodedCursor } from "../pagination/cursor.js";
import { SortablePager, type SortSpec } from "../pagination/sortable-pager.js";
import {
  isStoredAgentProviderAvailable,
  resolveStoredAgentUpdatedAt,
} from "../persistence-hooks.js";
import { expandUserPath, isSameOrDescendantPath } from "../path-utils.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import { projectStoredStatus } from "./agent-projections.js";
import {
  AGENT_STATUS_SORT_ORDER,
  resolveAgentListActivityTime,
  resolveEffectiveThinkingOptionId,
} from "./agent-projections.js";
import type {
  AgentListRow,
  AgentOrderKey,
  AgentOrderPosition,
  AgentStorage,
  StoredAgentRecord,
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

interface OrderedAgent extends ListedAgent {
  orderValue(key: AgentOrderKey): number;
}

const ORDER_KEYS: readonly AgentOrderKey[] = ["created_at", "updated_at", "archived_at"];
/** Rows read between two turns of the event loop once a page needs more than its first batch. */
const SCAN_BATCH_SIZE = 500;

/** When an agent sorts by a key the database can order by; `readOrdered` computes the same in SQL. */
function orderTime(
  agent: Pick<AgentListRow, "createdAt" | "updatedAt" | "lastActivityAt" | "archivedAt">,
  key: AgentOrderKey,
): number {
  if (key === "created_at") return Date.parse(agent.createdAt);
  if (key === "updated_at") return Date.parse(resolveStoredAgentUpdatedAt(agent));
  return agent.archivedAt ? Date.parse(agent.archivedAt) : 0;
}

/** A stored agent known by the columns a listing orders and filters by. */
class StoredRowAgent implements OrderedAgent {
  constructor(
    private readonly row: AgentListRow,
    readonly load: () => Promise<AgentSnapshotPayload | null>,
  ) {}
  get id() {
    return this.row.id;
  }
  get workspaceId() {
    return this.row.workspaceId;
  }
  get title() {
    return this.row.title;
  }
  orderValue(key: AgentOrderKey): number {
    return orderTime(this.row, key);
  }
}

class DirectoryCandidate implements OrderedAgent {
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
  get listingState(): ListingState {
    const source = this.source;
    return {
      status: "lastStatus" in source ? source.lastStatus : source.status,
      archivedAt: source.archivedAt,
      labels: source.labels ?? {},
    };
  }
  get title() {
    return this.source.title;
  }
  async load(): Promise<AgentSnapshotPayload> {
    return this.snapshot();
  }
  orderValue(key: AgentOrderKey): number {
    return orderTime(this.source, key);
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
        return row.title?.toLocaleLowerCase() ?? "";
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
) {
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
  });
}

function createOrderedAgentPager() {
  return new SortablePager<OrderedAgent, AgentOrderKey>({
    validKeys: ORDER_KEYS,
    defaultSort: [{ key: "updated_at", direction: "desc" }],
    label: "fetch_agents",
    getId: (agent) => agent.id,
    getSortValue: (agent, key) => agent.orderValue(key),
  });
}

/** The single key the database can order by, or null when the sort needs the records. */
function databaseOrder(
  sort: readonly SortSpec<FetchAgentsSortKey>[],
): SortSpec<AgentOrderKey> | null {
  const [first] = sort;
  const key = ORDER_KEYS.find((candidate) => candidate === first?.key);
  return sort.length === 1 && first && key ? { key, direction: first.direction } : null;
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
  workspaceId?: string;
  cwd?: string;
  statuses?: readonly AgentSnapshotPayload["status"][];
  labels?: Record<string, string>;
  projectKeys?: readonly string[];
  requiresAttention?: boolean;
  thinkingOptionId?: string | null;
  includeArchived?: boolean;
  /** Only archived agents; the caller also sets `includeArchived` so they are loaded. */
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

const AGENT_ID_COLLATOR = new Intl.Collator();

function compareAgentIds(left: string, right: string): number {
  if (left === right) return 0;
  return AGENT_ID_COLLATOR.compare(left, right);
}

function siftUpTopK<T>(heap: T[], index: number, compare: (left: T, right: T) => number): void {
  const item = heap[index]!;
  while (index > 0) {
    const parent = (index - 1) >> 1;
    const parentItem = heap[parent]!;
    if (compare(item, parentItem) <= 0) break;
    heap[index] = parentItem;
    index = parent;
  }
  heap[index] = item;
}

function siftDownTopK<T>(heap: T[], index: number, compare: (left: T, right: T) => number): void {
  const len = heap.length;
  const item = heap[index]!;
  while (true) {
    let child = (index << 1) + 1;
    if (child >= len) break;
    const right = child + 1;
    if (right < len && compare(heap[right]!, heap[child]!) > 0) {
      child = right;
    }
    const childItem = heap[child]!;
    if (compare(childItem, item) <= 0) break;
    heap[index] = childItem;
    index = child;
  }
  heap[index] = item;
}

function pushBoundedTopK<T>(
  heap: T[],
  capacity: number,
  item: T,
  compare: (left: T, right: T) => number,
): void {
  if (heap.length < capacity) {
    heap.push(item);
    siftUpTopK(heap, heap.length - 1, compare);
    return;
  }
  if (compare(item, heap[0]!) < 0) {
    heap[0] = item;
    siftDownTopK(heap, 0, compare);
  }
}

interface DefaultSortRow {
  agent: AgentSnapshotPayload;
  updatedAtMs: number;
  index: number;
}

function compareDefaultSortRows(left: DefaultSortRow, right: DefaultSortRow): number {
  if (left.updatedAtMs !== right.updatedAtMs) {
    return left.updatedAtMs < right.updatedAtMs ? 1 : -1;
  }
  const idDelta = compareAgentIds(left.agent.id, right.agent.id);
  if (idDelta !== 0) return idDelta;
  return left.index - right.index;
}

interface AttentionSortRow {
  agent: AgentSnapshotPayload;
  attention: number;
  statusRank: number;
  recencyMs: number;
  index: number;
}

function compareAttentionSortRows(left: AttentionSortRow, right: AttentionSortRow): number {
  if (left.attention !== right.attention) {
    return right.attention - left.attention;
  }
  if (left.statusRank !== right.statusRank) {
    return left.statusRank - right.statusRank;
  }
  if (left.recencyMs !== right.recencyMs) {
    return right.recencyMs - left.recencyMs;
  }
  const idDelta = compareAgentIds(left.agent.id, right.agent.id);
  if (idDelta !== 0) return idDelta;
  return left.index - right.index;
}

interface QuerySortRow {
  entry: QueryAgentsEntry;
  matchClass: MatchClass;
  matchClassRank: number;
  recencyMs: number;
  index: number;
}

function compareQuerySortRows(left: QuerySortRow, right: QuerySortRow): number {
  if (left.matchClassRank !== right.matchClassRank) {
    return left.matchClassRank - right.matchClassRank;
  }
  if (left.recencyMs !== right.recencyMs) {
    return right.recencyMs - left.recencyMs;
  }
  const idDelta = compareAgentIds(left.entry.agent.id, right.entry.agent.id);
  if (idDelta !== 0) return idDelta;
  return left.index - right.index;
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
    typeof candidate.recencyMs !== "number" ||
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
  item: { matchClassRank: number; recencyMs: number; id: string },
  cursor: AgentQueryCursor,
): boolean {
  if (item.matchClassRank !== cursor.matchClassRank) {
    return item.matchClassRank > cursor.matchClassRank;
  }
  if (item.recencyMs !== cursor.recencyMs) {
    return item.recencyMs < cursor.recencyMs;
  }
  return compareAgentIds(item.id, cursor.id) > 0;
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
    statusRank: AGENT_STATUS_SORT_ORDER[agent.status] ?? 999,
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
    typeof candidate.recencyMs !== "number" ||
    typeof candidate.id !== "string"
  ) {
    throw invalid;
  }
  return candidate as AgentAttentionCursor;
}

function isAfterAgentAttentionCursor(
  agent: AgentSnapshotPayload,
  cursor: AgentAttentionCursor,
  precomputedRecencyMs?: number,
): boolean {
  const attentionDelta =
    Number(cursor.requiresAttention) - Number(agent.requiresAttention ?? false);
  if (attentionDelta !== 0) {
    return attentionDelta > 0;
  }
  const statusRank = AGENT_STATUS_SORT_ORDER[agent.status] ?? 999;
  if (statusRank !== cursor.statusRank) {
    return statusRank > cursor.statusRank;
  }
  const recencyMs = precomputedRecencyMs ?? resolveAgentListActivityTime(agent);
  if (recencyMs !== cursor.recencyMs) {
    return recencyMs < cursor.recencyMs;
  }
  return compareAgentIds(agent.id, cursor.id) > 0;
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

function createAgentCwdMatcher(
  filterCwd: string | undefined,
): (filterCwd: string | undefined, candidateCwd: string) => boolean {
  const trimmed = filterCwd?.trim();
  if (!trimmed) return () => true;
  const expandedFilterCwd = expandUserPath(trimmed);
  const cache = new Map<string, boolean>();
  return (_filterCwd, candidateCwd) => {
    const cached = cache.get(candidateCwd);
    if (cached !== undefined) return cached;
    const matched = isSameOrDescendantPath(expandedFilterCwd, expandUserPath(candidateCwd));
    cache.set(candidateCwd, matched);
    return matched;
  };
}

function prepareAgentQueryMatchClass(
  query: string,
): (
  agent: AgentSnapshotPayload,
  project: ProjectPlacementPayload | null,
  workspace?: PersistedWorkspaceRecord | null,
) => MatchClass | null {
  const trimmed = query.trim();
  if (!trimmed) return () => "word";
  const classify = (fields: string[]) => textFieldsMatchClass(trimmed, fields);
  const fields: string[] = ["", "", "", "", "", "", "", "", ""];
  return (agent, project, workspace) => {
    const model = agent.runtimeInfo?.model ?? agent.model ?? "";
    fields[0] = agent.title ?? "";
    fields[1] = agent.id;
    fields[2] = agent.cwd;
    fields[3] = project?.workspaceName ?? workspace?.title ?? workspace?.displayName ?? "";
    fields[4] = project?.checkout.currentBranch ?? workspace?.branch ?? "";
    fields[5] = project?.projectName ?? "";
    fields[6] = agent.provider;
    fields[7] = model;
    fields[8] = model ? `${agent.provider}/${model}` : "";
    return classify(fields);
  };
}

export function agentQueryMatchClass(
  query: string,
  agent: AgentSnapshotPayload,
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

/** Public agent discovery owns background visibility for live and durable records. */
export class AgentDirectory {
  private readonly pager = createFetchAgentsPager();
  private readonly orderedPager = createOrderedAgentPager();

  constructor(
    private readonly deps: {
      manager: Pick<AgentManager, "listAgents">;
      storage: Pick<
        AgentStorage,
        "get" | "listActive" | "listByWorkspaces" | "listOrdered" | "lastUserMessageAtByWorkspace"
      >;
      workspaces: Pick<WorkspaceRegistry, "get">;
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
    for (const id of workspaceIds) {
      if ((await this.deps.workspaces.get(id))?.background) background.add(id);
    }
    return background;
  }

  /**
   * Agents after `cursor` in `sort` order, a batch at a time, so a listing reads only as far as it
   * gets. The database has no title or status order, so those read every record into one batch.
   * A listing files agents under their workspace, so one without a workspace is never yielded.
   */
  async *scan(input: ScanAgentsInput): AsyncGenerator<ListedAgent[]> {
    const { sort, cursor } = input;
    const filter = input.filter.archivedOnly
      ? { ...input.filter, includeArchived: true }
      : input.filter;
    const listed = (agent: DirectoryCandidate) =>
      agent.workspaceId !== undefined && matchesListingState(agent.listingState, filter);
    const order = databaseOrder(sort);
    if (!order) {
      const candidates = await this.listCandidates({
        ...filter,
        workspaceIds: filter.workspaceId ? [filter.workspaceId] : undefined,
      });
      const sorted = this.pager.sorted(candidates.filter(listed), sort);
      yield cursor
        ? sorted.filter((agent) => this.pager.compareWithCursor(agent, cursor, sort) > 0)
        : sorted;
      return;
    }

    const orderedSort = [order];
    const direction = order.direction === "asc" ? 1 : -1;
    const orderedCursor = cursor && { ...cursor, sort: orderedSort };
    const live = this.deps.manager.listAgents();
    const liveIds = new Set(live.map((agent) => agent.id));
    const selectedLive = filter.workspaceId
      ? live.filter((agent) => agent.workspaceId === filter.workspaceId)
      : live;
    const providers = new Set(this.deps.registeredProviders());
    const project = (record: StoredAgentRecord) => this.deps.projectStored(record, providers);
    const liveBackground = await this.backgroundWorkspaceIds(
      selectedLive,
      filter.includeBackground ?? false,
    );
    const liveListed = await this.liveCandidates(
      selectedLive,
      (agent) => matchesDirectoryFilter(agent, filter, liveBackground),
      project,
    );
    let pendingLive = liveListed.filter(listed);
    const listing = { liveIds, providers, includeUnavailable: filter.includeUnavailablePersisted };

    let from: AgentOrderPosition | undefined = cursor
      ? { sortValue: Number(cursor.values[order.key]), inclusive: true }
      : undefined;
    let limit = input.firstBatchSize;
    for (;;) {
      const batch = await this.deps.storage.listOrdered({
        key: order.key,
        direction: order.direction,
        workspaceId: filter.workspaceId,
        archived: archivedState(filter),
        labels: filter.labels,
        statuses: filter.statuses,
        excludeSubagents: filter.excludeSubagents,
        from,
        limit,
      });
      const background = await this.backgroundWorkspaceIds(
        batch.rows,
        filter.includeBackground ?? false,
      );
      const stored = batch.rows
        .filter(
          (row) =>
            admitsIn(row, background, filter.includeBackground ?? false) &&
            this.listsStored(row, listing),
        )
        .map((row) => new StoredRowAgent(row, () => this.loadStored(row.id, project)));

      // Live agents that sort no later than where this batch ends belong to it.
      const end = batch.next?.sortValue;
      const isDue = (agent: AgentDirectoryCandidate) =>
        end === undefined || (agent.orderValue(order.key) - end) * direction <= 0;
      const merged = this.orderedPager.sorted<OrderedAgent>(
        [...pendingLive.filter(isDue), ...stored],
        orderedSort,
      );
      pendingLive = pendingLive.filter((agent) => !isDue(agent));
      yield orderedCursor
        ? merged.filter(
            (agent) => this.orderedPager.compareWithCursor(agent, orderedCursor, orderedSort) > 0,
          )
        : merged;

      if (!batch.next) return;
      from = batch.next;
      limit = SCAN_BATCH_SIZE;
      await yieldToEventLoop();
    }
  }

  private async loadStored(
    agentId: string,
    project: (record: StoredAgentRecord) => AgentSnapshotPayload,
  ): Promise<AgentSnapshotPayload | null> {
    const record = await this.deps.storage.get(agentId);
    return record && project(record);
  }

  async queryAgents(
    input: QueryAgentsInput = {},
    loadCandidates: (
      filter?: Parameters<AgentDirectory["list"]>[0],
    ) => Promise<AgentSnapshotPayload[]> = (filter) => this.list(filter),
  ): Promise<QueryAgentsResult> {
    const queryText = input.query?.trim() ?? "";
    if (queryText.length === 0) {
      return this.queryAgentsByDefaultSort(input, loadCandidates);
    }

    const decodedQueryCursor = input.cursor
      ? decodeAgentQueryCursor(input.cursor, queryText)
      : null;
    const candidates = await this.loadQueryCandidates(input, loadCandidates);
    const { totalCount, selected, hasMore } = await this.matchAndRankAgents(
      candidates,
      input,
      queryText,
      decodedQueryCursor,
    );

    const entries = selected.map((item) => item.entry);
    const lastSelected = selected.at(-1);
    const nextCursor =
      hasMore && lastSelected
        ? encodeAgentQueryCursor({
            query: queryText,
            matchClass: lastSelected.matchClass,
            recencyMs: lastSelected.recencyMs,
            id: lastSelected.entry.agent.id,
          })
        : null;
    return { entries, totalCount, hasMore, nextCursor };
  }

  private async queryAgentsByDefaultSort(
    input: QueryAgentsInput,
    loadCandidates: (
      filter?: Parameters<AgentDirectory["list"]>[0],
    ) => Promise<AgentSnapshotPayload[]>,
  ): Promise<QueryAgentsResult> {
    const attentionOrder = input.order === "attention";
    const sort: SortSpec<FetchAgentsSortKey>[] = this.pager.normalizeSort(undefined);
    const decodedAttentionCursor =
      attentionOrder && input.cursor ? decodeAgentAttentionCursor(input.cursor) : null;
    const decodedDefaultCursor =
      !attentionOrder && input.cursor ? this.pager.decode(input.cursor, sort) : null;
    const candidates = await this.loadQueryCandidates(input, loadCandidates);
    const projectKeys = normalizeProjectKeys(input.projectKeys);
    const activePlacements = input.activePlacementsByWorkspaceId ?? null;
    const getPlacement = this.createCachedPlacementLoader(activePlacements);

    const eligible = await this.filterDefaultSortMembership({
      candidates,
      activePlacements,
      projectKeys,
      requireProjectPlacement: input.requireProjectPlacement === true,
      includeProjectless: input.includeProjectless !== false,
      getPlacement,
    });

    const totalCount = eligible.length;
    const { sliced, hasMore } = attentionOrder
      ? selectAttentionPage(eligible, decodedAttentionCursor, input.limit)
      : selectDefaultPage(eligible, decodedDefaultCursor, input.limit, this.pager, sort);

    const entries = await Promise.all(
      sliced.map(async (agent) => ({
        agent,
        project: await getPlacement(agent.workspaceId),
      })),
    );
    const lastSelected = sliced.at(-1);
    let nextCursor: string | null = null;
    if (hasMore && lastSelected) {
      nextCursor = attentionOrder
        ? encodeAgentAttentionCursor(lastSelected)
        : this.pager.encode(lastSelected, sort);
    }
    return { entries, totalCount, hasMore, nextCursor };
  }

  private async filterDefaultSortMembership(input: {
    candidates: AgentSnapshotPayload[];
    activePlacements: ReadonlyMap<string, ProjectPlacementPayload | null> | null;
    projectKeys: ReadonlySet<string> | null;
    requireProjectPlacement: boolean;
    includeProjectless: boolean;
    getPlacement: (workspaceId: string | undefined) => Promise<ProjectPlacementPayload | null>;
  }): Promise<AgentSnapshotPayload[]> {
    const {
      candidates,
      activePlacements,
      projectKeys,
      requireProjectPlacement,
      includeProjectless,
      getPlacement,
    } = input;
    if (activePlacements) {
      if (!projectKeys?.size && includeProjectless) return candidates;
      return candidates.filter((agent) => {
        if (!agent.workspaceId) return false;
        const placement = activePlacements.get(agent.workspaceId);
        if (!includeProjectless && !placement) return false;
        return !projectKeys?.size || Boolean(placement && projectKeys.has(placement.projectKey));
      });
    }
    if (!requireProjectPlacement && includeProjectless && !projectKeys?.size) {
      return candidates;
    }
    if (this.deps.listWorkspaceProjectKeys) {
      const uniqueWorkspaceIds = [
        ...new Set(
          candidates
            .map((agent) => agent.workspaceId)
            .filter((workspaceId): workspaceId is string => Boolean(workspaceId)),
        ),
      ];
      const projectKeysByWorkspaceId = await this.deps.listWorkspaceProjectKeys(uniqueWorkspaceIds);
      return candidates.filter((agent) => {
        if (!agent.workspaceId || !projectKeysByWorkspaceId.has(agent.workspaceId)) return false;
        const projectKey = projectKeysByWorkspaceId.get(agent.workspaceId) ?? null;
        if (!projectKeys?.size) return includeProjectless || projectKey !== null;
        return projectKey !== null && projectKeys.has(projectKey);
      });
    }
    const placements = await Promise.all(
      candidates.map((agent) => getPlacement(agent.workspaceId)),
    );
    return candidates.filter((_, index) => {
      const placement = placements[index];
      if (!placement) return false;
      return !projectKeys?.size || projectKeys.has(placement.projectKey);
    });
  }

  private async loadQueryCandidates(
    input: QueryAgentsInput,
    loadCandidates: (
      filter?: Parameters<AgentDirectory["list"]>[0],
    ) => Promise<AgentSnapshotPayload[]>,
  ): Promise<AgentSnapshotPayload[]> {
    const workspaceIdFilter = input.workspaceId?.trim() || undefined;
    const activePlacements = input.activePlacementsByWorkspaceId ?? null;
    const candidates = await loadCandidates({
      workspaceIds: workspaceIdFilter ? [workspaceIdFilter] : activePlacements?.keys(),
      labels: input.labels,
      includeArchived: activePlacements ? false : input.includeArchived,
      includeBackground: input.includeBackground,
      includeUnavailablePersisted: input.includeUnavailablePersisted,
    });
    const hasSnapshotFilters = hasSnapshotFilterCriteria(input);
    if (!workspaceIdFilter && !activePlacements && !hasSnapshotFilters) {
      return candidates;
    }
    const cwdMatcher = createAgentCwdMatcher(input.cwd);
    const filtered: AgentSnapshotPayload[] = [];
    for (let index = 0; index < candidates.length; index++) {
      const agent = candidates[index]!;
      if (!matchesQueryCandidateScope(agent, workspaceIdFilter, activePlacements)) continue;
      if (hasSnapshotFilters && !matchesAgentSnapshotFilters(agent, input, cwdMatcher)) continue;
      filtered.push(agent);
    }
    return filtered;
  }

  private async matchAndRankAgents(
    candidates: AgentSnapshotPayload[],
    input: QueryAgentsInput,
    queryText: string,
    decodedQueryCursor: AgentQueryCursor | null,
  ): Promise<{ totalCount: number; selected: QuerySortRow[]; hasMore: boolean }> {
    const projectKeys = normalizeProjectKeys(input.projectKeys);
    const placementsByWorkspaceId = await this.resolvePlacementsForCandidates(
      candidates,
      input.activePlacementsByWorkspaceId ?? null,
    );
    const workspacesById =
      !input.requireProjectPlacement && !projectKeys?.size
        ? await this.resolveMissingWorkspacesForCandidates(candidates, placementsByWorkspaceId)
        : null;

    return selectQueryMatches({
      candidates,
      input,
      queryText,
      decodedQueryCursor,
      projectKeys,
      placementsByWorkspaceId,
      workspacesById,
    });
  }

  private async resolvePlacementsForCandidates(
    candidates: readonly AgentSnapshotPayload[],
    activePlacements: ReadonlyMap<string, ProjectPlacementPayload | null> | null,
  ): Promise<ReadonlyMap<string, ProjectPlacementPayload | null> | null> {
    if (activePlacements) return activePlacements;
    const resolvePlacement = this.deps.resolveProjectPlacement;
    if (!resolvePlacement) return null;
    const uniqueIds = collectUniqueWorkspaceIds(candidates);
    const resolved = new Map<string, ProjectPlacementPayload | null>();
    if (uniqueIds.length === 0) return resolved;
    const values = await Promise.all(uniqueIds.map((id) => resolvePlacement(id)));
    for (let index = 0; index < uniqueIds.length; index++) {
      resolved.set(uniqueIds[index]!, values[index] ?? null);
    }
    return resolved;
  }

  private async resolveMissingWorkspacesForCandidates(
    candidates: readonly AgentSnapshotPayload[],
    placementsByWorkspaceId: ReadonlyMap<string, ProjectPlacementPayload | null> | null,
  ): Promise<Map<string, PersistedWorkspaceRecord | null> | null> {
    const missingIds = new Set<string>();
    for (let index = 0; index < candidates.length; index++) {
      const workspaceId = candidates[index]!.workspaceId;
      if (workspaceId && !(placementsByWorkspaceId?.get(workspaceId) ?? null)) {
        missingIds.add(workspaceId);
      }
    }
    if (missingIds.size === 0) return null;
    const ids = [...missingIds];
    const values = await Promise.all(ids.map((id) => this.deps.workspaces.get(id)));
    const workspacesById = new Map<string, PersistedWorkspaceRecord | null>();
    for (let index = 0; index < ids.length; index++) {
      workspacesById.set(ids[index]!, values[index] ?? null);
    }
    return workspacesById;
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

function archivedState(filter: ScanAgentsFilter): "exclude" | "include" | "only" {
  if (filter.archivedOnly) return "only";
  return filter.includeArchived ? "include" : "exclude";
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

function normalizeProjectKeys(projectKeys: readonly string[] | undefined): Set<string> | null {
  if (!projectKeys || projectKeys.length === 0) return null;
  return new Set(projectKeys.filter((item) => item.trim().length > 0));
}

function collectUniqueWorkspaceIds(candidates: readonly AgentSnapshotPayload[]): string[] {
  const uniqueIds = new Set<string>();
  for (let index = 0; index < candidates.length; index++) {
    const workspaceId = candidates[index]!.workspaceId;
    if (workspaceId) uniqueIds.add(workspaceId);
  }
  return [...uniqueIds];
}

function hasSnapshotFilterCriteria(input: QueryAgentsInput): boolean {
  return (
    Boolean(input.statuses && input.statuses.length > 0) ||
    Boolean(input.archivedOnly) ||
    Boolean(input.excludeSubagents) ||
    Boolean(input.cwd?.trim()) ||
    typeof input.requiresAttention === "boolean" ||
    input.thinkingOptionId !== undefined
  );
}

function matchesQueryCandidateScope(
  agent: AgentSnapshotPayload,
  workspaceIdFilter: string | undefined,
  activePlacements: ReadonlyMap<string, ProjectPlacementPayload | null> | null,
): boolean {
  if (workspaceIdFilter && agent.workspaceId !== workspaceIdFilter) return false;
  if (!activePlacements) return true;
  return !agent.archivedAt && agent.workspaceId != null && activePlacements.has(agent.workspaceId);
}

function selectAttentionPage(
  eligible: readonly AgentSnapshotPayload[],
  cursor: AgentAttentionCursor | null,
  limit: number | undefined,
): { sliced: AgentSnapshotPayload[]; hasMore: boolean } {
  if (limit === 0) {
    return { sliced: [], hasMore: hasAnyAfterAttentionCursor(eligible, cursor) };
  }
  if (limit !== undefined && limit > 0 && limit + 1 < eligible.length) {
    return selectAttentionTopK(eligible, cursor, limit);
  }
  return selectAttentionAll(eligible, cursor, limit);
}

function hasAnyAfterAttentionCursor(
  eligible: readonly AgentSnapshotPayload[],
  cursor: AgentAttentionCursor | null,
): boolean {
  for (let index = 0; index < eligible.length; index++) {
    if (!cursor || isAfterAgentAttentionCursor(eligible[index]!, cursor)) return true;
  }
  return false;
}

function beatsAttentionWorst(
  agent: AgentSnapshotPayload,
  attention: number,
  statusRank: number,
  worst: AttentionSortRow,
): number | null {
  if (attention < worst.attention) return null;
  if (attention > worst.attention) return resolveAgentListActivityTime(agent);
  if (statusRank > worst.statusRank) return null;
  if (statusRank < worst.statusRank) return resolveAgentListActivityTime(agent);
  const recencyMs = resolveAgentListActivityTime(agent);
  if (recencyMs < worst.recencyMs) return null;
  if (recencyMs === worst.recencyMs && compareAgentIds(agent.id, worst.agent.id) >= 0) return null;
  return recencyMs;
}

function selectAttentionTopK(
  eligible: readonly AgentSnapshotPayload[],
  cursor: AgentAttentionCursor | null,
  limit: number,
): { sliced: AgentSnapshotPayload[]; hasMore: boolean } {
  const heapCapacity = limit + 1;
  const heap: AttentionSortRow[] = [];
  for (let index = 0; index < eligible.length; index++) {
    const agent = eligible[index]!;
    if (cursor && !isAfterAgentAttentionCursor(agent, cursor)) continue;
    const attention = agent.requiresAttention ? 1 : 0;
    const statusRank = AGENT_STATUS_SORT_ORDER[agent.status] ?? 999;
    let recencyMs: number;
    if (heap.length === heapCapacity) {
      const candidateRecency = beatsAttentionWorst(agent, attention, statusRank, heap[0]!);
      if (candidateRecency === null) continue;
      recencyMs = candidateRecency;
    } else {
      recencyMs = resolveAgentListActivityTime(agent);
    }
    pushBoundedTopK(
      heap,
      heapCapacity,
      { agent, attention, statusRank, recencyMs, index },
      compareAttentionSortRows,
    );
  }
  heap.sort(compareAttentionSortRows);
  const hasMore = heap.length > limit;
  const selected = hasMore ? heap.slice(0, limit) : heap;
  return { sliced: selected.map((row) => row.agent), hasMore };
}

function selectAttentionAll(
  eligible: readonly AgentSnapshotPayload[],
  cursor: AgentAttentionCursor | null,
  limit: number | undefined,
): { sliced: AgentSnapshotPayload[]; hasMore: boolean } {
  const rows: AttentionSortRow[] = [];
  for (let index = 0; index < eligible.length; index++) {
    const agent = eligible[index]!;
    if (cursor && !isAfterAgentAttentionCursor(agent, cursor)) continue;
    rows.push({
      agent,
      attention: agent.requiresAttention ? 1 : 0,
      statusRank: AGENT_STATUS_SORT_ORDER[agent.status] ?? 999,
      recencyMs: resolveAgentListActivityTime(agent),
      index,
    });
  }
  rows.sort(compareAttentionSortRows);
  const selected = limit !== undefined ? rows.slice(0, limit) : rows;
  return { sliced: selected.map((row) => row.agent), hasMore: selected.length < rows.length };
}

function isAfterDefaultCursor(
  agent: AgentSnapshotPayload,
  updatedAtMs: number,
  cursor: DecodedCursor<FetchAgentsSortKey>,
  cursorUpdatedAt: number | null,
  pager: SortablePager<AgentSnapshotPayload, FetchAgentsSortKey>,
  sort: readonly SortSpec<FetchAgentsSortKey>[],
): boolean {
  if (cursorUpdatedAt !== null && !Number.isNaN(updatedAtMs)) {
    if (updatedAtMs !== cursorUpdatedAt) return updatedAtMs < cursorUpdatedAt;
    return compareAgentIds(agent.id, cursor.id) > 0;
  }
  return pager.compareWithCursor(agent, cursor, sort) > 0;
}

function selectDefaultPage(
  eligible: readonly AgentSnapshotPayload[],
  cursor: DecodedCursor<FetchAgentsSortKey> | null,
  limit: number | undefined,
  pager: SortablePager<AgentSnapshotPayload, FetchAgentsSortKey>,
  sort: readonly SortSpec<FetchAgentsSortKey>[],
): { sliced: AgentSnapshotPayload[]; hasMore: boolean } {
  const rawCursorUpdatedAt = cursor ? (cursor.values.updated_at ?? null) : null;
  const cursorUpdatedAt =
    typeof rawCursorUpdatedAt === "number" && !Number.isNaN(rawCursorUpdatedAt)
      ? rawCursorUpdatedAt
      : null;

  if (limit === 0) {
    return {
      sliced: [],
      hasMore: hasAnyAfterDefaultCursor(eligible, cursor, cursorUpdatedAt, pager, sort),
    };
  }
  if (limit !== undefined && limit > 0 && limit + 1 < eligible.length) {
    return selectDefaultTopK(eligible, cursor, cursorUpdatedAt, limit, pager, sort);
  }
  return selectDefaultAll(eligible, cursor, cursorUpdatedAt, limit, pager, sort);
}

function hasAnyAfterDefaultCursor(
  eligible: readonly AgentSnapshotPayload[],
  cursor: DecodedCursor<FetchAgentsSortKey> | null,
  cursorUpdatedAt: number | null,
  pager: SortablePager<AgentSnapshotPayload, FetchAgentsSortKey>,
  sort: readonly SortSpec<FetchAgentsSortKey>[],
): boolean {
  if (!cursor) return eligible.length > 0;
  for (let index = 0; index < eligible.length; index++) {
    const agent = eligible[index]!;
    const updatedAtMs = Date.parse(agent.updatedAt);
    if (isAfterDefaultCursor(agent, updatedAtMs, cursor, cursorUpdatedAt, pager, sort)) {
      return true;
    }
  }
  return false;
}

function beatsDefaultWorst(
  agent: AgentSnapshotPayload,
  updatedAtMs: number,
  worst: DefaultSortRow,
): boolean {
  if (Number.isNaN(updatedAtMs) || Number.isNaN(worst.updatedAtMs)) return true;
  if (updatedAtMs !== worst.updatedAtMs) return updatedAtMs > worst.updatedAtMs;
  return compareAgentIds(agent.id, worst.agent.id) < 0;
}

function selectDefaultTopK(
  eligible: readonly AgentSnapshotPayload[],
  cursor: DecodedCursor<FetchAgentsSortKey> | null,
  cursorUpdatedAt: number | null,
  limit: number,
  pager: SortablePager<AgentSnapshotPayload, FetchAgentsSortKey>,
  sort: readonly SortSpec<FetchAgentsSortKey>[],
): { sliced: AgentSnapshotPayload[]; hasMore: boolean } {
  const heapCapacity = limit + 1;
  const heap: DefaultSortRow[] = [];
  for (let index = 0; index < eligible.length; index++) {
    const agent = eligible[index]!;
    const updatedAtMs = Date.parse(agent.updatedAt);
    if (cursor && !isAfterDefaultCursor(agent, updatedAtMs, cursor, cursorUpdatedAt, pager, sort)) {
      continue;
    }
    if (heap.length === heapCapacity && !beatsDefaultWorst(agent, updatedAtMs, heap[0]!)) {
      continue;
    }
    pushBoundedTopK(heap, heapCapacity, { agent, updatedAtMs, index }, compareDefaultSortRows);
  }
  heap.sort(compareDefaultSortRows);
  const hasMore = heap.length > limit;
  const selected = hasMore ? heap.slice(0, limit) : heap;
  return { sliced: selected.map((row) => row.agent), hasMore };
}

function selectDefaultAll(
  eligible: readonly AgentSnapshotPayload[],
  cursor: DecodedCursor<FetchAgentsSortKey> | null,
  cursorUpdatedAt: number | null,
  limit: number | undefined,
  pager: SortablePager<AgentSnapshotPayload, FetchAgentsSortKey>,
  sort: readonly SortSpec<FetchAgentsSortKey>[],
): { sliced: AgentSnapshotPayload[]; hasMore: boolean } {
  const rows: DefaultSortRow[] = [];
  for (let index = 0; index < eligible.length; index++) {
    const agent = eligible[index]!;
    const updatedAtMs = Date.parse(agent.updatedAt);
    if (cursor && !isAfterDefaultCursor(agent, updatedAtMs, cursor, cursorUpdatedAt, pager, sort)) {
      continue;
    }
    rows.push({ agent, updatedAtMs, index });
  }
  rows.sort(compareDefaultSortRows);
  const selected = limit !== undefined ? rows.slice(0, limit) : rows;
  return { sliced: selected.map((row) => row.agent), hasMore: selected.length < rows.length };
}

function checkAfterQueryCursor(
  agent: AgentSnapshotPayload,
  matchClassRank: number,
  cursor: AgentQueryCursor,
): { passes: boolean; recencyMs: number | undefined } {
  if (matchClassRank !== cursor.matchClassRank) {
    return { passes: matchClassRank > cursor.matchClassRank, recencyMs: undefined };
  }
  const recencyMs = resolveAgentListActivityTime(agent);
  return {
    passes: isAfterAgentQueryCursor({ matchClassRank, recencyMs, id: agent.id }, cursor),
    recencyMs,
  };
}

function beatsQueryWorst(
  agent: AgentSnapshotPayload,
  matchClassRank: number,
  knownRecencyMs: number | undefined,
  worst: QuerySortRow,
): number | null {
  if (matchClassRank > worst.matchClassRank) return null;
  if (matchClassRank < worst.matchClassRank) {
    return knownRecencyMs ?? resolveAgentListActivityTime(agent);
  }
  const recencyMs = knownRecencyMs ?? resolveAgentListActivityTime(agent);
  if (recencyMs < worst.recencyMs) return null;
  if (recencyMs === worst.recencyMs && compareAgentIds(agent.id, worst.entry.agent.id) >= 0) {
    return null;
  }
  return recencyMs;
}

function matchCandidateForQuery(
  agent: AgentSnapshotPayload,
  requireProjectPlacement: boolean,
  projectKeys: ReadonlySet<string> | null,
  placementsByWorkspaceId: ReadonlyMap<string, ProjectPlacementPayload | null> | null,
  workspacesById: ReadonlyMap<string, PersistedWorkspaceRecord | null> | null,
  matchAgentQuery: (
    agent: AgentSnapshotPayload,
    project: ProjectPlacementPayload | null,
    workspace?: PersistedWorkspaceRecord | null,
  ) => MatchClass | null,
): { project: ProjectPlacementPayload | null; matchClass: MatchClass } | null {
  const project = agent.workspaceId
    ? (placementsByWorkspaceId?.get(agent.workspaceId) ?? null)
    : null;
  if (requireProjectPlacement && !project) return null;
  if (projectKeys?.size && (!project || !projectKeys.has(project.projectKey))) return null;
  const workspace =
    !project && agent.workspaceId ? (workspacesById?.get(agent.workspaceId) ?? null) : null;
  const matchClass = matchAgentQuery(agent, project, workspace);
  return matchClass ? { project, matchClass } : null;
}

function recordQueryMatch(
  agent: AgentSnapshotPayload,
  project: ProjectPlacementPayload | null,
  matchClass: MatchClass,
  matchClassRank: number,
  knownRecencyMs: number | undefined,
  index: number,
  useBoundedHeap: boolean,
  heapCapacity: number,
  heap: QuerySortRow[],
  rows: QuerySortRow[],
): void {
  if (!useBoundedHeap) {
    const recencyMs = knownRecencyMs ?? resolveAgentListActivityTime(agent);
    rows.push({ entry: { agent, project }, matchClass, matchClassRank, recencyMs, index });
    return;
  }
  let recencyMs: number;
  if (heap.length === heapCapacity) {
    const candidateRecency = beatsQueryWorst(agent, matchClassRank, knownRecencyMs, heap[0]!);
    if (candidateRecency === null) return;
    recencyMs = candidateRecency;
  } else {
    recencyMs = knownRecencyMs ?? resolveAgentListActivityTime(agent);
  }
  pushBoundedTopK(
    heap,
    heapCapacity,
    { entry: { agent, project }, matchClass, matchClassRank, recencyMs, index },
    compareQuerySortRows,
  );
}

function selectQueryMatches(params: {
  candidates: readonly AgentSnapshotPayload[];
  input: QueryAgentsInput;
  queryText: string;
  decodedQueryCursor: AgentQueryCursor | null;
  projectKeys: ReadonlySet<string> | null;
  placementsByWorkspaceId: ReadonlyMap<string, ProjectPlacementPayload | null> | null;
  workspacesById: ReadonlyMap<string, PersistedWorkspaceRecord | null> | null;
}): { totalCount: number; selected: QuerySortRow[]; hasMore: boolean } {
  const {
    candidates,
    input,
    queryText,
    decodedQueryCursor,
    projectKeys,
    placementsByWorkspaceId,
    workspacesById,
  } = params;
  const matchAgentQuery = prepareAgentQueryMatchClass(queryText);
  const requireProjectPlacement = input.requireProjectPlacement === true;
  const limit = input.limit;
  const useBoundedHeap = limit !== undefined && limit > 0 && limit + 1 < candidates.length;
  const heapCapacity = useBoundedHeap ? limit + 1 : 0;

  let totalCount = 0;
  let hasMore = false;
  const heap: QuerySortRow[] = [];
  const rows: QuerySortRow[] = [];

  for (let index = 0; index < candidates.length; index++) {
    const agent = candidates[index]!;
    const matched = matchCandidateForQuery(
      agent,
      requireProjectPlacement,
      projectKeys,
      placementsByWorkspaceId,
      workspacesById,
      matchAgentQuery,
    );
    if (!matched) continue;

    totalCount += 1;
    const matchClassRank = AGENT_MATCH_CLASS_CURSOR_ORDER[matched.matchClass];
    let recencyMs: number | undefined;
    if (decodedQueryCursor) {
      const cursorCheck = checkAfterQueryCursor(agent, matchClassRank, decodedQueryCursor);
      if (!cursorCheck.passes) continue;
      recencyMs = cursorCheck.recencyMs;
    }

    if (limit === 0) {
      hasMore = true;
      continue;
    }

    recordQueryMatch(
      agent,
      matched.project,
      matched.matchClass,
      matchClassRank,
      recencyMs,
      index,
      useBoundedHeap,
      heapCapacity,
      heap,
      rows,
    );
  }

  return finalizeQueryRows(totalCount, limit, useBoundedHeap, hasMore, heap, rows);
}

function finalizeQueryRows(
  totalCount: number,
  limit: number | undefined,
  useBoundedHeap: boolean,
  hasMoreForZeroLimit: boolean,
  heap: QuerySortRow[],
  rows: QuerySortRow[],
): { totalCount: number; selected: QuerySortRow[]; hasMore: boolean } {
  if (limit === 0) {
    return { totalCount, selected: [], hasMore: hasMoreForZeroLimit };
  }
  if (useBoundedHeap && limit !== undefined) {
    heap.sort(compareQuerySortRows);
    const hasMore = heap.length > limit;
    return { totalCount, selected: hasMore ? heap.slice(0, limit) : heap, hasMore };
  }
  rows.sort(compareQuerySortRows);
  const selected = limit !== undefined ? rows.slice(0, limit) : rows;
  return { totalCount, selected, hasMore: selected.length < rows.length };
}
