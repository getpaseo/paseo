import { basename, resolve } from "node:path";
import type pino from "pino";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  compareMatchClasses,
  textFieldsMatchClass,
  type MatchClass,
} from "@getpaseo/protocol/search/text-match";
import type {
  AgentSnapshotPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
} from "./messages.js";
import {
  deriveAgentStateBucket,
  getAgentWaitingOn,
  isAgentBusy,
  isAgentTurnRunning,
  getWorkspaceStateBucketPriority,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import { expandUserPath, isSameOrDescendantPath } from "./path-utils.js";
import { CursorError } from "./pagination/cursor.js";
import { SortablePager } from "./pagination/sortable-pager.js";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";
import {
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  resolveWorkspaceName,
} from "./workspace-registry.js";
import {
  checkoutLiteFromGitSnapshot,
  deriveWorkspaceDisplayName,
} from "./workspace-registry-model.js";
import {
  deriveTerminalActivityStatusBucket,
  type TerminalActivity,
} from "@getpaseo/protocol/terminal-activity";
import type { ProviderSubagentDescriptor } from "./agent/provider-subagents/store.js";

const FETCH_WORKSPACES_SORT_KEYS = [
  "status_priority",
  "activity_at",
  "name",
  "project_id",
] as const;

/**
 * Per-workspace bucket history. Drives the priority-unmasking semantic for
 * `statusEnteredAt`: when the winning bucket changes from a higher-priority
 * mask to a lower-priority bucket, the new entry time is the unmask time
 * (i.e., the moment the higher-priority bucket cleared), not when the
 * underlying agent originally entered the lower-priority bucket. A fresh
 * workspace enters its initial `done` bucket at creation time, even before any
 * agent or terminal contributes activity.
 */
interface WorkspaceBucketHistoryEntry {
  bucket: WorkspaceStateBucket;
  enteredAt: string;
}

interface WorkspaceBucketTimestampEntry {
  bucket: WorkspaceStateBucket;
  changedAtIso: string;
}

interface WorkspaceStatusHolder {
  status: WorkspaceStateBucket;
  hasRunningActivity: boolean;
}

function recordWorkspaceBucket(holder: WorkspaceStatusHolder, bucket: WorkspaceStateBucket): void {
  if (bucket === "running") {
    holder.hasRunningActivity = true;
  }
  if (getWorkspaceStateBucketPriority(bucket) < getWorkspaceStateBucketPriority(holder.status)) {
    holder.status = bucket;
  }
}

type FetchWorkspacesRequestMessage = Extract<
  SessionInboundMessage,
  { type: "fetch_workspaces_request" }
>;
type FetchWorkspacesRequestFilter = NonNullable<FetchWorkspacesRequestMessage["filter"]>;
type FetchWorkspacesRequestSort = NonNullable<FetchWorkspacesRequestMessage["sort"]>[number];
type FetchWorkspacesResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_workspaces_response" }
>["payload"];
type FetchWorkspacesResponseEntry = FetchWorkspacesResponsePayload["entries"][number];
type FetchWorkspacesResponsePageInfo = FetchWorkspacesResponsePayload["pageInfo"];
type WorkspaceProjectDescriptor = FetchWorkspacesResponsePayload["emptyProjects"][number];

export type WorkspaceUpdatesFilter = FetchWorkspacesRequestFilter;

export interface QueryWorkspacesInput {
  query?: string;
  projectId?: string;
  cwd?: string;
  includeBackground?: boolean;
  limit?: number;
}

export interface QueryWorkspacesResult {
  workspaces: WorkspaceDescriptorPayload[];
  totalCount: number;
  hasMore: boolean;
}

export type ProviderSubagentWorkspaceActivity = Pick<
  ProviderSubagentDescriptor,
  "parentAgentId" | "status" | "updatedAt"
>;

export interface WorkspaceDirectoryDeps {
  logger: pino.Logger;
  projectRegistry: {
    list(): Promise<PersistedProjectRecord[]>;
    get(id: string): Promise<PersistedProjectRecord | null>;
  };
  workspaceRegistry: {
    listActive(): Promise<PersistedWorkspaceRecord[]>;
    get(id: string): Promise<PersistedWorkspaceRecord | null>;
    isPublicationDeferred?(workspaceId: string): boolean;
  };
  getArchivingAt(workspaceId: string): string | null;
  listAgentPayloads(workspaceIds?: Iterable<string>): Promise<AgentSnapshotPayload[]>;
  archivedAgentUpdates(
    workspaceIds: readonly string[],
  ): Promise<readonly { workspaceId: string; provider: string; updatedAt: string }[]>;
  workspaceLastUserMessageTimes(
    workspaceIds?: Iterable<string>,
  ): Promise<ReadonlyMap<string, string>>;
  listProviderSubagentActivity(): Promise<ProviderSubagentWorkspaceActivity[]>;
  listTerminalActivityContributions(): Promise<
    Array<{ cwd: string; workspaceId?: string; activity: TerminalActivity | null }>
  >;
  isProviderVisibleToClient(provider: string): boolean;
  resolveWorkspaceName(
    workspace: PersistedWorkspaceRecord,
    options: { includeGitData: boolean },
  ): string;
  resolveWorkspaceBranch?(workspace: PersistedWorkspaceRecord): string | null;
  buildWorkspaceDescriptor(input: {
    workspace: PersistedWorkspaceRecord;
    projectRecord?: PersistedProjectRecord | null;
    includeGitData: boolean;
  }): Promise<WorkspaceDescriptorPayload>;
}

export function summarizeFetchWorkspacesEntries(entries: Iterable<FetchWorkspacesResponseEntry>): {
  count: number;
  projectIds: string[];
  statusCounts: Record<string, number>;
  workspaces: Array<{
    id: string;
    projectId: string | null;
    projectDisplayName: string | null;
    name: string;
    status: FetchWorkspacesResponseEntry["status"];
    workspaceKind: FetchWorkspacesResponseEntry["workspaceKind"];
    activityAt: string | null;
  }>;
} {
  const workspaces = Array.from(entries, (entry) => ({
    id: entry.id,
    projectId: entry.projectId,
    projectDisplayName: entry.projectDisplayName,
    name: entry.name,
    status: entry.status,
    workspaceKind: entry.workspaceKind,
    activityAt: entry.activityAt,
  }));
  const statusCounts = new Map<string, number>();
  for (const workspace of workspaces) {
    statusCounts.set(workspace.status, (statusCounts.get(workspace.status) ?? 0) + 1);
  }

  return {
    count: workspaces.length,
    projectIds: [
      ...new Set(
        workspaces
          .map((workspace) => workspace.projectId)
          .filter((projectId): projectId is string => projectId !== null),
      ),
    ],
    statusCounts: Object.fromEntries(statusCounts),
    workspaces,
  };
}

/**
 * Git facts (branch, diff, dirty, PR) belong to a checkout on disk, not to a
 * workspace identity. Every workspace whose own cwd is that checkout re-derives
 * its git facts from the same folder. This returns the ids of those workspaces
 * so a git change can fan out to all of them. This is git-fact display, NOT
 * ownership: do not use it to decide which workspace owns an arbitrary path.
 */
export function workspaceIdsOnCheckout(
  workspaces: Iterable<PersistedWorkspaceRecord>,
  cwd: string,
): string[] {
  const resolvedCwd = resolve(cwd);
  return Array.from(workspaces)
    .filter((workspace) => !workspace.archivedAt && resolve(workspace.cwd) === resolvedCwd)
    .map((workspace) => workspace.workspaceId);
}

export function workspaceIdsForProjects(
  workspaces: Iterable<PersistedWorkspaceRecord>,
  projectIds: ReadonlySet<string>,
): string[] {
  const workspaceIds = new Set<string>();
  for (const workspace of workspaces) {
    if (workspace.projectId !== null && projectIds.has(workspace.projectId)) {
      workspaceIds.add(workspace.workspaceId);
    }
  }
  return Array.from(workspaceIds);
}

const MATCH_CLASS_CURSOR_ORDER: Record<MatchClass, number> = {
  word: 0,
  "inside-word": 1,
  scattered: 2,
};

interface WorkspaceDiscoveryCursor {
  mode: "workspace_discovery";
  hasQuery: boolean;
  matchClassRank: number | null;
  recencyMs: number;
  id: string;
}

function encodeWorkspaceDiscoveryCursor(input: {
  hasQuery: boolean;
  matchClass: MatchClass | null;
  recencyMs: number;
  id: string;
}): string {
  const payload: WorkspaceDiscoveryCursor = {
    mode: "workspace_discovery",
    hasQuery: input.hasQuery,
    matchClassRank: input.matchClass ? MATCH_CLASS_CURSOR_ORDER[input.matchClass] : null,
    recencyMs: input.recencyMs,
    id: input.id,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeWorkspaceDiscoveryCursor(
  token: string,
  hasQuery: boolean,
): WorkspaceDiscoveryCursor {
  const invalid = new CursorError("Invalid fetch_workspaces cursor");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw invalid;
  }
  if (!parsed || typeof parsed !== "object") {
    throw invalid;
  }
  const candidate = parsed as Partial<WorkspaceDiscoveryCursor>;
  if (
    candidate.mode !== "workspace_discovery" ||
    typeof candidate.hasQuery !== "boolean" ||
    typeof candidate.recencyMs !== "number" ||
    typeof candidate.id !== "string" ||
    (candidate.matchClassRank !== null && typeof candidate.matchClassRank !== "number")
  ) {
    throw invalid;
  }
  if (candidate.hasQuery !== hasQuery) {
    throw new CursorError("fetch_workspaces cursor does not match current sort");
  }
  return candidate as WorkspaceDiscoveryCursor;
}

const workspaceIdCollator = new Intl.Collator();
const compareWorkspaceIdsCollated = workspaceIdCollator.compare;

function compareWorkspaceIds(left: string, right: string): number {
  if (left === right) return 0;
  return compareWorkspaceIdsCollated(left, right);
}

function siftDownMax<T>(
  heap: T[],
  index: number,
  size: number,
  compare: (left: T, right: T) => number,
): void {
  const item = heap[index]!;
  const half = size >>> 1;
  while (index < half) {
    let child = (index << 1) + 1;
    const right = child + 1;
    if (right < size && compare(heap[right]!, heap[child]!) > 0) {
      child = right;
    }
    if (compare(item, heap[child]!) >= 0) {
      break;
    }
    heap[index] = heap[child]!;
    index = child;
  }
  heap[index] = item;
}

class TopKSelector<T> {
  private readonly heap: T[] = [];
  private heapified = false;
  eligibleCount = 0;

  constructor(
    private readonly limit: number,
    private readonly compare: (left: T, right: T) => number,
  ) {}

  add(item: T): void {
    this.eligibleCount += 1;
    if (this.heap.length < this.limit) {
      this.heap.push(item);
      return;
    }
    if (!this.heapified) {
      for (let index = (this.limit >>> 1) - 1; index >= 0; index -= 1) {
        siftDownMax(this.heap, index, this.limit, this.compare);
      }
      this.heapified = true;
    }
    if (this.compare(item, this.heap[0]!) < 0) {
      this.heap[0] = item;
      siftDownMax(this.heap, 0, this.limit, this.compare);
    }
  }

  finish(): T[] {
    return this.heap.sort(this.compare);
  }
}

function selectPagedItems<TSource, TItem>(input: {
  items: readonly TSource[];
  mapItem: (source: TSource) => TItem;
  isEligible?: (item: TItem) => boolean;
  compare: (left: TItem, right: TItem) => number;
  limit: number | undefined;
}): { items: TItem[]; hasMore: boolean } {
  const { items, mapItem, isEligible, compare, limit } = input;
  if (limit !== undefined && limit > 0) {
    const selector = new TopKSelector<TItem>(limit, compare);
    for (const source of items) {
      const candidate = mapItem(source);
      if (isEligible && !isEligible(candidate)) continue;
      selector.add(candidate);
    }
    return { items: selector.finish(), hasMore: selector.eligibleCount > limit };
  }
  if (limit === 0) {
    for (const source of items) {
      const candidate = mapItem(source);
      if (!isEligible || isEligible(candidate)) {
        return { items: [], hasMore: true };
      }
    }
    return { items: [], hasMore: false };
  }
  const eligible: TItem[] = [];
  for (const source of items) {
    const candidate = mapItem(source);
    if (isEligible && !isEligible(candidate)) continue;
    eligible.push(candidate);
  }
  eligible.sort(compare);
  const sliced = limit !== undefined ? eligible.slice(0, limit) : eligible;
  return { items: sliced, hasMore: sliced.length < eligible.length };
}

function isAfterWorkspaceDiscoveryCursor(
  item: {
    matchClass: MatchClass | null;
    recencyMs: number;
    workspace: PersistedWorkspaceRecord;
  },
  cursor: WorkspaceDiscoveryCursor,
): boolean {
  if (cursor.hasQuery) {
    const itemRank = item.matchClass
      ? MATCH_CLASS_CURSOR_ORDER[item.matchClass]
      : Number.MAX_SAFE_INTEGER;
    const cursorRank = cursor.matchClassRank ?? Number.MAX_SAFE_INTEGER;
    if (itemRank !== cursorRank) {
      return itemRank > cursorRank;
    }
  }
  if (item.recencyMs !== cursor.recencyMs) {
    return item.recencyMs < cursor.recencyMs;
  }
  return compareWorkspaceIds(item.workspace.workspaceId, cursor.id) > 0;
}

function normalizeFetchWorkspacesFilter(
  request: FetchWorkspacesRequestMessage,
): FetchWorkspacesRequestFilter | undefined {
  const includeBackground = Boolean(request.includeBackground || request.filter?.includeBackground);
  if (!request.filter && !includeBackground) return undefined;
  return {
    ...request.filter,
    ...(includeBackground ? { includeBackground: true } : {}),
  };
}

function activeWorkspaceRecords(
  workspaces: PersistedWorkspaceRecord[],
  projects: PersistedProjectRecord[],
): PersistedWorkspaceRecord[] {
  const archivedProjects = new Set(
    projects.filter((project) => project.archivedAt).map((project) => project.projectId),
  );
  return workspaces.filter(
    (workspace) =>
      !workspace.archivedAt &&
      (workspace.projectId === null || !archivedProjects.has(workspace.projectId)),
  );
}

const MAX_METADATA_SEARCH_VALUES = 64;

export function extractMetadataSearchFields(
  metadata: Record<string, JsonValue> | undefined,
): string[] {
  if (!metadata) return [];
  const fields: string[] = [];

  const collect = (value: JsonValue, depth: number): void => {
    if (fields.length >= MAX_METADATA_SEARCH_VALUES || value === null) return;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const text = String(value).trim();
      if (text.length > 0) fields.push(text);
      return;
    }
    if (depth >= 2) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (fields.length >= MAX_METADATA_SEARCH_VALUES) break;
        collect(item, depth + 1);
      }
      return;
    }
    for (const child of Object.values(value)) {
      if (fields.length >= MAX_METADATA_SEARCH_VALUES) break;
      collect(child, depth + 1);
    }
  };

  if (metadata.issues !== undefined) {
    collect(metadata.issues, 0);
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (key === "issues") continue;
    if (fields.length >= MAX_METADATA_SEARCH_VALUES) break;
    collect(value, 0);
  }
  return fields;
}

function parseRecencyTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function resolveWorkspaceRecencyMs(
  workspace: { createdAt?: string; updatedAt?: string },
  lastUserMessageAt?: string | null,
): number {
  return Math.max(
    parseRecencyTimestampMs(lastUserMessageAt),
    parseRecencyTimestampMs(workspace.updatedAt),
    parseRecencyTimestampMs(workspace.createdAt),
  );
}

const IS_WIN32 = process.platform === "win32";

function isCleanNormalizedPosixPath(value: string): boolean {
  const len = value.length;
  if (len <= 1 || value.charCodeAt(0) !== 47) return false;
  const last = value.charCodeAt(len - 1);
  if (last === 47 || last <= 32 || last >= 127) return false;
  return !value.includes("//") && !value.includes("/.");
}

export interface PreparedWorkspaceFilter {
  filter: FetchWorkspacesRequestFilter | undefined;
  includeBackground: boolean;
  queryFilter: string;
  projectIdFilter: string;
  expandedFilterCwd: string | null;
  normalizedFilterCwd: string | null;
  normalizedFilterCwdPrefix: string | null;
  matchQuery: ((fields: string[]) => MatchClass | null) | null;
  cwdMatcher?: (filterCwd: string | undefined, candidateCwd: string) => boolean;
}

export function prepareWorkspaceFilter(
  filter: FetchWorkspacesRequestFilter | undefined,
  cwdMatcher?: (filterCwd: string | undefined, candidateCwd: string) => boolean,
): PreparedWorkspaceFilter {
  const queryFilter = filter?.query?.trim() ?? "";
  const projectIdFilter = filter?.projectId?.trim() ?? "";
  const trimmedCwd = filter?.cwd?.trim();
  const expandedFilterCwd = !cwdMatcher && trimmedCwd ? expandUserPath(trimmedCwd) : null;
  const normalizedFilterCwd =
    expandedFilterCwd !== null && !IS_WIN32 ? expandedFilterCwd.replace(/\/$/, "") : null;
  const normalizedFilterCwdPrefix = normalizedFilterCwd !== null ? `${normalizedFilterCwd}/` : null;
  const matchQuery =
    queryFilter.length > 0 ? (fields: string[]) => textFieldsMatchClass(queryFilter, fields) : null;
  return {
    filter,
    includeBackground: filter?.includeBackground === true,
    queryFilter,
    projectIdFilter,
    expandedFilterCwd,
    normalizedFilterCwd,
    normalizedFilterCwdPrefix,
    matchQuery,
    cwdMatcher,
  };
}

function matchesWorkspaceCwd(
  filterCwd: string | undefined,
  candidateCwd: string,
  expandedFilterCwd?: string | null,
  normalizedFilterCwd?: string | null,
  normalizedFilterCwdPrefix?: string | null,
): boolean {
  if (expandedFilterCwd !== undefined) {
    if (expandedFilterCwd === null) return true;
    if (
      typeof normalizedFilterCwd === "string" &&
      typeof normalizedFilterCwdPrefix === "string" &&
      isCleanNormalizedPosixPath(candidateCwd)
    ) {
      return (
        candidateCwd === normalizedFilterCwd || candidateCwd.startsWith(normalizedFilterCwdPrefix)
      );
    }
    return isSameOrDescendantPath(expandedFilterCwd, expandUserPath(candidateCwd));
  }
  const trimmed = filterCwd?.trim();
  if (!trimmed) return true;
  return isSameOrDescendantPath(expandUserPath(trimmed), expandUserPath(candidateCwd));
}

