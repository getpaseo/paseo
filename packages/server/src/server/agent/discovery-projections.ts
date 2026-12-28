import { posix, win32 } from "node:path";
import { isOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { textFieldsMatchClass, type MatchClass } from "@getpaseo/protocol/search/text-match";
import { resolveWorkspaceIsolation } from "@getpaseo/protocol/workspace-isolation";
import { z } from "zod";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  WorkspaceDescriptorPayload,
} from "../messages.js";
import { expandUserPath } from "../path-utils.js";
import { extractMetadataSearchFields, resolveWorkspaceRecencyMs } from "../workspace-directory.js";
import { AGENT_STATUS_SORT_ORDER, resolveAgentListActivityTime } from "./agent-projections.js";
import { AgentStatusEnum } from "./mcp-shared.js";

export const WorkspaceDiscoveryItemSchema = z.object({
  workspaceId: z.string(),
  projectId: z.string().nullable(),
  project: z.string().nullable(),
  name: z.string(),
  branch: z.string().optional(),
  cwd: z.string(),
  isolation: z.enum(["local", "worktree", "managed"]),
  updatedAt: z.string(),
  background: z.literal(true).optional(),
  hasMetadata: z.literal(true).optional(),
});

export const WorkspaceInspectPayloadSchema = z.object({
  workspaceId: z.string(),
  projectId: z.string().nullable(),
  project: z.string().nullable(),
  name: z.string(),
  title: z.string().nullable(),
  cwd: z.string(),
  isolation: z.enum(["local", "worktree", "managed"]),
  kind: z.enum(["directory", "local_checkout", "worktree"]),
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
  background: z.boolean(),
  parentWorkspaceId: z.string().optional(),
  labels: z.array(z.string()),
  metadata: z.record(z.string(), z.unknown()),
  status: z.enum(["needs_input", "failed", "running", "waiting", "attention", "done"]),
  activityAt: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  lastUserMessageAt: z.string().nullable(),
});

export const AgentDiscoveryItemSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  status: AgentStatusEnum,
  waitingOn: z.number().int().positive().optional(),
  provider: z.string(),
  workspaceId: z.string().optional(),
  cwd: z.string(),
  updatedAt: z.string(),
  requiresAttention: z.literal(true).optional(),
  attentionReason: z.string().optional(),
  background: z.literal(true).optional(),
  archivedAt: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
});

export type WorkspaceDiscoveryItem = z.infer<typeof WorkspaceDiscoveryItemSchema>;
export type WorkspaceInspectPayload = z.infer<typeof WorkspaceInspectPayloadSchema>;
export type AgentDiscoveryItem = z.infer<typeof AgentDiscoveryItemSchema>;

export function toWorkspaceMcpListItem(
  workspace: WorkspaceDescriptorPayload,
): WorkspaceDiscoveryItem {
  const branch = workspace.gitRuntime?.currentBranch ?? workspace.branch ?? undefined;
  const hasMetadata = Boolean(workspace.metadata && Object.keys(workspace.metadata).length > 0);
  return {
    workspaceId: workspace.id,
    projectId: workspace.projectId,
    project: workspace.projectDisplayName,
    name: workspace.name,
    ...(branch ? { branch } : {}),
    cwd: workspace.workspaceDirectory ?? workspace.projectRootPath ?? "",
    isolation: resolveWorkspaceIsolation(workspace),
    updatedAt: workspace.updatedAt ?? workspace.activityAt ?? workspace.createdAt ?? "",
    ...(workspace.background ? { background: true as const } : {}),
    ...(hasMetadata ? { hasMetadata: true as const } : {}),
  };
}

