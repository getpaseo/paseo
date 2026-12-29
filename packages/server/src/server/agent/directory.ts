import { getAgentStatusPriority } from "@getpaseo/protocol/agent-state-bucket";
import { getParentAgentIdFromLabels, isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  compareMatchClasses,
  textFieldsMatchClass,
  type MatchClass,
} from "@getpaseo/protocol/search/text-match";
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
  compareAgentListItems,
  resolveAgentListActivityTime,
  resolveEffectiveThinkingOptionId,
} from "./agent-projections.js";
import type {
  AgentListQuery,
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
  item: { entry: QueryAgentsEntry; matchClass: MatchClass; recencyMs: number },
  cursor: AgentQueryCursor,
): boolean {
  const itemRank = AGENT_MATCH_CLASS_CURSOR_ORDER[item.matchClass];
  if (itemRank !== cursor.matchClassRank) {
    return itemRank > cursor.matchClassRank;
  }
  if (item.recencyMs !== cursor.recencyMs) {
    return item.recencyMs < cursor.recencyMs;
  }
  return item.entry.agent.id.localeCompare(cursor.id) > 0;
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
  const recencyMs = resolveAgentListActivityTime(agent);
  if (recencyMs !== cursor.recencyMs) {
    return recencyMs < cursor.recencyMs;
  }
  return agent.id.localeCompare(cursor.id) > 0;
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
        | "get"
        | "listActive"
        | "listByWorkspaces"
        | "listOrdered"
        | "countListed"
        | "lastUserMessageAtByWorkspace"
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
    return !listing.liveIds.has(agent.id) && this.listsProvider(agent, listing);
  }

  private listsProvider(
    agent: Pick<StoredAgentRecord, "provider">,
    listing: { providers: ReadonlySet<string>; includeUnavailable: boolean | undefined },
  ): boolean {
    return (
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
    const filter = scanFilter(input.filter);
    const order = databaseOrder(sort);
    if (!order) {
      const candidates = await this.listCandidates({
        ...filter,
        workspaceIds: filter.workspaceId ? [filter.workspaceId] : undefined,
      });
      const sorted = this.pager.sorted(
        candidates.filter((agent) => isListed(agent, filter)),
        sort,
      );
      yield cursor
        ? sorted.filter((agent) => this.pager.compareWithCursor(agent, cursor, sort) > 0)
        : sorted;
      return;
    }
    yield* this.scanOrdered(input, order, await this.prepareListing(filter));
  }

  /**
   * A scan, with how many agents each workspace has in the whole listing, counted without reading
   * their records. Null when the database cannot order by `sort`.
   */
  async countedScan(input: ScanAgentsInput): Promise<{
    counts: ReadonlyMap<string, number>;
    batches: AsyncGenerator<ListedAgent[]>;
  } | null> {
    const order = databaseOrder(input.sort);
    if (!order) return null;
    const filter = scanFilter(input.filter);
    const listing = await this.prepareListing(filter);
    const stored = await this.deps.storage.countListed(listQuery(filter), [...listing.liveIds]);
    const visibility = filter.includeBackground ?? false;
    const background = await this.backgroundWorkspaceIds(stored, visibility);
    const counts = new Map<string, number>();
    const add = (workspaceId: string, count: number) =>
      counts.set(workspaceId, (counts.get(workspaceId) ?? 0) + count);
    for (const agent of listing.live) add(agent.workspaceId!, 1);
    for (const group of stored) {
      if (admitsIn(group, background, visibility) && this.listsProvider(group, listing)) {
        add(group.workspaceId, group.count);
      }
    }
    return { counts, batches: this.scanOrdered(input, order, listing) };
  }

  /** The live agents of a listing, and what decides which stored ones join them. */
  private async prepareListing(filter: ScanAgentsFilter) {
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
    return {
      live: liveListed.filter((agent) => isListed(agent, filter)),
      liveIds,
      providers,
      project,
      includeUnavailable: filter.includeUnavailablePersisted,
    };
  }

  private async *scanOrdered(
    input: ScanAgentsInput,
    order: SortSpec<AgentOrderKey>,
    listing: Awaited<ReturnType<AgentDirectory["prepareListing"]>>,
  ): AsyncGenerator<ListedAgent[]> {
    const { cursor } = input;
    const filter = scanFilter(input.filter);
    const orderedSort = [order];
    const direction = order.direction === "asc" ? 1 : -1;
    const orderedCursor = cursor && { ...cursor, sort: orderedSort };
    let pendingLive = listing.live;

    let from: AgentOrderPosition | undefined = cursor
      ? { sortValue: Number(cursor.values[order.key]), inclusive: true }
      : undefined;
    let limit = input.firstBatchSize;
    for (;;) {
      const batch = await this.deps.storage.listOrdered({
        ...listQuery(filter),
        key: order.key,
        direction: order.direction,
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
        .map((row) => new StoredRowAgent(row, () => this.loadStored(row.id, listing.project)));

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
    const matched = await this.matchAndRankAgents(candidates, input, queryText);

    const totalCount = matched.length;
    const afterCursor = decodedQueryCursor
      ? matched.filter(
          (item) =>
            item.matchClass !== null &&
            isAfterAgentQueryCursor(
              { entry: item.entry, matchClass: item.matchClass, recencyMs: item.recencyMs },
              decodedQueryCursor,
            ),
        )
      : matched;

    const sliced = input.limit !== undefined ? afterCursor.slice(0, input.limit) : afterCursor;
    const entries = sliced.map((item) => item.entry);
    const hasMore = sliced.length < afterCursor.length;
    const lastSelected = sliced.at(-1);
    const nextCursor =
      hasMore && lastSelected?.matchClass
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
    const projectKeys =
      input.projectKeys && input.projectKeys.length > 0
        ? new Set(input.projectKeys.filter((item) => item.trim().length > 0))
        : null;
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

    eligible.sort((left, right) =>
      attentionOrder ? compareAgentListItems(left, right) : this.pager.compare(left, right, sort),
    );
    const totalCount = eligible.length;
    let afterCursor = eligible;
    if (decodedAttentionCursor) {
      afterCursor = eligible.filter((agent) =>
        isAfterAgentAttentionCursor(agent, decodedAttentionCursor),
      );
    } else if (decodedDefaultCursor) {
      afterCursor = eligible.filter(
        (agent) => this.pager.compareWithCursor(agent, decodedDefaultCursor, sort) > 0,
      );
    }

    const sliced = input.limit !== undefined ? afterCursor.slice(0, input.limit) : afterCursor;
    const entries = await Promise.all(
      sliced.map(async (agent) => ({
        agent,
        project: await getPlacement(agent.workspaceId),
      })),
    );
    const hasMore = sliced.length < afterCursor.length;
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
    let candidates = await loadCandidates({
      workspaceIds: workspaceIdFilter ? [workspaceIdFilter] : undefined,
      labels: input.labels,
      includeArchived: input.includeArchived,
      includeBackground: input.includeBackground,
      includeUnavailablePersisted: input.includeUnavailablePersisted,
    });
    if (workspaceIdFilter) {
      candidates = candidates.filter((agent) => agent.workspaceId === workspaceIdFilter);
    }
    const activePlacements = input.activePlacementsByWorkspaceId ?? null;
    if (activePlacements) {
      candidates = candidates.filter(
        (agent) =>
          !agent.archivedAt && agent.workspaceId != null && activePlacements.has(agent.workspaceId),
      );
    }
    return candidates.filter((agent) => matchesAgentSnapshotFilters(agent, input));
  }

  private async matchAndRankAgents(
    candidates: AgentSnapshotPayload[],
    input: QueryAgentsInput,
    queryText: string,
    defaultSort: readonly SortSpec<FetchAgentsSortKey>[] = this.pager.normalizeSort(undefined),
  ): Promise<Array<{ entry: QueryAgentsEntry; matchClass: MatchClass | null; recencyMs: number }>> {
    const projectKeys =
      input.projectKeys && input.projectKeys.length > 0
        ? new Set(input.projectKeys.filter((item) => item.trim().length > 0))
        : null;
    const getPlacement = this.createCachedPlacementLoader(
      input.activePlacementsByWorkspaceId ?? null,
    );
    const getWorkspaceRecord = this.createCachedWorkspaceLoader();

    const includeProjectless = input.includeProjectless !== false;
    const hydrated = await Promise.all(
      candidates.map(async (agent) => {
        const project = await getPlacement(agent.workspaceId);
        if (projectKeys?.size && (!project || !projectKeys.has(project.projectKey))) return null;
        const workspace =
          !project && agent.workspaceId ? await getWorkspaceRecord(agent.workspaceId) : null;
        if (
          (input.requireProjectPlacement || !includeProjectless) &&
          !project &&
          (!includeProjectless || !workspace || workspace.projectId !== null)
        ) {
          return null;
        }
        const recencyMs = resolveAgentListActivityTime(agent);
        if (queryText.length === 0) {
          return { entry: { agent, project }, matchClass: null, recencyMs };
        }
        const matchClass = agentQueryMatchClass(queryText, agent, project, workspace);
        return matchClass ? { entry: { agent, project }, matchClass, recencyMs } : null;
      }),
    );

    const matched = hydrated.filter((item): item is NonNullable<typeof item> => item !== null);
    matched.sort((left, right) => {
      if (queryText.length > 0 && left.matchClass && right.matchClass) {
        const classDelta = compareMatchClasses(left.matchClass, right.matchClass);
        if (classDelta !== 0) return classDelta;
        if (right.recencyMs !== left.recencyMs) return right.recencyMs - left.recencyMs;
        return left.entry.agent.id.localeCompare(right.entry.agent.id);
      }
      return this.pager.compare(left.entry.agent, right.entry.agent, defaultSort);
    });
    return matched;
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

function scanFilter(filter: ScanAgentsFilter): ScanAgentsFilter {
  return filter.archivedOnly ? { ...filter, includeArchived: true } : filter;
}

/** The part of a filter the database's columns answer. */
function listQuery(filter: ScanAgentsFilter): AgentListQuery {
  let archived: AgentListQuery["archived"] = filter.includeArchived ? "include" : "exclude";
  if (filter.archivedOnly) archived = "only";
  return {
    workspaceId: filter.workspaceId,
    archived,
    labels: filter.labels,
    statuses: filter.statuses,
    excludeSubagents: filter.excludeSubagents,
  };
}

/** Whether a candidate belongs to a listing, which files agents under their workspace. */
function isListed(agent: DirectoryCandidate, filter: ScanAgentsFilter): boolean {
  return agent.workspaceId !== undefined && matchesListingState(agent.listingState, filter);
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