function matchesPreparedWorkspaceFilter(input: {
  id: string;
  projectId: string | null;
  cwd: string;
  background: boolean;
  searchFields: () => string[];
  preparedFilter: PreparedWorkspaceFilter;
  cwdMatcher?: (filterCwd: string | undefined, candidateCwd: string) => boolean;
}): { matched: boolean; matchClass: MatchClass | null } {
  const { id, projectId, cwd, background, searchFields, preparedFilter, cwdMatcher } = input;
  if (background && !preparedFilter.includeBackground && preparedFilter.queryFilter !== id) {
    return { matched: false, matchClass: null };
  }
  if (!preparedFilter.filter) {
    return { matched: true, matchClass: null };
  }
  if (preparedFilter.projectIdFilter.length > 0 && projectId !== preparedFilter.projectIdFilter) {
    return { matched: false, matchClass: null };
  }
  const matcher = cwdMatcher ?? preparedFilter.cwdMatcher;
  if (matcher) {
    if (!matcher(preparedFilter.filter.cwd, cwd)) {
      return { matched: false, matchClass: null };
    }
  } else if (
    !matchesWorkspaceCwd(
      undefined,
      cwd,
      preparedFilter.expandedFilterCwd,
      preparedFilter.normalizedFilterCwd,
      preparedFilter.normalizedFilterCwdPrefix,
    )
  ) {
    return { matched: false, matchClass: null };
  }
  if (preparedFilter.matchQuery !== null) {
    const matchClass = preparedFilter.matchQuery(searchFields());
    return { matched: matchClass !== null, matchClass };
  }
  return { matched: true, matchClass: null };
}

export function matchesWorkspaceFilterFields(input: {
  id: string;
  projectId: string | null;
  cwd: string;
  background: boolean;
  searchFields: () => string[];
  filter: FetchWorkspacesRequestFilter | undefined;
  preparedFilter?: PreparedWorkspaceFilter;
  cwdMatcher?: (filterCwd: string | undefined, candidateCwd: string) => boolean;
}): { matched: boolean; matchClass: MatchClass | null } {
  const { id, projectId, cwd, background, searchFields, filter, preparedFilter, cwdMatcher } =
    input;
  if (preparedFilter) {
    return matchesPreparedWorkspaceFilter({
      id,
      projectId,
      cwd,
      background,
      searchFields,
      preparedFilter,
      cwdMatcher,
    });
  }

  const queryFilter = filter?.query?.trim() ?? "";
  if (background && filter?.includeBackground !== true && queryFilter !== id) {
    return { matched: false, matchClass: null };
  }
  if (!filter) {
    return { matched: true, matchClass: null };
  }

  const projectIdFilter = filter.projectId?.trim();
  if (projectIdFilter && projectIdFilter.length > 0 && projectId !== projectIdFilter) {
    return { matched: false, matchClass: null };
  }

  if (!(cwdMatcher ?? matchesWorkspaceCwd)(filter.cwd, cwd)) {
    return { matched: false, matchClass: null };
  }

  if (queryFilter.length > 0) {
    const matchClass = textFieldsMatchClass(queryFilter, searchFields());
    return { matched: matchClass !== null, matchClass };
  }

  return { matched: true, matchClass: null };
}

export class WorkspaceDirectory {
  /**
   * Per-workspace last-seen winning bucket + entered-at. Persists across
   * `buildDescriptorMap` calls inside the daemon process; reset on cold start.
   * Server-private; never crosses the wire.
   */
  private readonly bucketHistoryByWorkspaceId = new Map<string, WorkspaceBucketHistoryEntry>();

  private readonly pager = new SortablePager<
    WorkspaceDescriptorPayload,
    FetchWorkspacesRequestSort["key"]
  >({
    validKeys: FETCH_WORKSPACES_SORT_KEYS,
    defaultSort: [{ key: "activity_at", direction: "desc" }],
    label: "fetch_workspaces",
    getId: (workspace) => workspace.id,
    getSortValue: (workspace, key) => {
      switch (key) {
        case "status_priority":
          return getWorkspaceStateBucketPriority(workspace.status);
        case "activity_at": {
          if (workspace.activityAt) {
            return Date.parse(workspace.activityAt);
          }
          const recency = resolveWorkspaceRecencyMs(workspace, workspace.lastUserMessageAt);
          return recency > 0 ? recency : null;
        }
        case "name":
          return workspace.name.toLocaleLowerCase();
        case "project_id":
          return (workspace.projectId ?? "").toLocaleLowerCase();
        default:
          throw new Error("unreachable");
      }
    },
  });

  private readonly recordPager = new SortablePager<
    {
      workspace: PersistedWorkspaceRecord;
      status: WorkspaceStateBucket;
      name: string;
      projectIdLower: string;
      recencyMs: number;
    },
    FetchWorkspacesRequestSort["key"]
  >({
    validKeys: FETCH_WORKSPACES_SORT_KEYS,
    defaultSort: [{ key: "activity_at", direction: "desc" }],
    label: "fetch_workspaces",
    getId: (item) => item.workspace.workspaceId,
    getSortValue: (item, key) => {
      switch (key) {
        case "status_priority":
          return getWorkspaceStateBucketPriority(item.status);
        case "activity_at":
          return item.recencyMs > 0 ? item.recencyMs : null;
        case "name":
          return item.name;
        case "project_id":
          return item.projectIdLower;
        default:
          throw new Error("unreachable");
      }
    },
  });

  constructor(private readonly deps: WorkspaceDirectoryDeps) {}

