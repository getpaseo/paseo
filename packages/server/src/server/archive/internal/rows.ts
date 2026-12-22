import type { ArchivedWorkspacePayload } from "../../messages.js";
import type { AgentStorage, StoredAgentRecord } from "../../agent/agent-storage.js";
import {
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  type ArchivedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";

/** Where a page of archived workspaces starts: rows archived before this one. */
export interface ArchiveCursor {
  archivedAt: string;
  workspaceId: string;
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function projectNamesOf(projects: readonly PersistedProjectRecord[]): Map<string, string> {
  return new Map(
    projects.map((project) => [project.projectId, resolveProjectDisplayName(project)]),
  );
}

export interface ArchivePages {
  projectNames: ReadonlyMap<string, string>;
  includeProjectless: boolean;
  /** Omitted to read both kinds. */
  background?: boolean;
  workspaceId?: string;
  before?: ArchiveCursor;
  pageSize: number;
}

/**
 * The archived workspaces the host can still restore, latest archive first, one registry page at a
 * time. A workspace whose project was removed is left out. A projectless workspace has no project
 * to lose, and a client that cannot show one never counts it toward a page
 * (`includeProjectless: false`).
 */
export async function* restorableArchivePages(
  registry: Pick<WorkspaceRegistry, "listArchived">,
  { projectNames, includeProjectless, background, workspaceId, before, pageSize }: ArchivePages,
): AsyncGenerator<ArchivedWorkspaceRecord[]> {
  let cursor = before;
  for (;;) {
    const page = await registry.listArchived({
      background,
      workspaceId,
      before: cursor,
      limit: pageSize,
    });
    yield page.filter((workspace) =>
      workspace.projectId === null ? includeProjectless : projectNames.has(workspace.projectId),
    );
    const last = page.at(-1);
    if (!last || page.length < pageSize) return;
    cursor = { archivedAt: last.archivedAt, workspaceId: last.workspaceId };
  }
}

export function projectNameOf(
  workspace: PersistedWorkspaceRecord,
  projectNames: ReadonlyMap<string, string>,
): string | null {
  return workspace.projectId === null ? null : (projectNames.get(workspace.projectId) ?? null);
}

/**
 * When the user last used the chat. Not its activity time: archiving rewrites that, so it would
 * order agents by which one happened to be archived last.
 */
function lastUsedAt(agent: StoredAgentRecord): string {
  return agent.lastUserMessageAt ?? agent.createdAt;
}

/**
 * The agents each workspace lists, last used first, read in one storage call. Every agent of a
 * background workspace is background; elsewhere those stay hidden.
 */
export async function agentsOfWorkspaces(
  agentStorage: Pick<AgentStorage, "listByWorkspaces">,
  workspaces: readonly PersistedWorkspaceRecord[],
): Promise<Map<string, StoredAgentRecord[]>> {
  const byId = new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace]));
  const agents = new Map<string, StoredAgentRecord[]>(
    workspaces.map((workspace) => [workspace.workspaceId, []]),
  );
  const records = await agentStorage.listByWorkspaces(byId.keys(), { includeArchived: true });
  for (const record of records) {
    const workspace = record.workspaceId ? byId.get(record.workspaceId) : undefined;
    if (!workspace || record.internal || (record.background && !workspace.background)) continue;
    agents.get(workspace.workspaceId)!.push(record);
  }
  for (const list of agents.values()) {
    list.sort((left, right) => compareCodeUnits(lastUsedAt(right), lastUsedAt(left)));
  }
  return agents;
}

export function toArchivedWorkspacePayload(input: {
  workspace: ArchivedWorkspaceRecord;
  projectName: string | null;
  agents: readonly StoredAgentRecord[];
}): ArchivedWorkspacePayload {
  return {
    workspaceId: input.workspace.workspaceId,
    projectId: input.workspace.projectId,
    projectName: input.projectName,
    name: resolveWorkspaceDisplayName(input.workspace),
    branch: input.workspace.branch,
    archivedAt: input.workspace.archivedAt,
    agents: input.agents.map((agent) => ({
      id: agent.id,
      title: agent.title ?? null,
      provider: agent.provider,
    })),
  };
}
