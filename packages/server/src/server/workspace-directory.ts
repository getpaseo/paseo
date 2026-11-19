import { resolve } from "node:path";
import type pino from "pino";
import type {
  AgentSnapshotPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
} from "./messages.js";
import {
  deriveAgentStateBucket,
  isAgentRunning,
  getWorkspaceStateBucketPriority,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import { SortablePager } from "./pagination/sortable-pager.js";
import type { PersistedProjectRecord, PersistedWorkspaceRecord } from "./workspace-registry.js";
import { resolveProjectDisplayName } from "./workspace-registry.js";
import {
  deriveTerminalActivityStatusBucket,
  type TerminalActivity,
} from "@getpaseo/protocol/terminal-activity";
import type { ProviderSubagentDescriptor } from "./agent/provider-subagents/store.js";
import type { HiddenRunningRollup } from "./agent/directory.js";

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

export type ProviderSubagentWorkspaceActivity = Pick<
  ProviderSubagentDescriptor,
  "parentAgentId" | "status" | "updatedAt"
>;

export interface WorkspaceDirectoryDeps {
  logger: pino.Logger;
  projectRegistry: {
    list(): Promise<PersistedProjectRecord[]>;
  };
  workspaceRegistry: {
    listActive(): Promise<PersistedWorkspaceRecord[]>;
    get(id: string): Promise<PersistedWorkspaceRecord | null>;
    isPublicationDeferred?(workspaceId: string): boolean;
  };
  getArchivingAt(workspaceId: string): string | null;
  listAgentPayloads(workspaceIds?: Iterable<string>): Promise<AgentSnapshotPayload[]>;
  workspaceLastUserMessageTimes(
    workspaceIds?: Iterable<string>,
  ): Promise<ReadonlyMap<string, string>>;
  listProviderSubagentActivity(): Promise<ProviderSubagentWorkspaceActivity[]>;
  listHiddenRunningRollups(): Promise<HiddenRunningRollup[]>;
  listTerminalActivityContributions(): Promise<
    Array<{ cwd: string; workspaceId?: string; activity: TerminalActivity | null }>
  >;
  isProviderVisibleToClient(provider: string): boolean;
  resolveWorkspaceName(
    workspace: PersistedWorkspaceRecord,
    options: { includeGitData: boolean },
  ): string;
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
    projectId: string;
    projectDisplayName: string;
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
    projectIds: [...new Set(workspaces.map((workspace) => workspace.projectId))],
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
    if (projectIds.has(workspace.projectId)) workspaceIds.add(workspace.workspaceId);
  }
  return Array.from(workspaceIds);
}

function activeWorkspaceRecords(
  workspaces: PersistedWorkspaceRecord[],
  projects: PersistedProjectRecord[],
): PersistedWorkspaceRecord[] {
  const archivedProjects = new Set(
    projects.filter((project) => project.archivedAt).map((project) => project.projectId),
  );
  return workspaces.filter(
    (workspace) => !workspace.archivedAt && !archivedProjects.has(workspace.projectId),
  );
}