  async buildDescriptorMap(options: {
    includeGitData: boolean;
    workspaceIds?: Iterable<string>;
  }): Promise<Map<string, WorkspaceDescriptorPayload>> {
    const requestedIds = options.workspaceIds ? new Set(options.workspaceIds) : undefined;
    if (requestedIds && requestedIds.size === 0) {
      return new Map();
    }
    const [persistedWorkspaces, persistedProjects] = requestedIds
      ? await this.readRequestedRecords(requestedIds)
      : await Promise.all([
          this.deps.workspaceRegistry.listActive(),
          this.deps.projectRegistry.list(),
        ]);
    const activeWorkspaces = activeWorkspaceRecords(persistedWorkspaces, persistedProjects);
    this.forgetInactiveBucketHistory(
      requestedIds ?? this.bucketHistoryByWorkspaceId.keys(),
      activeWorkspaces,
    );
    const activeRecords = activeWorkspaces.filter(
      (workspace) => !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId),
    );
    return this.buildDescriptorsForRecords({
      activeRecords,
      persistedProjects,
      includeGitData: options.includeGitData,
      requestedIds,
    });
  }

  private async readRequestedRecords(ids: ReadonlySet<string>) {
    const { workspaceRegistry, projectRegistry } = this.deps;
    const workspaces = (
      await Promise.all(Array.from(ids, (id) => workspaceRegistry.get(id)))
    ).filter((record): record is PersistedWorkspaceRecord => record !== null);
    const projectIds = new Set<string>();
    for (const workspace of workspaces) {
      if (workspace.projectId !== null) {
        projectIds.add(workspace.projectId);
      }
    }
    const projects = await Promise.all(Array.from(projectIds, (id) => projectRegistry.get(id)));
    return [
      workspaces,
      projects.filter((record): record is PersistedProjectRecord => record !== null),
    ] as const;
  }

  private async buildDescriptorsForRecords(options: {
    activeRecords: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    includeGitData: boolean;
    requestedIds: Set<string> | undefined;
    prefetchedLastUserMessageTimes?: ReadonlyMap<string, string>;
  }): Promise<Map<string, WorkspaceDescriptorPayload>> {
    const {
      activeRecords,
      persistedProjects,
      includeGitData,
      requestedIds,
      prefetchedLastUserMessageTimes,
    } = options;
    const includedWorkspaces = activeRecords.filter(
      (workspace) => !requestedIds || requestedIds.has(workspace.workspaceId),
    );
    if (includedWorkspaces.length === 0) {
      return new Map();
    }

    const activeWorkspaceIds = new Set(activeRecords.map((workspace) => workspace.workspaceId));
    const [aggregation, lastUserMessageTimes] = await Promise.all([
      this.computeStatusAggregation({
        records: includedWorkspaces,
        activeWorkspaceIds,
      }),
      prefetchedLastUserMessageTimes
        ? Promise.resolve(prefetchedLastUserMessageTimes)
        : this.deps.workspaceLastUserMessageTimes(requestedIds ?? activeWorkspaceIds),
    ]);

    const activeProjects = new Map(
      persistedProjects
        .filter((project) => !project.archivedAt)
        .map((project) => [project.projectId, project] as const),
    );
    const descriptorsByWorkspaceId = new Map<string, WorkspaceDescriptorPayload>();
    const workspaceDescriptors = await Promise.all(
      includedWorkspaces.map((workspace) =>
        this.deps.buildWorkspaceDescriptor({
          workspace,
          projectRecord: workspace.projectId
            ? (activeProjects.get(workspace.projectId) ?? null)
            : null,
          includeGitData,
        }),
      ),
    );
    for (let i = 0; i < includedWorkspaces.length; i += 1) {
      const workspaceId = includedWorkspaces[i].workspaceId;
      descriptorsByWorkspaceId.set(workspaceId, {
        ...workspaceDescriptors[i],
        createdAt: includedWorkspaces[i].createdAt,
        lastUserMessageAt: lastUserMessageTimes.get(workspaceId) ?? null,
        archivingAt: this.deps.getArchivingAt(workspaceId),
      });
    }

    const enteredAtByWorkspaceId = await this.updateBucketHistoryFromAggregation({
      activeRecords: includedWorkspaces,
      statusHolders: aggregation.statusHolders,
      activityEntriesByWorkspaceId: aggregation.activityEntriesByWorkspaceId,
      contributingAgentsByWorkspaceId: aggregation.contributingAgentsByWorkspaceId,
      nowIso: new Date().toISOString(),
    });
    for (const [workspaceId, descriptor] of descriptorsByWorkspaceId) {
      descriptor.status = aggregation.statusHolders.get(workspaceId)?.status ?? "done";
      descriptor.statusEnteredAt = enteredAtByWorkspaceId.get(workspaceId) ?? null;
      const contributingAgents = aggregation.contributingAgentsByWorkspaceId.get(workspaceId) ?? [];
      descriptor.waitingOn = contributingAgents.reduce(
        (total, agent) => total + getAgentWaitingOn(agent),
        0,
      );
      descriptor.heartbeatCount = contributingAgents.reduce(
        (total, agent) => total + (agent.backgroundWork?.heartbeatCount ?? 0),
        0,
      );
    }

    return descriptorsByWorkspaceId;
  }

  private async computeStatusAggregation(input: {
    records: readonly Pick<PersistedWorkspaceRecord, "workspaceId">[];
    activeWorkspaceIds: ReadonlySet<string>;
  }): Promise<{
    statusHolders: Map<string, WorkspaceStatusHolder>;
    activityEntriesByWorkspaceId: Map<string, WorkspaceBucketTimestampEntry[]>;
    contributingAgentsByWorkspaceId: Map<string, AgentSnapshotPayload[]>;
  }> {
    const requestedIds = new Set(input.records.map((workspace) => workspace.workspaceId));
    const [agents, providerSubagentActivity, terminalContributions] = await Promise.all([
      this.deps.listAgentPayloads(requestedIds),
      this.deps.listProviderSubagentActivity(),
      this.deps.listTerminalActivityContributions(),
    ]);

    // Background agents report to their creator; they never move the workspace's status.
    const activeAgents = agents.filter(
      (agent) =>
        !agent.archivedAt &&
        !agent.background &&
        this.deps.isProviderVisibleToClient(agent.provider),
    );
    const activeAgentsById = new Map(activeAgents.map((agent) => [agent.id, agent] as const));
    const resolveRoot = createWorkspaceRootResolver((id) => activeAgentsById.get(id));
    const statusHolders = new Map<string, WorkspaceStatusHolder>(
      input.records.map((workspace) => [
        workspace.workspaceId,
        { status: "done", hasRunningActivity: false },
      ]),
    );
    this.applyAgentBucketContributions({
      activeAgents,
      resolveRoot,
      descriptorsByWorkspaceId: statusHolders,
    });
    const activityEntriesByWorkspaceId = this.applyTerminalContributions(
      terminalContributions,
      statusHolders,
    );
    this.applyProviderSubagentContributions({
      activeAgentsById,
      resolveRoot,
      providerSubagentActivity,
      descriptorsByWorkspaceId: statusHolders,
      activityEntriesByWorkspaceId,
    });
    return {
      statusHolders,
      activityEntriesByWorkspaceId,
      contributingAgentsByWorkspaceId: groupAgentsByWorkspaceId(
        activeAgents,
        input.activeWorkspaceIds,
      ),
    };
  }

  /** Bucket history covers active workspaces; an archived or removed one starts over. */
  private forgetInactiveBucketHistory(
    workspaceIds: Iterable<string>,
    activeWorkspaces: readonly PersistedWorkspaceRecord[],
  ): void {
    const activeIds = new Set(activeWorkspaces.map((workspace) => workspace.workspaceId));
    for (const workspaceId of workspaceIds) {
      if (!activeIds.has(workspaceId)) {
        this.bucketHistoryByWorkspaceId.delete(workspaceId);
      }
    }
  }

  private async updateBucketHistoryFromAggregation(input: {
    activeRecords: PersistedWorkspaceRecord[];
    statusHolders: ReadonlyMap<string, { status: WorkspaceStateBucket }>;
    activityEntriesByWorkspaceId: ReadonlyMap<string, WorkspaceBucketTimestampEntry[]>;
    contributingAgentsByWorkspaceId: ReadonlyMap<string, AgentSnapshotPayload[]>;
    nowIso: string;
  }): Promise<Map<string, string | null>> {
    // Only a fresh session with no current activity needs archived history.
    const emptyIds = input.activeRecords
      .map((w) => w.workspaceId)
      .filter(
        (id) =>
          !this.bucketHistoryByWorkspaceId.has(id) &&
          !input.contributingAgentsByWorkspaceId.get(id)?.length &&
          !input.activityEntriesByWorkspaceId.get(id)?.length,
      );
    const archivedUpdates = new Map<string, string>();
    if (emptyIds.length) {
      for (const { workspaceId, provider, updatedAt } of await this.deps.archivedAgentUpdates(
        emptyIds,
      )) {
        if (!this.deps.isProviderVisibleToClient(provider)) continue;
        const latest = maxValidIsoTimestamp(archivedUpdates.get(workspaceId) ?? null, updatedAt);
        if (latest) archivedUpdates.set(workspaceId, latest);
      }
    }
    const enteredAtByWorkspaceId = new Map<string, string | null>();
    for (const workspace of input.activeRecords) {
      const workspaceId = workspace.workspaceId;
      const winningBucket = input.statusHolders.get(workspaceId)?.status ?? "done";
      const result = this.resolveStatusEnteredAt({
        workspaceId,
        winningBucket,
        contributingAgents: input.contributingAgentsByWorkspaceId.get(workspaceId) ?? [],
        activityEntries: input.activityEntriesByWorkspaceId.get(workspaceId) ?? [],
        previous: this.bucketHistoryByWorkspaceId.get(workspaceId) ?? null,
        initialDoneAt: archivedUpdates.get(workspaceId) ?? workspace.createdAt ?? null,
        nowIso: input.nowIso,
      });
      enteredAtByWorkspaceId.set(workspaceId, result.statusEnteredAt);
      if (result.recordUpdate) {
        this.bucketHistoryByWorkspaceId.set(workspaceId, result.recordUpdate);
      } else if (result.recordDelete) {
        this.bucketHistoryByWorkspaceId.delete(workspaceId);
      }
    }
    return enteredAtByWorkspaceId;
  }

  private applyProviderSubagentContributions(params: {
    activeAgentsById: ReadonlyMap<string, AgentSnapshotPayload>;
    resolveRoot: (agent: AgentSnapshotPayload) => AgentSnapshotPayload | null;
    providerSubagentActivity: ProviderSubagentWorkspaceActivity[];
    descriptorsByWorkspaceId: Map<string, WorkspaceStatusHolder>;
    activityEntriesByWorkspaceId: Map<string, WorkspaceBucketTimestampEntry[]>;
  }): void {
    const {
      activeAgentsById,
      resolveRoot,
      providerSubagentActivity,
      descriptorsByWorkspaceId,
      activityEntriesByWorkspaceId,
    } = params;

    for (const subagent of providerSubagentActivity) {
      if (subagent.status !== "running") {
        continue;
      }
      const parent = activeAgentsById.get(subagent.parentAgentId);
      if (!parent) {
        continue;
      }
      const workspaceAgent = resolveRoot(parent);
      const workspaceId = workspaceAgent?.workspaceId;
      if (!workspaceId) {
        continue;
      }
      const descriptor = descriptorsByWorkspaceId.get(workspaceId);
      if (!descriptor) {
        continue;
      }
      recordWorkspaceBucket(descriptor, "running");
      const entries = activityEntriesByWorkspaceId.get(workspaceId) ?? [];
      entries.push({ bucket: "running", changedAtIso: subagent.updatedAt });
      activityEntriesByWorkspaceId.set(workspaceId, entries);
    }
  }

  // Aggregate each agent's state bucket into its owning workspace descriptor,
  // keeping the highest-priority bucket. A record's owner IS its `workspaceId`;
  // status never fans out to same-cwd siblings. A subagent in another workspace
  // is a root for that workspace. Same-workspace descendants contribute only
  // running (a turn) or waiting (background work) to the nearest ancestor in that workspace.
  private applyAgentBucketContributions(params: {
    activeAgents: AgentSnapshotPayload[];
    resolveRoot: (agent: AgentSnapshotPayload) => AgentSnapshotPayload | null;
    descriptorsByWorkspaceId: Map<string, WorkspaceStatusHolder>;
  }): void {
    const { activeAgents, resolveRoot, descriptorsByWorkspaceId } = params;

    for (const agent of activeAgents) {
      const workspaceAgent = resolveRoot(agent);
      if (!workspaceAgent) {
        continue;
      }
      const isWorkspaceRoot = workspaceAgent.id === agent.id;
      if (!isWorkspaceRoot && !isAgentBusy(agent)) {
        continue;
      }
      const bucket = isWorkspaceRoot
        ? deriveAgentStateBucket({
            status: agent.status,
            pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
            requiresAttention: agent.requiresAttention,
            attentionReason: agent.attentionReason ?? null,
            backgroundWork: agent.backgroundWork,
            waitingOn: agent.waitingOn,
          })
        : descendantBucket(agent);

      const workspaceId = workspaceAgent.workspaceId;
      if (!workspaceId) {
        continue;
      }
      const existing = descriptorsByWorkspaceId.get(workspaceId);
      if (!existing) {
        continue;
      }
      recordWorkspaceBucket(existing, bucket);
    }
  }

  // Apply working terminal contributions to descriptor statuses and seed the
  // activity timestamp entries used by `resolveStatusEnteredAt`.
  // A terminal contributes only to the workspace it carries; same-cwd siblings
  // are untouched.
  private applyTerminalContributions(
    terminalContributions: Array<{
      cwd: string;
      workspaceId?: string;
      activity: TerminalActivity | null;
    }>,
    descriptorsByWorkspaceId: Map<string, WorkspaceStatusHolder>,
  ): Map<string, WorkspaceBucketTimestampEntry[]> {
    const activityEntriesByWorkspaceId = new Map<string, WorkspaceBucketTimestampEntry[]>();
    for (const { workspaceId, activity } of terminalContributions) {
      if (!activity || !workspaceId) {
        continue;
      }
      const bucket = deriveTerminalActivityStatusBucket(activity);
      if (!bucket) continue;
      const existing = descriptorsByWorkspaceId.get(workspaceId);
      if (!existing) {
        continue;
      }
      recordWorkspaceBucket(existing, bucket);
      const entries = activityEntriesByWorkspaceId.get(workspaceId) ?? [];
      entries.push({ bucket, changedAtIso: new Date(activity.changedAt).toISOString() });
      activityEntriesByWorkspaceId.set(workspaceId, entries);
    }
    return activityEntriesByWorkspaceId;
  }

  // Aggregate the workspace-level `statusEnteredAt` from its activity sources.
  // Aggregate semantics:
  //   - winning bucket = highest-priority across contributing activity;
  //   - entry time = best-effort timestamp from sources in the winning bucket;
  //   - priority unmasking: when the winning bucket transitions (e.g. a
  //     higher-priority bucket cleared), the new entry time is "now";
  //   - same-bucket emits reuse the previous entered-at;
  //   - empty workspaces that never had contributing activity use
  //     their workspace creation time as their initial `done` entry time.
  //   - when archived agents leave a previously active workspace empty, keep
  //     the previous done timestamp or stamp the transition to done now.
  private resolveStatusEnteredAt(params: {
    workspaceId: string;
    winningBucket: WorkspaceStateBucket;
    contributingAgents: AgentSnapshotPayload[];
    activityEntries: WorkspaceBucketTimestampEntry[];
    previous: WorkspaceBucketHistoryEntry | null;
    initialDoneAt: string | null;
    nowIso: string;
  }): {
    statusEnteredAt: string | null;
    recordUpdate?: WorkspaceBucketHistoryEntry;
    recordDelete?: true;
  } {
    const { winningBucket, contributingAgents, activityEntries, previous, initialDoneAt, nowIso } =
      params;

    if (contributingAgents.length === 0 && activityEntries.length === 0) {
      if (!previous) {
        if (!initialDoneAt) {
          return { statusEnteredAt: null };
        }

        return {
          statusEnteredAt: initialDoneAt,
          recordUpdate: { bucket: "done", enteredAt: initialDoneAt },
        };
      }

      const enteredAt = previous.bucket === "done" ? previous.enteredAt : nowIso;
      return {
        statusEnteredAt: enteredAt,
        recordUpdate: { bucket: "done", enteredAt },
      };
    }

    if (!previous) {
      const newestInWinningBucket = this.findNewestTimestampInBucket(
        contributingAgents,
        activityEntries,
        winningBucket,
      );
      const enteredAt = newestInWinningBucket ?? nowIso;
      return {
        statusEnteredAt: enteredAt,
        recordUpdate: { bucket: winningBucket, enteredAt },
      };
    }

    if (previous.bucket !== winningBucket) {
      return {
        statusEnteredAt: nowIso,
        recordUpdate: { bucket: winningBucket, enteredAt: nowIso },
      };
    }

    return {
      statusEnteredAt: previous.enteredAt,
      recordUpdate: previous,
    };
  }

  // Best-effort newest timestamp across contributing agents and other activity
  // whose bucket matches `winningBucket`. For agents, uses:
  //   - `attentionTimestamp` when attention is set (covers attention/failed)
  //   - `updatedAt` as a general fallback for any bucket
  // Returns `null` if no matching contributor has a parseable timestamp.
  private findNewestTimestampInBucket(
    contributingAgents: AgentSnapshotPayload[],
    activityEntries: WorkspaceBucketTimestampEntry[],
    winningBucket: WorkspaceStateBucket,
  ): string | null {
    const agentTimestamps = contributingAgents
      .filter((agent) => {
        const derived = deriveAgentStateBucket({
          status: agent.status,
          pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
          requiresAttention: agent.requiresAttention,
          attentionReason: agent.attentionReason ?? null,
          backgroundWork: agent.backgroundWork,
          waitingOn: agent.waitingOn,
        });
        return derived === winningBucket;
      })
      .map((agent) => {
        // Prefer attentionTimestamp when the agent has attention set — this is
        // the most accurate "entered current status" signal.
        if (agent.attentionTimestamp) {
          return agent.attentionTimestamp;
        }
        // Fall back to updatedAt as a general proxy for recent activity.
        return agent.updatedAt;
      })
      .filter((value): value is string => typeof value === "string" && value.length > 0);

    const activityTimestamps = activityEntries
      .filter((entry) => entry.bucket === winningBucket)
      .map((entry) => entry.changedAtIso);

    const candidates = [...agentTimestamps, ...activityTimestamps].sort();
    return candidates.at(-1) ?? null;
  }

  // Project parents that have no active workspaces. The wire field is the
  // sidebar projection bucket for projects whose workspace list is currently
  // empty; it is not a separate domain record.
  async listEmptyProjects(options?: {
    includeBackground?: boolean;
  }): Promise<WorkspaceProjectDescriptor[]> {
    const [persistedWorkspaces, persistedProjects] = await Promise.all([
      this.deps.workspaceRegistry.listActive(),
      this.deps.projectRegistry.list(),
    ]);
    return this.emptyProjectsFromRecords(persistedWorkspaces, persistedProjects, options);
  }

  private emptyProjectsFromRecords(
    persistedWorkspaces: PersistedWorkspaceRecord[],
    persistedProjects: PersistedProjectRecord[],
    options?: { includeBackground?: boolean },
  ): WorkspaceProjectDescriptor[] {
    // A project whose only workspaces are hidden reads as empty to that caller.
    const projectIdsWithActiveWorkspaces = new Set(
      persistedWorkspaces
        .filter(
          (workspace) =>
            !workspace.archivedAt &&
            workspace.projectId !== null &&
            !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId) &&
            (options?.includeBackground === true || !workspace.background),
        )
        .map((workspace) => workspace.projectId as string),
    );
    return persistedProjects
      .filter(
        (project) => !project.archivedAt && !projectIdsWithActiveWorkspaces.has(project.projectId),
      )
      .map((project) => ({
        projectId: project.projectId,
        projectKey: project.projectKey ?? undefined,
        projectDisplayName: resolveProjectDisplayName(project),
        projectCustomName: project.customName ?? null,
        projectCustomIconRevision: project.customIconRevision ?? null,
        projectRootPath: project.rootPath,
        projectKind: project.kind,
      }));
  }

  async listObservationTargets(): Promise<WorkspaceObservationTarget[]> {
    const [workspaces, projects] = await Promise.all([
      this.deps.workspaceRegistry.listActive(),
      this.deps.projectRegistry.list(),
    ]);
    return activeWorkspaceRecords(workspaces, projects)
      .filter(
        (workspace) => !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId),
      )
      .sort(compareWorkspaceObservationPriority)
      .map((workspace) => ({
        id: workspace.workspaceId,
        workspaceDirectory: workspace.cwd,
        workspaceKind: workspace.kind,
        background: workspace.background === true,
        pinnedAt: workspace.pinnedAt ?? null,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      }));
  }

  async listObservationStatusByWorkspaceId(
    workspaceIds: ReadonlySet<string>,
  ): Promise<Map<string, WorkspaceObservationStatusSnapshot>> {
    if (workspaceIds.size === 0) {
      return new Map();
    }
    const records = Array.from(workspaceIds, (workspaceId) => ({
      workspaceId,
    }));
    const { statusHolders, activityEntriesByWorkspaceId, contributingAgentsByWorkspaceId } =
      await this.computeStatusAggregation({
        records,
        activeWorkspaceIds: workspaceIds,
      });

    const result = new Map<string, WorkspaceObservationStatusSnapshot>();
    for (const workspaceId of workspaceIds) {
      const holder = statusHolders.get(workspaceId);
      const status = holder ? holder.status : "done";
      const hasRunningActivity = holder ? holder.hasRunningActivity : false;
      let activityAt: string | null = null;
      for (const entry of activityEntriesByWorkspaceId.get(workspaceId) ?? []) {
        activityAt = maxValidIsoTimestamp(activityAt, entry.changedAtIso);
      }
      let updatedAt: string | null = null;
      let lastUserMessageAt: string | null = null;
      for (const agent of contributingAgentsByWorkspaceId.get(workspaceId) ?? []) {
        updatedAt = maxValidIsoTimestamp(updatedAt, agent.updatedAt);
        lastUserMessageAt = maxValidIsoTimestamp(lastUserMessageAt, agent.lastUserMessageAt);
      }
      result.set(workspaceId, {
        status,
        hasRunningActivity,
        activityAt,
        updatedAt,
        lastUserMessageAt,
      });
    }
    return result;
  }

  // Every active workspace, background ones included. Callers that answer a
  // listing go through matchesFilter so background workspaces stay opt-in.
  async listDescriptors(): Promise<WorkspaceDescriptorPayload[]> {
    return Array.from(
      (
        await this.buildDescriptorMap({
          includeGitData: true,
        })
      ).values(),
    );
  }

  private evaluateRecordFilter(input: {
    workspace: PersistedWorkspaceRecord;
    project: PersistedProjectRecord | undefined;
    filter: FetchWorkspacesRequestFilter | undefined;
    preparedFilter?: PreparedWorkspaceFilter;
  }): { matched: boolean; matchClass: MatchClass | null } {
    const { workspace, project, filter, preparedFilter } = input;
    return matchesWorkspaceFilterFields({
      id: workspace.workspaceId,
      projectId: workspace.projectId,
      cwd: workspace.cwd,
      background: workspace.background === true,
      searchFields: () => [
        this.deps.resolveWorkspaceName(workspace, { includeGitData: true }),
        workspace.title ?? "",
        this.deps.resolveWorkspaceBranch?.(workspace) ?? workspace.branch ?? "",
        project ? resolveProjectDisplayName(project) : "",
        workspace.projectId ?? "",
        workspace.cwd,
        workspace.workspaceId,
        ...(workspace.labels ?? []),
        ...extractMetadataSearchFields(workspace.metadata),
      ],
      filter,
      preparedFilter,
    });
  }

  matchesFilter(input: {
    workspace: WorkspaceDescriptorPayload;
    filter: FetchWorkspacesRequestFilter | undefined;
  }): boolean {
    const { workspace, filter } = input;
    return matchesWorkspaceFilterFields({
      id: workspace.id,
      projectId: workspace.projectId,
      cwd: workspace.workspaceDirectory ?? workspace.projectRootPath ?? "",
      background: workspace.background === true,
      searchFields: () => [
        workspace.name,
        workspace.title ?? "",
        workspace.gitRuntime?.currentBranch ?? workspace.branch ?? "",
        workspace.projectDisplayName ?? "",
        workspace.projectId ?? "",
        workspace.workspaceDirectory ?? workspace.projectRootPath ?? "",
        workspace.id,
        ...(workspace.labels ?? []),
        ...extractMetadataSearchFields(workspace.metadata),
      ],
      filter,
    }).matched;
  }

  async getWorkspace(workspaceId: string): Promise<WorkspaceDescriptorPayload | null> {
    const map = await this.buildDescriptorMap({
      includeGitData: true,
      workspaceIds: [workspaceId],
    });
    return map.get(workspaceId) ?? null;
  }

  async queryWorkspaces(input: QueryWorkspacesInput = {}): Promise<QueryWorkspacesResult> {
    const [persistedWorkspaces, persistedProjects] = await Promise.all([
      this.deps.workspaceRegistry.listActive(),
      this.deps.projectRegistry.list(),
    ]);
    this.forgetInactiveBucketHistory(
      this.bucketHistoryByWorkspaceId.keys(),
      activeWorkspaceRecords(persistedWorkspaces, persistedProjects),
    );
    const page = await this.queryFromLoadedRecords({
      persistedWorkspaces,
      persistedProjects,
      filter: {
        query: input.query,
        projectId: input.projectId,
        cwd: input.cwd,
        includeBackground: input.includeBackground,
      },
      limit: input.limit,
    });
    return {
      workspaces: page.entries,
      totalCount: page.totalCount,
      hasMore: page.hasMore,
    };
  }

  private async queryFromLoadedRecords(input: {
    persistedWorkspaces: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    filter: FetchWorkspacesRequestFilter | undefined;
    includeProjectless?: boolean;
    limit: number | undefined;
    cursorToken?: string;
  }): Promise<{
    entries: WorkspaceDescriptorPayload[];
    totalCount: number;
    hasMore: boolean;
    nextCursor: string | null;
    listedCount: number;
  }> {
    const {
      persistedWorkspaces,
      persistedProjects,
      filter,
      includeProjectless = true,
      limit,
      cursorToken,
    } = input;
    const hasQuery = Boolean(filter?.query?.trim());
    const decodedCursor = cursorToken
      ? decodeWorkspaceDiscoveryCursor(cursorToken, hasQuery)
      : null;

    const activeRecords = activeWorkspaceRecords(persistedWorkspaces, persistedProjects).filter(
      (workspace) =>
        !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId) &&
        (includeProjectless || workspace.projectId !== null),
    );
    const activeProjectsById = new Map(
      persistedProjects
        .filter((project) => !project.archivedAt)
        .map((project) => [project.projectId, project] as const),
    );

    const preparedFilter = prepareWorkspaceFilter(filter);
    const matched: Array<{ workspace: PersistedWorkspaceRecord; matchClass: MatchClass | null }> =
      [];
    for (const workspace of activeRecords) {
      const evaluation = this.evaluateRecordFilter({
        workspace,
        project: workspace.projectId ? activeProjectsById.get(workspace.projectId) : undefined,
        filter,
        preparedFilter,
      });
      if (evaluation.matched) {
        matched.push({ workspace, matchClass: evaluation.matchClass });
      }
    }

    const totalCount = matched.length;
    if (totalCount === 0) {
      return {
        entries: [],
        totalCount: 0,
        hasMore: false,
        nextCursor: null,
        listedCount: activeRecords.length,
      };
    }

    const lastUserMessageTimes = await this.deps.workspaceLastUserMessageTimes(
      matched.map((entry) => entry.workspace.workspaceId),
    );
    interface RankedWorkspace {
      workspace: PersistedWorkspaceRecord;
      matchClass: MatchClass | null;
      recencyMs: number;
    }
    const compareRanked = (left: RankedWorkspace, right: RankedWorkspace): number => {
      if (hasQuery && left.matchClass && right.matchClass) {
        const classDelta = compareMatchClasses(left.matchClass, right.matchClass);
        if (classDelta !== 0) return classDelta;
      }
      if (right.recencyMs !== left.recencyMs) {
        return right.recencyMs - left.recencyMs;
      }
      return compareWorkspaceIds(left.workspace.workspaceId, right.workspace.workspaceId);
    };

    const { items: sliced, hasMore } = selectPagedItems({
      items: matched,
      mapItem: (entry): RankedWorkspace => ({
        workspace: entry.workspace,
        matchClass: entry.matchClass,
        recencyMs: resolveWorkspaceRecencyMs(
          entry.workspace,
          lastUserMessageTimes.get(entry.workspace.workspaceId),
        ),
      }),
      isEligible: decodedCursor
        ? (candidate) => isAfterWorkspaceDiscoveryCursor(candidate, decodedCursor)
        : undefined,
      compare: compareRanked,
      limit,
    });

    const lastSelected = sliced.at(-1);
    const nextCursor =
      hasMore && lastSelected
        ? encodeWorkspaceDiscoveryCursor({
            hasQuery,
            matchClass: lastSelected.matchClass,
            recencyMs: lastSelected.recencyMs,
            id: lastSelected.workspace.workspaceId,
          })
        : null;
    const slicedRecords = sliced.map((entry) => entry.workspace);
    const slicedIds = new Set(slicedRecords.map((workspace) => workspace.workspaceId));
    const descriptorMap = await this.buildDescriptorsForRecords({
      activeRecords: slicedRecords,
      persistedProjects,
      includeGitData: true,
      requestedIds: slicedIds,
      prefetchedLastUserMessageTimes: lastUserMessageTimes,
    });
    const entries = slicedRecords
      .map((workspace) => descriptorMap.get(workspace.workspaceId))
      .filter((descriptor): descriptor is WorkspaceDescriptorPayload => descriptor !== undefined);

    return {
      entries,
      totalCount,
      hasMore,
      nextCursor,
      listedCount: activeRecords.length,
    };
  }

  async listFetchEntries(
    request: FetchWorkspacesRequestMessage,
    options?: { includeProjectless?: boolean },
  ): Promise<{
    entries: FetchWorkspacesResponseEntry[];
    emptyProjects: WorkspaceProjectDescriptor[];
    pageInfo: FetchWorkspacesResponsePageInfo;
  }> {
    const includeProjectless = options?.includeProjectless ?? true;
    const filter = normalizeFetchWorkspacesFilter(request);
    const sort = this.pager.normalizeSort(request.sort);
    const [persistedWorkspaces, persistedProjects] = await Promise.all([
      this.deps.workspaceRegistry.listActive(),
      this.deps.projectRegistry.list(),
    ]);
    this.forgetInactiveBucketHistory(
      this.bucketHistoryByWorkspaceId.keys(),
      activeWorkspaceRecords(persistedWorkspaces, persistedProjects),
    );
    const limit = request.page?.limit ?? 200;
    const cursorToken = request.page?.cursor;
    const emptyProjects = this.resolveFetchEmptyProjects({
      persistedWorkspaces,
      persistedProjects,
      filter,
      cursorToken,
    });

    if (!request.sort?.length) {
      const result = await this.queryFromLoadedRecords({
        persistedWorkspaces,
        persistedProjects,
        filter,
        includeProjectless,
        limit,
        cursorToken,
      });
      this.logFetchEntries({
        request,
        sort,
        listedCount: result.listedCount,
        filteredCount: result.totalCount,
        returnedCount: result.entries.length,
        hasMore: result.hasMore,
        nextCursor: result.nextCursor,
      });
      return {
        entries: result.entries,
        emptyProjects,
        pageInfo: {
          nextCursor: result.nextCursor,
          prevCursor: cursorToken ?? null,
          hasMore: result.hasMore,
          totalCount: result.totalCount,
        },
      };
    }

    const sorted = await this.listSortedFetchEntries({
      persistedWorkspaces,
      persistedProjects,
      filter,
      includeProjectless,
      sort,
      limit,
      cursorToken,
    });
    this.logFetchEntries({
      request,
      sort,
      listedCount: sorted.listedCount,
      filteredCount: sorted.totalCount,
      returnedCount: sorted.entries.length,
      hasMore: sorted.hasMore,
      nextCursor: sorted.nextCursor,
    });
    return {
      entries: sorted.entries,
      emptyProjects,
      pageInfo: {
        nextCursor: sorted.nextCursor,
        prevCursor: cursorToken ?? null,
        hasMore: sorted.hasMore,
        totalCount: sorted.totalCount,
      },
    };
  }

  private resolveFetchEmptyProjects(input: {
    persistedWorkspaces: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    filter: FetchWorkspacesRequestFilter | undefined;
    cursorToken: string | undefined;
  }): WorkspaceProjectDescriptor[] {
    if (input.cursorToken) return [];
    const projectIdFilter = input.filter?.projectId?.trim();
    return this.emptyProjectsFromRecords(input.persistedWorkspaces, input.persistedProjects, {
      includeBackground: input.filter?.includeBackground,
    }).filter((project) => !projectIdFilter || project.projectId === projectIdFilter);
  }

  private async listSortedFetchEntries(input: {
    persistedWorkspaces: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    filter: FetchWorkspacesRequestFilter | undefined;
    includeProjectless?: boolean;
    sort: ReturnType<WorkspaceDirectory["pager"]["normalizeSort"]>;
    limit: number;
    cursorToken: string | undefined;
  }): Promise<{
    entries: WorkspaceDescriptorPayload[];
    totalCount: number;
    listedCount: number;
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const {
      persistedWorkspaces,
      persistedProjects,
      filter,
      includeProjectless = true,
      sort,
      limit,
      cursorToken,
    } = input;
    const activeRecords = activeWorkspaceRecords(persistedWorkspaces, persistedProjects).filter(
      (workspace) =>
        !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId) &&
        (includeProjectless || workspace.projectId !== null),
    );
    const activeProjectsById = new Map(
      persistedProjects
        .filter((project) => !project.archivedAt)
        .map((project) => [project.projectId, project] as const),
    );
    const preparedFilter = prepareWorkspaceFilter(filter);
    const candidateRecords = activeRecords.filter(
      (workspace) =>
        this.evaluateRecordFilter({
          workspace,
          project: workspace.projectId ? activeProjectsById.get(workspace.projectId) : undefined,
          filter,
          preparedFilter,
        }).matched,
    );
    const totalCount = candidateRecords.length;
    const decodedCursor = cursorToken ? this.pager.decode(cursorToken, sort) : null;
    const page = await this.listSortedRecordsPage({
      candidateRecords,
      persistedProjects,
      sort,
      limit,
      decodedCursor,
    });
    return {
      ...page,
      totalCount,
      listedCount: activeRecords.length,
    };
  }

  private async resolveCandidateStatusBuckets(
    candidateRecords: PersistedWorkspaceRecord[],
  ): Promise<Map<string, WorkspaceStateBucket>> {
    const { statusHolders } = await this.computeStatusAggregation({
      records: candidateRecords,
      activeWorkspaceIds: new Set(candidateRecords.map((workspace) => workspace.workspaceId)),
    });
    return new Map(
      Array.from(statusHolders, ([workspaceId, entry]) => [workspaceId, entry.status]),
    );
  }

  private async listSortedRecordsPage(input: {
    candidateRecords: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    sort: ReturnType<WorkspaceDirectory["pager"]["normalizeSort"]>;
    limit: number;
    decodedCursor: ReturnType<WorkspaceDirectory["pager"]["decode"]> | null;
  }): Promise<{
    entries: WorkspaceDescriptorPayload[];
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const { candidateRecords, persistedProjects, sort, limit, decodedCursor } = input;
    if (candidateRecords.length === 0) {
      return { entries: [], hasMore: false, nextCursor: null };
    }

    const needsActivity = sort.some((spec) => spec.key === "activity_at");
    const needsStatus = sort.some((spec) => spec.key === "status_priority");
    const needsName = sort.some((spec) => spec.key === "name");
    const needsProjectId = sort.some((spec) => spec.key === "project_id");
    const [lastUserMessageTimes, statusByWorkspaceId] = await Promise.all([
      needsActivity
        ? this.deps.workspaceLastUserMessageTimes(
            candidateRecords.map((workspace) => workspace.workspaceId),
          )
        : Promise.resolve(undefined),
      needsStatus
        ? this.resolveCandidateStatusBuckets(candidateRecords)
        : Promise.resolve(new Map<string, WorkspaceStateBucket>()),
    ]);

    interface SortableRecordItem {
      workspace: PersistedWorkspaceRecord;
      status: WorkspaceStateBucket;
      name: string;
      projectIdLower: string;
      recencyMs: number;
    }
    const { items: pagedItems, hasMore } = selectPagedItems({
      items: candidateRecords,
      mapItem: (workspace): SortableRecordItem => ({
        workspace,
        status: statusByWorkspaceId.get(workspace.workspaceId) ?? ("done" as WorkspaceStateBucket),
        name: needsName
          ? this.deps.resolveWorkspaceName(workspace, { includeGitData: true }).toLocaleLowerCase()
          : "",
        projectIdLower: needsProjectId ? (workspace.projectId ?? "").toLocaleLowerCase() : "",
        recencyMs: lastUserMessageTimes
          ? resolveWorkspaceRecencyMs(workspace, lastUserMessageTimes.get(workspace.workspaceId))
          : 0,
      }),
      isEligible: decodedCursor
        ? (item) => this.recordPager.compareWithCursor(item, decodedCursor, sort) > 0
        : undefined,
      compare: (left, right) => this.recordPager.compare(left, right, sort),
      limit,
    });

    const nextCursor =
      hasMore && pagedItems.length > 0
        ? this.recordPager.encode(pagedItems[pagedItems.length - 1], sort)
        : null;
    const pagedRecords = pagedItems.map((item) => item.workspace);
    const descriptorMap = await this.buildDescriptorsForRecords({
      activeRecords: pagedRecords,
      persistedProjects,
      includeGitData: true,
      requestedIds: new Set(pagedRecords.map((workspace) => workspace.workspaceId)),
      prefetchedLastUserMessageTimes: lastUserMessageTimes,
    });
    const entries = pagedRecords
      .map((workspace) => descriptorMap.get(workspace.workspaceId))
      .filter((descriptor): descriptor is WorkspaceDescriptorPayload => descriptor !== undefined);
    return { entries, hasMore, nextCursor };
  }

  private logFetchEntries(input: {
    request: FetchWorkspacesRequestMessage;
    sort: ReturnType<WorkspaceDirectory["pager"]["normalizeSort"]>;
    listedCount: number;
    filteredCount: number;
    returnedCount: number;
    hasMore: boolean;
    nextCursor: string | null;
  }): void {
    this.deps.logger.debug(
      {
        requestId: input.request.requestId,
        filter: input.request.filter ?? null,
        sort: input.sort,
        page: input.request.page ?? null,
        listedCount: input.listedCount,
        filteredCount: input.filteredCount,
        returnedCount: input.returnedCount,
        hasMore: input.hasMore,
        nextCursor: input.nextCursor,
      },
      "fetch_workspaces_entries_listed",
    );
  }
}

