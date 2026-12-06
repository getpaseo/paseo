import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  compareMatchClasses,
  textFieldsMatchClass,
  type MatchClass,
} from "@getpaseo/protocol/search/text-match";
import type { AgentSnapshotPayload, ProjectPlacementPayload } from "../messages.js";
import { expandUserPath, isSameOrDescendantPath } from "../path-utils.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import {
  compareAgentListItems,
  resolveAgentListActivityTime,
  resolveEffectiveThinkingOptionId,
} from "./agent-projections.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";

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

interface DiscoverableAgent {
  workspaceId?: string;
  internal?: boolean;
  background?: boolean;
}

export interface QueryAgentsInput {
  query?: string;
  workspaceId?: string;
  cwd?: string;
  statuses?: readonly AgentSnapshotPayload["status"][];
  labels?: Record<string, string>;
  projectKeys?: readonly string[];
  requiresAttention?: boolean;
  thinkingOptionId?: string | null;
  includeArchived?: boolean;
  includeBackground?: BackgroundVisibility;
  includeUnavailablePersisted?: boolean;
  activePlacementsByWorkspaceId?: ReadonlyMap<string, ProjectPlacementPayload> | null;
  requireProjectPlacement?: boolean;
  limit?: number;
}

export interface QueryAgentsEntry {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload | null;
}