export function toWorkspaceMcpInspectPayload(
  workspace: WorkspaceDescriptorPayload,
): WorkspaceInspectPayload {
  return {
    workspaceId: workspace.id,
    projectId: workspace.projectId,
    project: workspace.projectDisplayName,
    name: workspace.name,
    title: workspace.title ?? null,
    cwd: workspace.workspaceDirectory ?? workspace.projectRootPath ?? "",
    isolation: resolveWorkspaceIsolation(workspace),
    kind: workspace.workspaceKind === "checkout" ? "local_checkout" : workspace.workspaceKind,
    branch: workspace.gitRuntime?.currentBranch ?? workspace.branch ?? null,
    baseBranch: workspace.baseBranch ?? null,
    background: workspace.background === true,
    ...(workspace.parentWorkspaceId ? { parentWorkspaceId: workspace.parentWorkspaceId } : {}),
    labels: workspace.labels ?? [],
    metadata: workspace.metadata ?? {},
    status: workspace.status,
    activityAt: workspace.activityAt ?? null,
    createdAt: workspace.createdAt ?? null,
    updatedAt: workspace.updatedAt ?? null,
    lastUserMessageAt: workspace.lastUserMessageAt ?? null,
  };
}

export function toAgentMcpListItem(agent: AgentSnapshotPayload): AgentDiscoveryItem {
  const model = agent.runtimeInfo?.model ?? agent.model;
  const visibleLabels = Object.fromEntries(
    Object.entries(agent.labels ?? {}).filter(([key]) => !isOpenAgentTabLabel(key)),
  );
  return {
    agentId: agent.id,
    title: agent.title ?? "",
    status: agent.status,
    ...(agent.waitingOn ? { waitingOn: agent.waitingOn } : {}),
    provider: model ? `${agent.provider}/${model}` : agent.provider,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    cwd: agent.cwd,
    updatedAt: agent.updatedAt,
    ...(agent.requiresAttention ? { requiresAttention: true as const } : {}),
    ...(agent.attentionReason ? { attentionReason: agent.attentionReason } : {}),
    ...(agent.background ? { background: true as const } : {}),
    ...(agent.archivedAt ? { archivedAt: agent.archivedAt } : {}),
    ...(Object.keys(visibleLabels).length > 0 ? { labels: visibleLabels } : {}),
  };
}

const WIN32_PATH_RE = /^[a-zA-Z]:[\\/]|^\\\\[^\\]+[\\/]/;
const POSIX_PATH_RE = /^\/(?!\/)/;

const ID_COLLATOR = new Intl.Collator();

const MATCH_CLASS_RANK: Record<MatchClass, number> = {
  word: 0,
  "inside-word": 1,
  scattered: 2,
};

function compareIds(left: string, right: string): number {
  return left === right ? 0 : ID_COLLATOR.compare(left, right);
}

function inferPlatformFromPath(candidate: string): NodeJS.Platform | undefined {
  const trimmed = candidate.trim();
  if (WIN32_PATH_RE.test(trimmed)) return "win32";
  if (POSIX_PATH_RE.test(trimmed)) return "linux";
  return undefined;
}

function inferCompatTargetPlatform<T>(
  entries: readonly T[],
  getPath: (entry: T) => string,
  filterCwd?: string,
): NodeJS.Platform | undefined {
  for (let i = 0; i < entries.length; i += 1) {
    const platform = inferPlatformFromPath(getPath(entries[i]));
    if (platform !== undefined) return platform;
  }
  if (filterCwd) {
    return inferPlatformFromPath(filterCwd);
  }
  return undefined;
}

function normalizeCompatPath(value: string, targetPlatform: NodeJS.Platform | undefined): string {
  const trimmed = value.trim();
  if (targetPlatform === "win32") return win32.normalize(trimmed);
  if (targetPlatform === "linux") return posix.normalize(trimmed);
  return expandUserPath(trimmed);
}

function isCleanNormalizedPosixPath(value: string): boolean {
  const len = value.length;
  if (len <= 1 || value.charCodeAt(0) !== 47) return false;
  const last = value.charCodeAt(len - 1);
  if (last === 47 || last <= 32 || last >= 127) return false;
  return !value.includes("//") && !value.includes("/.");
}