function groupAgentsByWorkspaceId(
  agents: AgentSnapshotPayload[],
  activeWorkspaceIds: ReadonlySet<string>,
): Map<string, AgentSnapshotPayload[]> {
  const byWorkspaceId = new Map<string, AgentSnapshotPayload[]>();
  for (const agent of agents) {
    const workspaceId = agent.workspaceId;
    if (!workspaceId || !activeWorkspaceIds.has(workspaceId)) {
      continue;
    }
    const entries = byWorkspaceId.get(workspaceId) ?? [];
    entries.push(agent);
    byWorkspaceId.set(workspaceId, entries);
  }
  return byWorkspaceId;
}

function descendantBucket(agent: AgentSnapshotPayload): "running" | "waiting" {
  return isAgentTurnRunning(agent) ? "running" : "waiting";
}

export function resolveWorkspaceDescriptorName(input: {
  workspace: PersistedWorkspaceRecord;
  includeGitData: boolean;
  snapshot?: WorkspaceGitRuntimeSnapshot | null;
}): string {
  const { workspace, includeGitData, snapshot } = input;
  if (workspace.title != null) {
    return workspace.title;
  }
  if (includeGitData && workspace.kind !== "directory" && snapshot) {
    const checkout = checkoutLiteFromGitSnapshot(workspace.cwd, snapshot.git);
    const displayName = deriveWorkspaceDisplayName({ cwd: workspace.cwd, checkout });
    return resolveWorkspaceName({ title: workspace.title, derivedDisplayName: displayName });
  }
  return resolveWorkspaceDisplayName(workspace);
}