export interface QueryAgentsResult {
  entries: QueryAgentsEntry[];
  totalCount: number;
  hasMore: boolean;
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
  constructor(
    private readonly deps: {
      manager: Pick<AgentManager, "listAgents">;
      storage: Pick<
        AgentStorage,
        "get" | "listActive" | "listByWorkspaces" | "lastUserMessageAtByWorkspace"
      >;
      workspaces: Pick<WorkspaceRegistry, "get">;
      resolveProjectPlacement?(workspaceId: string): Promise<ProjectPlacementPayload | null>;
      projectLive(agent: ManagedAgent): Promise<AgentSnapshotPayload>;
      projectStored(record: StoredAgentRecord): AgentSnapshotPayload;
      isProviderVisible(provider: string): boolean;
      isStoredProviderAvailable(record: StoredAgentRecord): boolean;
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

  async list(filter?: {
    workspaceIds?: Iterable<string>;
    /** Include parent chains by ID for workspace root classification. */
    includeAncestors?: boolean;
    labels?: Record<string, string>;
    includeArchived?: boolean;
    includeBackground?: BackgroundVisibility;
    includeUnavailablePersisted?: boolean;
  }): Promise<AgentSnapshotPayload[]> {
    const requested = filter?.workspaceIds ? new Set(filter.workspaceIds) : null;
    const live = this.deps.manager.listAgents();
    const liveIds = new Set(live.map((agent) => agent.id));
    const labels = Object.entries(filter?.labels ?? {});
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

    const workspaceIds = new Set(
      [...selectedLive, ...records].flatMap((agent) =>
        agent.workspaceId ? [agent.workspaceId] : [],
      ),
    );
    const backgroundWorkspaceIds = new Set<string>();
    if (visibility !== true) {
      for (const id of workspaceIds) {
        if ((await this.deps.workspaces.get(id))?.background) backgroundWorkspaceIds.add(id);
      }
    }
    const matches = (
      agent: DiscoverableAgent & { archivedAt?: string | null; labels?: Record<string, string> },
    ) =>
      (filter?.includeArchived || !agent.archivedAt) &&
      admits(
        agent,
        agent.workspaceId !== undefined && backgroundWorkspaceIds.has(agent.workspaceId),
        visibility,
      ) &&
      labels.every(([key, value]) => agent.labels?.[key] === value);
    const stored = records
      .filter((record) => !liveIds.has(record.id) && matches(record))
      .filter(
        (record) =>
          filter?.includeUnavailablePersisted || this.deps.isStoredProviderAvailable(record),
      )
      .map((record) => this.deps.projectStored(record));
    const active = await Promise.all(
      selectedLive.filter(matches).map((agent) => this.deps.projectLive(agent)),
    );
    return [...active, ...stored]
      .filter(matches)
      .filter((agent) => this.deps.isProviderVisible(agent.provider));
  }

  async queryAgents(
    input: QueryAgentsInput = {},
    loadCandidates: (
      filter?: Parameters<AgentDirectory["list"]>[0],
    ) => Promise<AgentSnapshotPayload[]> = (filter) => this.list(filter),
  ): Promise<QueryAgentsResult> {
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

    const statusSet = input.statuses && input.statuses.length > 0 ? new Set(input.statuses) : null;
    candidates = candidates.filter((agent) => {
      if (statusSet && !statusSet.has(agent.status)) return false;
      if (!matchesAgentCwd(input.cwd, agent.cwd)) return false;
      if (
        typeof input.requiresAttention === "boolean" &&
        (agent.requiresAttention ?? false) !== input.requiresAttention
      ) {
        return false;
      }
      if (!thinkingOptionMatches(agent, input.thinkingOptionId)) return false;
      return true;
    });

    const projectKeys =
      input.projectKeys && input.projectKeys.length > 0
        ? new Set(input.projectKeys.filter((item) => item.trim().length > 0))
        : null;

    const placementCache = new Map<string, Promise<ProjectPlacementPayload | null>>();
    const getPlacement = (
      workspaceId: string | undefined,
    ): Promise<ProjectPlacementPayload | null> => {
      if (!workspaceId) return Promise.resolve(null);
      if (activePlacements) {
        return Promise.resolve(activePlacements.get(workspaceId) ?? null);
      }
      const cached = placementCache.get(workspaceId);
      if (cached) return cached;
      const promise = this.deps.resolveProjectPlacement
        ? this.deps.resolveProjectPlacement(workspaceId)
        : Promise.resolve(null);
      placementCache.set(workspaceId, promise);
      return promise;
    };

    const workspaceCache = new Map<string, Promise<PersistedWorkspaceRecord | null>>();
    const getWorkspaceRecord = (
      workspaceId: string | undefined,
    ): Promise<PersistedWorkspaceRecord | null> => {
      if (!workspaceId) return Promise.resolve(null);
      const cached = workspaceCache.get(workspaceId);
      if (cached) return cached;
      const promise = this.deps.workspaces.get(workspaceId);
      workspaceCache.set(workspaceId, promise);
      return promise;
    };

    const queryText = input.query?.trim() ?? "";
    const matched: Array<{ entry: QueryAgentsEntry; matchClass: MatchClass | null }> = [];
    const hydrated = await Promise.all(
      candidates.map(async (agent) => {
        const project = await getPlacement(agent.workspaceId);
        if (input.requireProjectPlacement && !project) return null;
        if (
          projectKeys &&
          projectKeys.size > 0 &&
          (!project || !projectKeys.has(project.projectKey))
        ) {
          return null;
        }
        if (queryText.length > 0) {
          const workspace =
            !project && agent.workspaceId ? await getWorkspaceRecord(agent.workspaceId) : null;
          const matchClass = agentQueryMatchClass(queryText, agent, project, workspace);
          if (!matchClass) return null;
          return { entry: { agent, project }, matchClass };
        }
        return { entry: { agent, project }, matchClass: null };
      }),
    );

    for (const item of hydrated) {
      if (item) matched.push(item);
    }

    matched.sort((left, right) => {
      if (queryText.length > 0 && left.matchClass && right.matchClass) {
        const classDelta = compareMatchClasses(left.matchClass, right.matchClass);
        if (classDelta !== 0) return classDelta;
        const timeDelta =
          resolveAgentListActivityTime(right.entry.agent) -
          resolveAgentListActivityTime(left.entry.agent);
        if (timeDelta !== 0) return timeDelta;
        return left.entry.agent.id.localeCompare(right.entry.agent.id);
      }
      return compareAgentListItems(left.entry.agent, right.entry.agent);
    });

    const totalCount = matched.length;
    const entries =
      input.limit !== undefined
        ? matched.slice(0, input.limit).map((item) => item.entry)
        : matched.map((item) => item.entry);
    const hasMore = entries.length < totalCount;
    return { entries, totalCount, hasMore };
  }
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