function createCompatCwdMatcher(
  trimmedFilterCwd: string,
  targetPlatform: NodeJS.Platform | undefined,
): (candidateCwd: string) => boolean {
  const normalizedBaseRaw = normalizeCompatPath(trimmedFilterCwd, targetPlatform);
  const isWindowsPath = (targetPlatform ?? process.platform) === "win32";
  if (isWindowsPath) {
    const normalizedBase = normalizedBaseRaw.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
    const normalizedBasePrefix = `${normalizedBase}/`;
    return (candidateCwd) => {
      const normalizedCandidate = normalizeCompatPath(candidateCwd, targetPlatform)
        .replace(/\\/g, "/")
        .replace(/\/$/, "")
        .toLowerCase();
      return (
        normalizedCandidate === normalizedBase ||
        normalizedCandidate.startsWith(normalizedBasePrefix)
      );
    };
  }

  const normalizedBase = normalizedBaseRaw.replace(/\/$/, "");
  const normalizedBasePrefix = `${normalizedBase}/`;
  return (candidateCwd) => {
    if (isCleanNormalizedPosixPath(candidateCwd)) {
      return candidateCwd === normalizedBase || candidateCwd.startsWith(normalizedBasePrefix);
    }
    const normalizedCandidate = normalizeCompatPath(candidateCwd, targetPlatform).replace(
      /\/$/,
      "",
    );
    return (
      normalizedCandidate === normalizedBase || normalizedCandidate.startsWith(normalizedBasePrefix)
    );
  };
}

function siftDownMaxHeap<T>(heap: T[], startIndex: number, cmp: (a: T, b: T) => number): void {
  const len = heap.length;
  let idx = startIndex;
  const item = heap[idx];
  while (true) {
    const left = (idx << 1) + 1;
    if (left >= len) break;
    let worst = left;
    const right = left + 1;
    if (right < len && cmp(heap[right], heap[left]) > 0) {
      worst = right;
    }
    if (cmp(heap[worst], item) <= 0) break;
    heap[idx] = heap[worst];
    idx = worst;
  }
  heap[idx] = item;
}

function buildMaxHeap<T>(heap: T[], cmp: (a: T, b: T) => number): void {
  for (let i = (heap.length >>> 1) - 1; i >= 0; i -= 1) {
    siftDownMaxHeap(heap, i, cmp);
  }
}

interface RankedWorkspaceCandidate {
  workspace: WorkspaceDescriptorPayload;
  matchClassRank: number;
  recencyMs: number;
  index: number;
}

function compareWorkspaceCandidates(
  left: RankedWorkspaceCandidate,
  right: RankedWorkspaceCandidate,
): number {
  if (left.matchClassRank !== right.matchClassRank) {
    return left.matchClassRank - right.matchClassRank;
  }
  if (right.recencyMs !== left.recencyMs) {
    return right.recencyMs - left.recencyMs;
  }
  const idDelta = compareIds(left.workspace.id, right.workspace.id);
  if (idDelta !== 0) return idDelta;
  return left.index - right.index;
}

function compareWorkspaceCandidateValues(
  matchClassRank: number,
  recencyMs: number,
  id: string,
  index: number,
  right: RankedWorkspaceCandidate,
): number {
  if (matchClassRank !== right.matchClassRank) {
    return matchClassRank - right.matchClassRank;
  }
  if (right.recencyMs !== recencyMs) {
    return right.recencyMs - recencyMs;
  }
  const idDelta = compareIds(id, right.workspace.id);
  if (idDelta !== 0) return idDelta;
  return index - right.index;
}

function hasOwnKeys(record: Record<string, unknown> | undefined): boolean {
  if (!record) return false;
  for (const _ in record) {
    return true;
  }
  return false;
}

function populateWorkspaceSearchFields(
  searchFields: string[],
  workspace: WorkspaceDescriptorPayload,
  cwd: string,
): void {
  searchFields.length = 7;
  searchFields[0] = workspace.name;
  searchFields[1] = workspace.title ?? "";
  searchFields[2] = workspace.gitRuntime?.currentBranch ?? workspace.branch ?? "";
  searchFields[3] = workspace.projectDisplayName ?? "";
  searchFields[4] = workspace.projectId ?? "";
  searchFields[5] = cwd;
  searchFields[6] = workspace.id;
  const labels = workspace.labels;
  if (labels && labels.length > 0) {
    for (let j = 0; j < labels.length; j += 1) {
      searchFields.push(labels[j]);
    }
  }
  if (hasOwnKeys(workspace.metadata)) {
    const metadataFields = extractMetadataSearchFields(workspace.metadata);
    for (let j = 0; j < metadataFields.length; j += 1) {
      searchFields.push(metadataFields[j]);
    }
  }
}