function matchesWorkspaceFilterFields(input: {
  id: string;
  projectId: string;
  background: boolean;
  getName: () => string;
  filter: FetchWorkspacesRequestFilter | undefined;
}): boolean {
  const { id, projectId, background, getName, filter } = input;
  if (background && filter?.includeBackground !== true && filter?.query !== id) {
    return false;
  }
  if (!filter) {
    return true;
  }

  const projectIdFilter = filter.projectId?.trim();
  if (projectIdFilter && projectIdFilter.length > 0) {
    if (projectId !== projectIdFilter) {
      return false;
    }
  }

  const queryFilter = filter.query?.trim();
  if (queryFilter && queryFilter.length > 0) {
    const query = queryFilter.toLocaleLowerCase();
    if (
      !id.toLocaleLowerCase().includes(query) &&
      !projectId.toLocaleLowerCase().includes(query) &&
      !getName().toLocaleLowerCase().includes(query)
    ) {
      return false;
    }
  }

  return true;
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
        case "activity_at":
          return workspace.activityAt ? Date.parse(workspace.activityAt) : null;
        case "name":
          return workspace.name.toLocaleLowerCase();
        case "project_id":
          return workspace.projectId.toLocaleLowerCase();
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
    const [persistedWorkspaces, persistedProjects] = await Promise.all([
      requestedIds
        ? Promise.all(Array.from(requestedIds, (id) => this.deps.workspaceRegistry.get(id))).then(
            (records) =>
              records.filter((record): record is PersistedWorkspaceRecord => record !== null),
          )
        : this.deps.workspaceRegistry.listActive(),
      this.deps.projectRegistry.list(),
    ]);
    const activeRecords = activeWorkspaceRecords(persistedWorkspaces, persistedProjects).filter(
      (workspace) => !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId),
    );
    return this.buildDescriptorsForRecords({
      activeRecords,
      persistedProjects,
      includeGitData: options.includeGitData,
      requestedIds,
    });
  }

  private async buildDescriptorsForRecords(options: {
    activeRecords: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    includeGitData: boolean;
    requestedIds: Set<string> | undefined;
  }): Promise<Map<string, WorkspaceDescriptorPayload>> {
    const { activeRecords, persistedProjects, includeGitData, requestedIds } = options;
    const includedWorkspaces = activeRecords.filter(
      (workspace) => !requestedIds || requestedIds.has(workspace.workspaceId),
    );
    if (includedWorkspaces.length === 0) {
      return new Map();
    }

    const [
      agents,
      lastUserMessageTimes,
      providerSubagentActivity,
      hiddenRunningRollups,
      terminalContributions,
    ] = await Promise.all([
      this.deps.listAgentPayloads(requestedIds),
      this.deps.workspaceLastUserMessageTimes(requestedIds),
      this.deps.listProviderSubagentActivity(),
      this.deps.listHiddenRunningRollups(),
      this.deps.listTerminalActivityContributions(),
    ]);

    const activeProjects = new Map(
      persistedProjects
        .filter((project) => !project.archivedAt)
        .map((project) => [project.projectId, project] as const),
    );
    const descriptorsByWorkspaceId = new Map<string, WorkspaceDescriptorPayload>();
    const activeWorkspaceIds = new Set(activeRecords.map((workspace) => workspace.workspaceId));
    const activeRecordsByWorkspaceId = new Map(
      activeRecords.map((workspace) => [workspace.workspaceId, workspace] as const),
    );
    const workspaceDescriptors = await Promise.all(
      includedWorkspaces.map((workspace) =>
        this.deps.buildWorkspaceDescriptor({
          workspace,
          projectRecord: activeProjects.get(workspace.projectId) ?? null,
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

    // Background agents report to their creator; they never move the workspace's status.
    const activeAgents = agents.filter(
      (agent) =>
        !agent.archivedAt &&
        !agent.background &&
        this.deps.isProviderVisibleToClient(agent.provider),
    );
    this.applyAgentBucketContributions({
      activeAgents,
      descriptorsByWorkspaceId,
    });

    // Terminal activity contributions: working terminal → running bucket.
    const activityEntriesByWorkspaceId = this.applyTerminalContributions(
      terminalContributions,
      descriptorsByWorkspaceId,
    );
    this.applyProviderSubagentContributions({
      activeAgents,
      providerSubagentActivity,
      descriptorsByWorkspaceId,
      activityEntriesByWorkspaceId,
    });
    // A running agent in a background workspace has no visible row of its own. Its visible
    // ancestor's workspace shows it as running; its own row keeps its full status.
    for (const rollup of hiddenRunningRollups) {
      contributeRunning({
        workspaceId: rollup.workspaceId,
        changedAtIso: rollup.updatedAt,
        descriptorsByWorkspaceId,
        activityEntriesByWorkspaceId,
      });
    }

    const contributingAgentsByWorkspaceId = groupAgentsByWorkspaceId(
      activeAgents,
      activeWorkspaceIds,
    );

    // Resolve the workspace-level `statusEnteredAt` (see aggregate semantics
    // on `resolveStatusEnteredAt`).
    const nowIso = new Date().toISOString();
    for (const [workspaceId, descriptor] of descriptorsByWorkspaceId) {
      const contributingAgents = contributingAgentsByWorkspaceId.get(workspaceId) ?? [];
      const activityEntries = activityEntriesByWorkspaceId.get(workspaceId) ?? [];
      const result = this.resolveStatusEnteredAt({
        workspaceId,
        winningBucket: descriptor.status,
        contributingAgents,
        activityEntries,
        previous: this.bucketHistoryByWorkspaceId.get(workspaceId) ?? null,
        workspaceCreatedAt: activeRecordsByWorkspaceId.get(workspaceId)?.createdAt ?? null,
        nowIso,
      });
      descriptor.statusEnteredAt = result.statusEnteredAt;
      if (result.recordUpdate) {
        this.bucketHistoryByWorkspaceId.set(workspaceId, result.recordUpdate);
      } else if (result.recordDelete) {
        this.bucketHistoryByWorkspaceId.delete(workspaceId);
      }
    }

    return descriptorsByWorkspaceId;
  }

  private applyProviderSubagentContributions(params: {
    activeAgents: AgentSnapshotPayload[];
    providerSubagentActivity: ProviderSubagentWorkspaceActivity[];
    descriptorsByWorkspaceId: Map<string, WorkspaceDescriptorPayload>;
    activityEntriesByWorkspaceId: Map<string, WorkspaceBucketTimestampEntry[]>;
  }): void {
    const {
      activeAgents,
      providerSubagentActivity,
      descriptorsByWorkspaceId,
      activityEntriesByWorkspaceId,
    } = params;
    const activeAgentsById = new Map(activeAgents.map((agent) => [agent.id, agent] as const));

    for (const subagent of providerSubagentActivity) {
      if (subagent.status !== "running") {
        continue;
      }
      const parent = activeAgentsById.get(subagent.parentAgentId);
      if (!parent) {
        continue;
      }
      const workspaceAgent = resolveWorkspaceRootAgent(parent, activeAgentsById);
      const workspaceId = workspaceAgent?.workspaceId;
      if (!workspaceId) {
        continue;
      }
      contributeRunning({
        workspaceId,
        changedAtIso: subagent.updatedAt,
        descriptorsByWorkspaceId,
        activityEntriesByWorkspaceId,
      });
    }
  }

  // Aggregate each agent's state bucket into its owning workspace descriptor,
  // keeping the highest-priority bucket. A record's owner IS its `workspaceId`;
  // status never fans out to same-cwd siblings. A subagent in another workspace
  // is a root for that workspace. Same-workspace descendants contribute only
  // running activity to the nearest ancestor in that workspace.
  private applyAgentBucketContributions(params: {
    activeAgents: AgentSnapshotPayload[];
    descriptorsByWorkspaceId: Map<string, WorkspaceDescriptorPayload>;
  }): void {
    const { activeAgents, descriptorsByWorkspaceId } = params;
    const activeAgentsById = new Map(activeAgents.map((agent) => [agent.id, agent] as const));

    for (const agent of activeAgents) {
      const workspaceAgent = resolveWorkspaceRootAgent(agent, activeAgentsById);
      if (!workspaceAgent) {
        continue;
      }
      const isWorkspaceRoot = workspaceAgent.id === agent.id;
      if (!isWorkspaceRoot && !isAgentRunning(agent)) {
        continue;
      }
      const bucket = isWorkspaceRoot
        ? deriveAgentStateBucket({
            status: agent.status,
            pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
            requiresAttention: agent.requiresAttention,
            attentionReason: agent.attentionReason ?? null,
            backgroundWork: agent.backgroundWork,
          })
        : "running";

      const workspaceId = workspaceAgent.workspaceId;
      if (!workspaceId) {
        continue;
      }
      const existing = descriptorsByWorkspaceId.get(workspaceId);
      if (!existing) {
        continue;
      }
      if (
        getWorkspaceStateBucketPriority(bucket) < getWorkspaceStateBucketPriority(existing.status)
      ) {
        existing.status = bucket;
      }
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
    descriptorsByWorkspaceId: Map<string, WorkspaceDescriptorPayload>,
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
      if (
        getWorkspaceStateBucketPriority(bucket) < getWorkspaceStateBucketPriority(existing.status)
      ) {
        existing.status = bucket;
      }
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
    workspaceCreatedAt: string | null;
    nowIso: string;
  }): {
    statusEnteredAt: string | null;
    recordUpdate?: WorkspaceBucketHistoryEntry;
    recordDelete?: true;
  } {
    const {
      winningBucket,
      contributingAgents,
      activityEntries,
      previous,
      workspaceCreatedAt,
      nowIso,
    } = params;

    if (contributingAgents.length === 0 && activityEntries.length === 0) {
      if (!previous) {
        if (!workspaceCreatedAt) {
          return { statusEnteredAt: null };
        }

        return {
          statusEnteredAt: workspaceCreatedAt,
          recordUpdate: { bucket: "done", enteredAt: workspaceCreatedAt },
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
            !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId) &&
            (options?.includeBackground === true || !workspace.background),
        )
        .map((workspace) => workspace.projectId),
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

  async listObservationTargets(): Promise<
    Pick<WorkspaceDescriptorPayload, "id" | "workspaceDirectory" | "workspaceKind">[]
  > {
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
      }));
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

  private matchesRecordFilter(input: {
    workspace: PersistedWorkspaceRecord;
    filter: FetchWorkspacesRequestFilter | undefined;
  }): boolean {
    const { workspace, filter } = input;
    return matchesWorkspaceFilterFields({
      id: workspace.workspaceId,
      projectId: workspace.projectId,
      background: workspace.background === true,
      getName: () => this.deps.resolveWorkspaceName(workspace, { includeGitData: true }),
      filter,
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
      background: workspace.background === true,
      getName: () => workspace.name,
      filter,
    });
  }

  private async listCandidateDescriptors(input: {
    activeRecords: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    filter: FetchWorkspacesRequestFilter | undefined;
  }): Promise<WorkspaceDescriptorPayload[]> {
    const { activeRecords, persistedProjects, filter } = input;
    const candidateRecords = activeRecords.filter((workspace) =>
      this.matchesRecordFilter({ workspace, filter }),
    );
    if (candidateRecords.length === 0) {
      return [];
    }
    const isScoped =
      Boolean(filter?.projectId?.trim()) ||
      Boolean(filter?.query?.trim()) ||
      candidateRecords.length < activeRecords.length;
    const requestedIds = isScoped
      ? new Set(candidateRecords.map((workspace) => workspace.workspaceId))
      : undefined;
    return Array.from(
      (
        await this.buildDescriptorsForRecords({
          activeRecords: candidateRecords,
          persistedProjects,
          includeGitData: true,
          requestedIds,
        })
      ).values(),
    );
  }

  async listFetchEntries(request: FetchWorkspacesRequestMessage): Promise<{
    entries: FetchWorkspacesResponseEntry[];
    emptyProjects: WorkspaceProjectDescriptor[];
    pageInfo: FetchWorkspacesResponsePageInfo;
  }> {
    const filter = request.filter;
    const sort = this.pager.normalizeSort(request.sort);
    const [persistedWorkspaces, persistedProjects] = await Promise.all([
      this.deps.workspaceRegistry.listActive(),
      this.deps.projectRegistry.list(),
    ]);
    const activeRecords = activeWorkspaceRecords(persistedWorkspaces, persistedProjects).filter(
      (workspace) => !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId),
    );
    const listedCount = activeRecords.length;
    let entries = await this.listCandidateDescriptors({
      activeRecords,
      persistedProjects,
      filter,
    });
    entries = entries.filter((workspace) => this.matchesFilter({ workspace, filter }));
    const filteredCount = entries.length;
    entries.sort((left, right) => this.pager.compare(left, right, sort));

    const cursorToken = request.page?.cursor;
    if (cursorToken) {
      const cursor = this.pager.decode(cursorToken, sort);
      entries = entries.filter(
        (workspace) => this.pager.compareWithCursor(workspace, cursor, sort) > 0,
      );
    }

    const limit = request.page?.limit ?? 200;
    const pagedEntries = entries.slice(0, limit);
    const hasMore = entries.length > limit;
    const nextCursor =
      hasMore && pagedEntries.length > 0
        ? this.pager.encode(pagedEntries[pagedEntries.length - 1], sort)
        : null;

    // Project parents with no active workspaces ride only on the first page so
    // the sidebar can render them without duplicating them across pagination.
    const projectIdFilter = filter?.projectId?.trim();
    const emptyProjects = cursorToken
      ? []
      : this.emptyProjectsFromRecords(persistedWorkspaces, persistedProjects, {
          includeBackground: filter?.includeBackground,
        }).filter((project) => !projectIdFilter || project.projectId === projectIdFilter);

    this.deps.logger.debug(
      {
        requestId: request.requestId,
        filter: request.filter ?? null,
        sort,
        page: request.page ?? null,
        listedCount,
        filteredCount,
        returnedCount: pagedEntries.length,
        hasMore,
        nextCursor,
      },
      "fetch_workspaces_entries_listed",
    );

    return {
      entries: pagedEntries,
      emptyProjects,
      pageInfo: {
        nextCursor,
        prevCursor: request.page?.cursor ?? null,
        hasMore,
      },
    };
  }
}

// Raise a workspace to `running` and record when that activity changed, for
// `resolveStatusEnteredAt`. A workspace outside the descriptor map is skipped.
function contributeRunning(params: {
  workspaceId: string;
  changedAtIso: string;
  descriptorsByWorkspaceId: Map<string, WorkspaceDescriptorPayload>;
  activityEntriesByWorkspaceId: Map<string, WorkspaceBucketTimestampEntry[]>;
}): void {
  const { workspaceId, changedAtIso, descriptorsByWorkspaceId, activityEntriesByWorkspaceId } =
    params;
  const descriptor = descriptorsByWorkspaceId.get(workspaceId);
  if (!descriptor) {
    return;
  }
  if (
    getWorkspaceStateBucketPriority("running") < getWorkspaceStateBucketPriority(descriptor.status)
  ) {
    descriptor.status = "running";
  }
  const entries = activityEntriesByWorkspaceId.get(workspaceId) ?? [];
  entries.push({ bucket: "running", changedAtIso });
  activityEntriesByWorkspaceId.set(workspaceId, entries);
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

export function resolveWorkspaceRootAgent(
  agent: AgentSnapshotPayload,
  activeAgentsById: ReadonlyMap<string, AgentSnapshotPayload>,
): AgentSnapshotPayload | null {
  const seen = new Set<string>([agent.id]);
  let current = agent;

  while (true) {
    const parentAgentId = getParentAgentIdFromLabels(current.labels);
    if (!parentAgentId) {
      return current;
    }
    if (seen.has(parentAgentId)) {
      return null;
    }
    const parent = activeAgentsById.get(parentAgentId);
    // A parent this daemon does not have, such as one on another host, leaves `current` as the root.
    if (!parent || parent.workspaceId !== current.workspaceId) {
      return current;
    }
    seen.add(parentAgentId);
    current = parent;
  }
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

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function latestWorkspaceActivityMs(workspace: WorkspaceObservationPriorityInput): number {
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
