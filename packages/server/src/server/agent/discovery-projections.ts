import { posix, win32 } from "node:path";
import { isOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import {
  compareMatchClasses,
  textFieldsMatchClass,
  type MatchClass,
} from "@getpaseo/protocol/search/text-match";
import { z } from "zod";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  WorkspaceDescriptorPayload,
} from "../messages.js";
import { expandUserPath, isSameOrDescendantPath } from "../path-utils.js";
import {
  extractMetadataSearchFields,
  matchesWorkspaceFilterFields,
  resolveWorkspaceRecencyMs,
} from "../workspace-directory.js";
import { compareAgentListItems, resolveAgentListActivityTime } from "./agent-projections.js";
import { agentQueryMatchClass, matchesAgentSnapshotFilters } from "./directory.js";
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

function resolveWorkspaceMcpIsolation(
  workspace: Pick<WorkspaceDescriptorPayload, "workspaceKind" | "projectId">,
): "local" | "worktree" | "managed" {
  if (workspace.workspaceKind === "worktree") return "worktree";
  if (workspace.projectId === null && workspace.workspaceKind === "directory") return "managed";
  return "local";
}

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
    isolation: resolveWorkspaceMcpIsolation(workspace),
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
    isolation: resolveWorkspaceMcpIsolation(workspace),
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

function inferCompatTargetPlatform(
  candidatePaths: readonly string[],
  filterCwd?: string,
): NodeJS.Platform | undefined {
  for (const candidate of candidatePaths) {
    const trimmed = candidate.trim();
    if (/^[a-zA-Z]:[\\/]|^\\\\[^\\]+[\\/]/.test(trimmed)) return "win32";
    if (/^\/(?!\/)/.test(trimmed)) return "linux";
  }
  if (filterCwd) {
    const trimmed = filterCwd.trim();
    if (/^[a-zA-Z]:[\\/]|^\\\\[^\\]+[\\/]/.test(trimmed)) return "win32";
    if (/^\/(?!\/)/.test(trimmed)) return "linux";
  }
  return undefined;
}

function normalizeCompatPath(value: string, targetPlatform: NodeJS.Platform | undefined): string {
  const trimmed = value.trim();
  if (targetPlatform === "win32") return win32.normalize(trimmed);
  if (targetPlatform === "linux") return posix.normalize(trimmed);
  return expandUserPath(trimmed);
}

function matchesCompatDirectoryCwd(
  filterCwd: string | undefined,
  candidateCwd: string,
  targetPlatform: NodeJS.Platform | undefined,
): boolean {
  const trimmed = filterCwd?.trim();
  if (!trimmed) return true;
  return isSameOrDescendantPath(
    normalizeCompatPath(trimmed, targetPlatform),
    normalizeCompatPath(candidateCwd, targetPlatform),
    targetPlatform ? { platform: targetPlatform } : undefined,
  );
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
  const targetPlatform = inferCompatTargetPlatform(
    entries.map((workspace) => workspace.workspaceDirectory ?? workspace.projectRootPath ?? ""),
    input.cwd,
  );
  const queryText = input.query?.trim() ?? "";
  const hasQuery = queryText.length > 0;
  const matched: Array<{
    workspace: WorkspaceDescriptorPayload;
    matchClass: MatchClass | null;
    recencyMs: number;
  }> = [];

  for (const workspace of entries) {
    const workspaceCwd = workspace.workspaceDirectory ?? workspace.projectRootPath ?? "";
    const evaluation = matchesWorkspaceFilterFields({
      id: workspace.id,
      projectId: workspace.projectId,
      cwd: workspaceCwd,
      background: workspace.background === true,
      cwdMatcher: (filterCwd, candidateCwd) =>
        matchesCompatDirectoryCwd(filterCwd, candidateCwd, targetPlatform),
      searchFields: () => [
        workspace.name,
        workspace.title ?? "",
        workspace.gitRuntime?.currentBranch ?? workspace.branch ?? "",
        workspace.projectDisplayName ?? "",
        workspace.projectId ?? "",
        workspaceCwd,
        workspace.id,
        ...(workspace.labels ?? []),
        ...extractMetadataSearchFields(workspace.metadata),
      ],
      filter: {
        query: input.query,
        projectId: input.projectId,
        cwd: input.cwd,
        includeBackground: input.includeBackground,
      },
    });
    if (!evaluation.matched) continue;
    matched.push({
      workspace,
      matchClass: hasQuery ? (evaluation.matchClass ?? textFieldsMatchClass(queryText, [])) : null,
      recencyMs: resolveWorkspaceRecencyMs(workspace, workspace.lastUserMessageAt),
    });
  }

  matched.sort((left, right) => {
    if (hasQuery && left.matchClass && right.matchClass) {
      const classDelta = compareMatchClasses(left.matchClass, right.matchClass);
      if (classDelta !== 0) return classDelta;
    }
    if (right.recencyMs !== left.recencyMs) {
      return right.recencyMs - left.recencyMs;
    }
    return left.workspace.id.localeCompare(right.workspace.id);
  });

  const totalCount = matched.length;
  const sliced = matched.slice(0, input.limit);
  return {
    workspaces: sliced.map((item) => toWorkspaceMcpListItem(item.workspace)),
    totalCount,
    hasMore: sliced.length < totalCount,
  };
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
  const targetPlatform = inferCompatTargetPlatform(
    entries.map((entry) => entry.agent.cwd),
    input.cwd,
  );
  const queryText = input.query?.trim() ?? "";
  const workspaceIdFilter = input.workspaceId?.trim() || undefined;
  const labelEntries = Object.entries(input.labels ?? {});

  const matched: Array<{
    agent: AgentSnapshotPayload;
    matchClass: MatchClass | null;
    recencyMs: number;
  }> = [];

  for (const entry of entries) {
    const { agent, project } = entry;
    if (!input.includeArchived && agent.archivedAt) continue;
    if (!input.includeBackground && agent.background) continue;
    if (workspaceIdFilter && agent.workspaceId !== workspaceIdFilter) continue;
    if (!labelEntries.every(([k, v]) => agent.labels?.[k] === v)) continue;
    if (
      !matchesAgentSnapshotFilters(agent, input, (filterCwd, candidateCwd) =>
        matchesCompatDirectoryCwd(filterCwd, candidateCwd, targetPlatform),
      )
    )
      continue;

    if (queryText.length > 0) {
      const matchClass = agentQueryMatchClass(queryText, agent, project);
      if (!matchClass) continue;
      matched.push({
        agent,
        matchClass,
        recencyMs: resolveAgentListActivityTime(agent),
      });
    } else {
      matched.push({
        agent,
        matchClass: null,
        recencyMs: resolveAgentListActivityTime(agent),
      });
    }
  }

  matched.sort((left, right) => {
    if (queryText.length > 0 && left.matchClass && right.matchClass) {
      const classDelta = compareMatchClasses(left.matchClass, right.matchClass);
      if (classDelta !== 0) return classDelta;
      if (right.recencyMs !== left.recencyMs) return right.recencyMs - left.recencyMs;
      return left.agent.id.localeCompare(right.agent.id);
    }
    return compareAgentListItems(left.agent, right.agent);
  });

  const totalCount = matched.length;
  const sliced = matched.slice(0, input.limit);
  return {
    agents: sliced.map((item) => toAgentMcpListItem(item.agent)),
    totalCount,
    hasMore: sliced.length < totalCount,
  };
}