function insertWorkspaceCandidate(
  topK: RankedWorkspaceCandidate[],
  limit: number,
  heapBuilt: boolean,
  hasQuery: boolean,
  workspace: WorkspaceDescriptorPayload,
  matchClassRank: number,
  index: number,
): boolean {
  if (limit <= 0 || topK.length < limit) {
    topK.push({
      workspace,
      matchClassRank,
      recencyMs: resolveWorkspaceRecencyMs(workspace, workspace.lastUserMessageAt),
      index,
    });
    return heapBuilt;
  }
  if (!heapBuilt) {
    buildMaxHeap(topK, compareWorkspaceCandidates);
  }
  const worst = topK[0];
  if (hasQuery && matchClassRank > worst.matchClassRank) {
    return true;
  }
  const recencyMs = resolveWorkspaceRecencyMs(workspace, workspace.lastUserMessageAt);
  if (compareWorkspaceCandidateValues(matchClassRank, recencyMs, workspace.id, index, worst) < 0) {
    worst.workspace = workspace;
    worst.matchClassRank = matchClassRank;
    worst.recencyMs = recencyMs;
    worst.index = index;
    siftDownMaxHeap(topK, 0, compareWorkspaceCandidates);
  }
  return true;
}

interface PreparedCompatWorkspaceFilter {
  queryText: string;
  hasQuery: boolean;
  includeBackground: boolean;
  projectIdFilter: string;
  cwdMatcher: ((candidateCwd: string) => boolean) | null;
  matchQuery: ((fields: string[]) => MatchClass | null) | null;
}

function prepareCompatWorkspaceFilter(
  entries: readonly WorkspaceDescriptorPayload[],
  input: {
    query?: string;
    projectId?: string;
    cwd?: string;
    includeBackground?: boolean;
  },
): PreparedCompatWorkspaceFilter {
  const queryText = input.query?.trim() ?? "";
  const hasQuery = queryText.length > 0;
  const trimmedCwd = input.cwd?.trim() ?? "";
  const cwdMatcher =
    trimmedCwd.length > 0
      ? createCompatCwdMatcher(
          trimmedCwd,
          inferCompatTargetPlatform(
            entries,
            (workspace) => workspace.workspaceDirectory ?? workspace.projectRootPath,
            trimmedCwd,
          ),
        )
      : null;
  return {
    queryText,
    hasQuery,
    includeBackground: input.includeBackground === true,
    projectIdFilter: input.projectId?.trim() ?? "",
    cwdMatcher,
    matchQuery: hasQuery ? (fields) => textFieldsMatchClass(queryText, fields) : null,
  };
}

function matchesCompatWorkspacePreFilters(
  workspace: WorkspaceDescriptorPayload,
  cwd: string,
  filter: PreparedCompatWorkspaceFilter,
): boolean {
  if (
    workspace.background === true &&
    !filter.includeBackground &&
    filter.queryText !== workspace.id
  ) {
    return false;
  }
  if (filter.projectIdFilter.length > 0 && workspace.projectId !== filter.projectIdFilter) {
    return false;
  }
  if (filter.cwdMatcher !== null && !filter.cwdMatcher(cwd)) {
    return false;
  }
  return true;
}

/**
 * Fallback filter/rank/slice for remote daemons predating `features.discoveryQuery`.
 * Reuses the exact server matching and ranking primitives so older hosts stay aligned.
 */