export function buildWorkspaceGitRuntimePayload(
  snapshot: WorkspaceGitRuntimeSnapshot,
): NonNullable<WorkspaceDescriptorPayload["gitRuntime"]> | null {
  if (!snapshot.git.isGit) {
    return null;
  }
  return {
    currentBranch: snapshot.git.currentBranch,
    remoteUrl: snapshot.git.remoteUrl,
    isPaseoOwnedWorktree: snapshot.git.isPaseoOwnedWorktree,
    isDirty: snapshot.git.isDirty,
    aheadBehind: snapshot.git.aheadBehind,
    aheadOfOrigin: snapshot.git.aheadOfOrigin,
    behindOfOrigin: snapshot.git.behindOfOrigin,
  };
}

export function buildWorkspaceGitHubRuntimePayload(
  snapshot: WorkspaceGitRuntimeSnapshot,
): NonNullable<WorkspaceDescriptorPayload["githubRuntime"]> {
  return {
    featuresEnabled: snapshot.forge.featuresEnabled,
    pullRequest: snapshot.forge.pullRequest,
    error: snapshot.forge.error,
  };
}

function resolveOptionalWorkspaceDescriptorFields(input: {
  workspace: PersistedWorkspaceRecord;
  project?: WorkspaceDescriptorPayload["project"];
  branch?: string | null;
}): Partial<WorkspaceDescriptorPayload> {
  const { workspace, project, branch } = input;
  return {
    ...(branch !== undefined ? { branch } : {}),
    ...(workspace.baseBranch !== undefined ? { baseBranch: workspace.baseBranch } : {}),
    ...(workspace.labels && workspace.labels.length > 0 ? { labels: workspace.labels } : {}),
    ...(workspace.updatedAt ? { updatedAt: workspace.updatedAt } : {}),
    ...(project !== undefined ? { project } : {}),
  };
}