export function selectCompatWorkspaceMcpList(
  entries: readonly WorkspaceDescriptorPayload[],
  input: {
    query?: string;
    projectId?: string;
    cwd?: string;
    includeBackground?: boolean;
    limit: number;
  },
): {
  workspaces: WorkspaceDiscoveryItem[];
  totalCount: number;
  hasMore: boolean;
} {
  const filter = prepareCompatWorkspaceFilter(entries, input);
  const searchFields: string[] = [];
  const limit = input.limit;
  const topK: RankedWorkspaceCandidate[] = [];
  let heapBuilt = false;
  let totalCount = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const workspace = entries[i];
    const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
    if (!matchesCompatWorkspacePreFilters(workspace, cwd, filter)) {
      continue;
    }

    let matchClassRank = 0;
    if (filter.matchQuery !== null) {
      populateWorkspaceSearchFields(searchFields, workspace, cwd);
      const matchClass = filter.matchQuery(searchFields);
      if (matchClass === null) continue;
      matchClassRank = MATCH_CLASS_RANK[matchClass];
    }

    totalCount += 1;
    if (limit === 0) continue;

    heapBuilt = insertWorkspaceCandidate(
      topK,
      limit,
      heapBuilt,
      filter.hasQuery,
      workspace,
      matchClassRank,
      i,
    );
  }

  if (limit === 0) {
    return { workspaces: [], totalCount, hasMore: totalCount > 0 };
  }

  topK.sort(compareWorkspaceCandidates);
  const sliced = limit > 0 ? topK : topK.slice(0, limit);
  return {
    workspaces: sliced.map((item) => toWorkspaceMcpListItem(item.workspace)),
    totalCount,
    hasMore: sliced.length < totalCount,
  };
}

interface RankedAgentCandidate {
  agent: AgentSnapshotPayload;
  matchClassRank: number;
  attention: number;
  statusRank: number;
  recencyMs: number;
  index: number;
}

function compareAgentQueryCandidates(
  left: RankedAgentCandidate,
  right: RankedAgentCandidate,
): number {
  if (left.matchClassRank !== right.matchClassRank) {
    return left.matchClassRank - right.matchClassRank;
  }
  if (right.recencyMs !== left.recencyMs) {
    return right.recencyMs - left.recencyMs;
  }
  const idDelta = compareIds(left.agent.id, right.agent.id);
  if (idDelta !== 0) return idDelta;
  return left.index - right.index;
}

function compareAgentQueryCandidateValues(
  matchClassRank: number,
  recencyMs: number,
  id: string,
  index: number,
  right: RankedAgentCandidate,
): number {
  if (matchClassRank !== right.matchClassRank) {
    return matchClassRank - right.matchClassRank;
  }
  if (right.recencyMs !== recencyMs) {
    return right.recencyMs - recencyMs;
  }
  const idDelta = compareIds(id, right.agent.id);
  if (idDelta !== 0) return idDelta;
  return index - right.index;
}

function compareAgentDefaultCandidates(
  left: RankedAgentCandidate,
  right: RankedAgentCandidate,
): number {
  if (right.attention !== left.attention) {
    return right.attention - left.attention;
  }
  if (left.statusRank !== right.statusRank) {
    return left.statusRank - right.statusRank;
  }
  if (right.recencyMs !== left.recencyMs) {
    return right.recencyMs - left.recencyMs;
  }
  const idDelta = compareIds(left.agent.id, right.agent.id);
  if (idDelta !== 0) return idDelta;
  return left.index - right.index;
}

function compareAgentDefaultCandidateValues(
  attention: number,
  statusRank: number,
  recencyMs: number,
  id: string,
  index: number,
  right: RankedAgentCandidate,
): number {
  if (right.attention !== attention) {
    return right.attention - attention;
  }
  if (statusRank !== right.statusRank) {
    return statusRank - right.statusRank;
  }
  if (right.recencyMs !== recencyMs) {
    return right.recencyMs - recencyMs;
  }
  const idDelta = compareIds(id, right.agent.id);
  if (idDelta !== 0) return idDelta;
  return index - right.index;
}

function matchesAgentLabels(
  agentLabels: Record<string, string> | undefined,
  labelEntries: readonly [string, string][],
): boolean {
  if (!agentLabels) return false;
  for (let j = 0; j < labelEntries.length; j += 1) {
    const [k, v] = labelEntries[j];
    if (agentLabels[k] !== v) return false;
  }
  return true;
}

function matchesAgentStatus(
  status: AgentSnapshotPayload["status"],
  statuses: readonly AgentSnapshotPayload["status"][],
  statusSet: ReadonlySet<AgentSnapshotPayload["status"]> | null,
): boolean {
  return statusSet !== null ? statusSet.has(status) : statuses.includes(status);
}

function populateAgentSearchFields(
  searchFields: string[],
  agent: AgentSnapshotPayload,
  project: ProjectPlacementPayload | null,
): void {
  const model = agent.runtimeInfo?.model ?? agent.model ?? "";
  searchFields[0] = agent.title ?? "";
  searchFields[1] = agent.id;
  searchFields[2] = agent.cwd;
  searchFields[3] = project?.workspaceName ?? "";
  searchFields[4] = project?.checkout.currentBranch ?? "";
  searchFields[5] = project?.projectName ?? "";
  searchFields[6] = agent.provider;
  searchFields[7] = model;
  searchFields[8] = model ? `${agent.provider}/${model}` : "";
}

function insertAgentQueryCandidate(
  topK: RankedAgentCandidate[],
  limit: number,
  heapBuilt: boolean,
  agent: AgentSnapshotPayload,
  matchClassRank: number,
  index: number,
): boolean {
  if (limit <= 0 || topK.length < limit) {
    topK.push({
      agent,
      matchClassRank,
      attention: 0,
      statusRank: 0,
      recencyMs: resolveAgentListActivityTime(agent),
      index,
    });
    return heapBuilt;
  }
  if (!heapBuilt) {
    buildMaxHeap(topK, compareAgentQueryCandidates);
  }
  const worst = topK[0];
  if (matchClassRank > worst.matchClassRank) {
    return true;
  }
  const recencyMs = resolveAgentListActivityTime(agent);
  if (compareAgentQueryCandidateValues(matchClassRank, recencyMs, agent.id, index, worst) < 0) {
    worst.agent = agent;
    worst.matchClassRank = matchClassRank;
    worst.recencyMs = recencyMs;
    worst.index = index;
    siftDownMaxHeap(topK, 0, compareAgentQueryCandidates);
  }
  return true;
}

function insertAgentDefaultCandidate(
  topK: RankedAgentCandidate[],
  limit: number,
  heapBuilt: boolean,
  agent: AgentSnapshotPayload,
  index: number,
): boolean {
  const attention = agent.requiresAttention ? 1 : 0;
  const statusRank = AGENT_STATUS_SORT_ORDER[agent.status] ?? 999;
  if (limit <= 0 || topK.length < limit) {
    topK.push({
      agent,
      matchClassRank: 0,
      attention,
      statusRank,
      recencyMs: resolveAgentListActivityTime(agent),
      index,
    });
    return heapBuilt;
  }
  if (!heapBuilt) {
    buildMaxHeap(topK, compareAgentDefaultCandidates);
  }
  const worst = topK[0];
  if (
    attention < worst.attention ||
    (attention === worst.attention && statusRank > worst.statusRank)
  ) {
    return true;
  }
  const recencyMs = resolveAgentListActivityTime(agent);
  if (
    compareAgentDefaultCandidateValues(attention, statusRank, recencyMs, agent.id, index, worst) < 0
  ) {
    worst.agent = agent;
    worst.attention = attention;
    worst.statusRank = statusRank;
    worst.recencyMs = recencyMs;
    worst.index = index;
    siftDownMaxHeap(topK, 0, compareAgentDefaultCandidates);
  }
  return true;
}

interface PreparedCompatAgentFilter {
  hasQuery: boolean;
  workspaceIdFilter: string | undefined;
  includeArchived: boolean;
  includeBackground: boolean;
  labelEntries: [string, string][];
  statuses: readonly AgentSnapshotPayload["status"][] | undefined;
  statusSet: ReadonlySet<AgentSnapshotPayload["status"]> | null;
  cwdMatcher: ((candidateCwd: string) => boolean) | null;
  matchQuery: ((fields: string[]) => MatchClass | null) | null;
}