function resolveDescriptorProjectFields(
  workspace: PersistedWorkspaceRecord,
  resolvedProjectRecord: PersistedProjectRecord | null,
) {
  if (workspace.projectId === null) {
    return {
      projectId: null,
      projectDisplayName: null,
      projectCustomName: null,
      projectCustomIconRevision: null,
      projectRootPath: null,
      projectKind: null,
    };
  }
  return {
    projectId: workspace.projectId,
    projectDisplayName: resolvedProjectRecord
      ? resolveProjectDisplayName(resolvedProjectRecord)
      : workspace.projectId,
    projectCustomName: resolvedProjectRecord?.customName ?? null,
    projectCustomIconRevision: resolvedProjectRecord?.customIconRevision ?? null,
    projectRootPath: resolvedProjectRecord?.rootPath ?? workspace.cwd,
    projectKind: ((resolvedProjectRecord?.kind ?? "directory") === "git" ? "git" : "non_git") as
      | "git"
      | "non_git",
  };
}

export function projectWorkspaceDescriptorRecord(input: {
  workspace: PersistedWorkspaceRecord;
  resolvedProjectRecord: PersistedProjectRecord | null;
  snapshot?: WorkspaceGitRuntimeSnapshot | null;
  includeGitData: boolean;
  setupStatus?: WorkspaceDescriptorPayload["setupStatus"];
  scripts?: WorkspaceDescriptorPayload["scripts"];
  project?: WorkspaceDescriptorPayload["project"];
}): WorkspaceDescriptorPayload {
  const {
    workspace,
    resolvedProjectRecord,
    snapshot,
    includeGitData,
    setupStatus = null,
    scripts = [],
    project,
  } = input;
  const liveSnapshot = includeGitData && workspace.kind !== "directory" ? snapshot : undefined;
  const branch = liveSnapshot
    ? (liveSnapshot.git.currentBranch ?? workspace.branch)
    : workspace.branch;
  const worktreeSlug =
    workspace.isPaseoOwnedWorktree && workspace.worktreeRoot
      ? basename(workspace.worktreeRoot)
      : undefined;

  const descriptor: WorkspaceDescriptorPayload = {
    id: workspace.workspaceId,
    ...resolveDescriptorProjectFields(workspace, resolvedProjectRecord),
    workspaceDirectory: workspace.cwd,
    setupStatus,
    worktreeSlug,
    workspaceKind: workspace.kind,
    name: resolveWorkspaceDescriptorName({
      workspace,
      includeGitData: Boolean(liveSnapshot),
      snapshot: liveSnapshot,
    }),
    title: workspace.title,
    pinnedAt: workspace.pinnedAt,
    metadata: workspace.metadata,
    background: workspace.background,
    parentWorkspaceId: workspace.parentWorkspaceId,
    archivingAt: null,
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    createdAt: workspace.createdAt,
    diffStat: snapshot?.git.diffStat ?? null,
    scripts,
    ...resolveOptionalWorkspaceDescriptorFields({ workspace, project, branch }),
  };

  if (liveSnapshot) {
    descriptor.gitRuntime = buildWorkspaceGitRuntimePayload(liveSnapshot) ?? undefined;
    descriptor.githubRuntime = buildWorkspaceGitHubRuntimePayload(liveSnapshot);
    descriptor.forge = liveSnapshot.forge.forge;
    descriptor.forgeWeb = liveSnapshot.forgeWeb;
  }

  return descriptor;
}

export function resolveWorkspaceRootAgent(
  agent: AgentSnapshotPayload,
  activeAgentsById: ReadonlyMap<string, AgentSnapshotPayload>,
): AgentSnapshotPayload | null {
  return walkWorkspaceParents(agent, (id) => activeAgentsById.get(id));
}

type LookupAgent = (id: string) => AgentSnapshotPayload | undefined;

// Each resolver belongs to one active-agent snapshot.
export function createWorkspaceRootResolver(lookup: LookupAgent) {
  const roots = new Map<string, AgentSnapshotPayload | null>();
  return (agent: AgentSnapshotPayload) => walkWorkspaceParents(agent, lookup, roots);
}

function walkWorkspaceParents(
  agent: AgentSnapshotPayload,
  lookup: LookupAgent,
  roots?: Map<string, AgentSnapshotPayload | null>,
): AgentSnapshotPayload | null {
  let seen: Set<string> | undefined;
  let current = agent;
  let root: AgentSnapshotPayload | null;

  while (true) {
    const cached = roots?.get(current.id);
    if (cached !== undefined) {
      root = cached;
      break;
    }
    const parentAgentId = getParentAgentIdFromLabels(current.labels);
    if (!parentAgentId) {
      root = current;
      break;
    }
    if (parentAgentId === current.id || seen?.has(parentAgentId)) {
      root = null;
      break;
    }
    const parent = lookup(parentAgentId);
    // A parent this daemon does not have, such as one on another host, leaves `current` as the root.
    if (!parent || parent.workspaceId !== current.workspaceId) {
      root = current;
      break;
    }
    (seen ??= new Set()).add(current.id);
    current = parent;
  }
  if (roots && seen) {
    for (const id of seen) roots.set(id, root);
  }
  return root;
}

export interface WorkspaceObservationPriorityInput {
  background?: boolean;
  pinnedAt?: string | null;
  status?: WorkspaceStateBucket;
  lastUserMessageAt?: string | null;
  activityAt?: string | null;
  statusEnteredAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

const DONE_BUCKET_PRIORITY = getWorkspaceStateBucketPriority("done");

export function maxValidIsoTimestamp(
  left: string | null | undefined,
  right: string | null | undefined,
): string | null {
  if (!left) {
    return right ?? null;
  }
  if (!right) {
    return left;
  }
  const leftMs = parseTimestampMs(left);
  const rightMs = parseTimestampMs(right);
  if (!Number.isFinite(leftMs)) {
    return right;
  }
  if (!Number.isFinite(rightMs)) {
    return left;
  }
  return rightMs > leftMs ? right : left;
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

export interface WorkspaceObservationStatusSnapshot {
  status: WorkspaceStateBucket;
  hasRunningActivity: boolean;
  activityAt: string | null;
  updatedAt: string | null;
  lastUserMessageAt: string | null;
}

export interface WorkspaceObservationTarget {
  id: string;
  workspaceDirectory: string;
  workspaceKind: WorkspaceDescriptorPayload["workspaceKind"];
  background: boolean;
  pinnedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function latestWorkspaceActivityMs(workspace: WorkspaceObservationPriorityInput): number {
  return Math.max(
    parseTimestampMs(workspace.lastUserMessageAt),
    parseTimestampMs(workspace.activityAt),
    parseTimestampMs(workspace.statusEnteredAt),
    parseTimestampMs(workspace.updatedAt),
    parseTimestampMs(workspace.createdAt),
  );
}

/**
 * Orders workspace observation targets so visible, pinned, active, and most
 * recently active workspaces hydrate first instead of oldest-first creation order.
 */
export function compareWorkspaceObservationPriority(
  left: WorkspaceObservationPriorityInput,
  right: WorkspaceObservationPriorityInput,
): number {
  const backgroundOrder = Number(Boolean(left.background)) - Number(Boolean(right.background));
  if (backgroundOrder !== 0) return backgroundOrder;

  const pinnedOrder = Number(!left.pinnedAt) - Number(!right.pinnedAt);
  if (pinnedOrder !== 0) return pinnedOrder;

  const leftBucket = left.status
    ? getWorkspaceStateBucketPriority(left.status)
    : DONE_BUCKET_PRIORITY;
  const rightBucket = right.status
    ? getWorkspaceStateBucketPriority(right.status)
    : DONE_BUCKET_PRIORITY;
  if (leftBucket !== rightBucket) return leftBucket - rightBucket;

  const leftActivity = latestWorkspaceActivityMs(left);
  const rightActivity = latestWorkspaceActivityMs(right);
  if (leftActivity !== rightActivity) return rightActivity - leftActivity;
  return 0;
}