function prepareCompatAgentFilter(
  entries: readonly { agent: AgentSnapshotPayload; project: ProjectPlacementPayload | null }[],
  input: {
    query?: string;
    workspaceId?: string;
    cwd?: string;
    statuses?: readonly AgentSnapshotPayload["status"][];
    labels?: Record<string, string>;
    includeArchived?: boolean;
    includeBackground?: boolean;
  },
): PreparedCompatAgentFilter {
  const queryText = input.query?.trim() ?? "";
  const hasQuery = queryText.length > 0;
  const statuses = input.statuses;
  const hasStatuses = statuses !== undefined && statuses.length > 0;
  const trimmedCwd = input.cwd?.trim() ?? "";
  const cwdMatcher =
    trimmedCwd.length > 0
      ? createCompatCwdMatcher(
          trimmedCwd,
          inferCompatTargetPlatform(entries, (entry) => entry.agent.cwd, trimmedCwd),
        )
      : null;
  return {
    hasQuery,
    workspaceIdFilter: input.workspaceId?.trim() || undefined,
    includeArchived: input.includeArchived === true,
    includeBackground: input.includeBackground === true,
    labelEntries: input.labels ? Object.entries(input.labels) : [],
    statuses: hasStatuses ? statuses : undefined,
    statusSet: hasStatuses && statuses.length > 3 ? new Set(statuses) : null,
    cwdMatcher,
    matchQuery: hasQuery ? (fields) => textFieldsMatchClass(queryText, fields) : null,
  };
}

function matchesCompatAgentPreFilters(
  agent: AgentSnapshotPayload,
  filter: PreparedCompatAgentFilter,
): boolean {
  if (!filter.includeArchived && agent.archivedAt) return false;
  if (!filter.includeBackground && agent.background) return false;
  if (filter.workspaceIdFilter !== undefined && agent.workspaceId !== filter.workspaceIdFilter) {
    return false;
  }
  if (filter.labelEntries.length > 0 && !matchesAgentLabels(agent.labels, filter.labelEntries)) {
    return false;
  }
  if (
    filter.statuses !== undefined &&
    !matchesAgentStatus(agent.status, filter.statuses, filter.statusSet)
  ) {
    return false;
  }
  if (filter.cwdMatcher !== null && !filter.cwdMatcher(agent.cwd)) return false;
  return true;
}

/**
 * Fallback filter/rank/slice for remote daemons predating `features.discoveryQuery`.
 */
export function selectCompatAgentMcpList(
  entries: readonly { agent: AgentSnapshotPayload; project: ProjectPlacementPayload | null }[],
  input: {
    query?: string;
    workspaceId?: string;
    cwd?: string;
    statuses?: readonly AgentSnapshotPayload["status"][];
    labels?: Record<string, string>;
    includeArchived?: boolean;
    includeBackground?: boolean;
    limit: number;
  },
): {
  agents: AgentDiscoveryItem[];
  totalCount: number;
  hasMore: boolean;
} {
  const filter = prepareCompatAgentFilter(entries, input);
  const searchFields: string[] = ["", "", "", "", "", "", "", "", ""];
  const limit = input.limit;
  const comparator = filter.hasQuery ? compareAgentQueryCandidates : compareAgentDefaultCandidates;
  const topK: RankedAgentCandidate[] = [];
  let heapBuilt = false;
  let totalCount = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const { agent, project } = entries[i];
    if (!matchesCompatAgentPreFilters(agent, filter)) continue;

    let matchClassRank = 0;
    if (filter.matchQuery !== null) {
      populateAgentSearchFields(searchFields, agent, project);
      const matchClass = filter.matchQuery(searchFields);
      if (matchClass === null) continue;
      matchClassRank = MATCH_CLASS_RANK[matchClass];
    }

    totalCount += 1;
    if (limit === 0) continue;

    heapBuilt = filter.hasQuery
      ? insertAgentQueryCandidate(topK, limit, heapBuilt, agent, matchClassRank, i)
      : insertAgentDefaultCandidate(topK, limit, heapBuilt, agent, i);
  }

  if (limit === 0) {
    return { agents: [], totalCount, hasMore: totalCount > 0 };
  }

  topK.sort(comparator);
  const sliced = limit > 0 ? topK : topK.slice(0, limit);
  return {
    agents: sliced.map((item) => toAgentMcpListItem(item.agent)),
    totalCount,
    hasMore: sliced.length < totalCount,
  };
}
