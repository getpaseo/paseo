import type { ArchivedWorkspaceHeadItem, ArchiveHeadMeta } from "../../messages.js";
import type {
  AgentHead,
  AgentRecordChange,
  AgentStorage,
  StoredAgentRecord,
} from "../../agent/agent-storage.js";
import type {
  ArchivedWorkspaceRecord,
  ProjectMutation,
  ProjectRegistry,
  WorkspaceMutation,
  WorkspaceRegistry,
} from "../../workspace-registry.js";
import type { CollectionSourceState } from "../../sync/index.js";
import {
  agentsOfWorkspaces,
  projectNameOf,
  projectNamesOf,
  restorableArchivePages,
  toArchivedWorkspacePayload,
  type ArchivePages,
} from "./rows.js";

export interface WorkspaceHeadSource {
  workspaceRegistry: Pick<WorkspaceRegistry, "listArchived">;
  projectRegistry: Pick<ProjectRegistry, "list">;
  agentStorage: Pick<AgentStorage, "listHeadsByWorkspaces">;
}

/**
 * The agent used last, then every other titled agent, cut at `limit`. An untitled agent shows
 * nothing a query could match, so only the latest is kept for opening the workspace on it.
 */
function headAgents(
  agents: readonly AgentHead[],
  limit: number,
): { agents: AgentHead[]; cut: boolean } {
  const [latest, ...rest] = agents;
  if (!latest) return { agents: [], cut: false };
  const titled = rest.filter((agent) => agent.title);
  const kept = [latest, ...titled.slice(0, limit - 1)];
  return { agents: kept, cut: titled.length > limit - 1 };
}

/** The latest `limit` of each kind, and whether either kind holds more. */
async function latestOfEachKind(
  registry: WorkspaceHeadSource["workspaceRegistry"],
  { limit, ...pages }: Omit<ArchivePages, "background" | "pageSize"> & { limit: number },
) {
  async function latest(background: boolean): Promise<ArchivedWorkspaceRecord[]> {
    const found: ArchivedWorkspaceRecord[] = [];
    // One past the limit tells whether the kind holds more.
    const pageSize = limit + 1;
    for await (const page of restorableArchivePages(registry, { ...pages, background, pageSize })) {
      found.push(...page);
      if (found.length > limit) break;
    }
    return found;
  }
  const [user, background] = await Promise.all([latest(false), latest(true)]);
  return {
    head: [...user.slice(0, limit), ...background.slice(0, limit)],
    hasOlder: user.length > limit || background.length > limit,
  };
}

/**
 * The head's rows. `ids` holds the workspaces the last read returned. A head that leaves
 * projectless workspaces out (`includeProjectless: false`) cuts at `limit` among the rest, so a
 * client that cannot show them still sees a full head and knows when older archives remain.
 */
export function createWorkspaceHeadReader(options: {
  source: WorkspaceHeadSource;
  limit: number;
  agentsPerWorkspace: number;
  includeProjectless: boolean;
}) {
  const { source, limit, agentsPerWorkspace, includeProjectless } = options;
  let ids: ReadonlySet<string> = new Set();

  async function read(): Promise<
    CollectionSourceState<ArchivedWorkspaceHeadItem, ArchiveHeadMeta>
  > {
    const projectNames = projectNamesOf(await source.projectRegistry.list());
    const { head, hasOlder } = await latestOfEachKind(source.workspaceRegistry, {
      projectNames,
      includeProjectless,
      limit,
    });
    const agentsByWorkspace = await agentsOfWorkspaces(source.agentStorage, head);
    let cut = false;
    const items = head.map((workspace) => {
      const agents = headAgents(agentsByWorkspace.get(workspace.workspaceId)!, agentsPerWorkspace);
      cut ||= agents.cut;
      return {
        ...toArchivedWorkspacePayload({
          workspace,
          projectName: projectNameOf(workspace, projectNames),
          agents: agents.agents,
        }),
        background: workspace.background,
      };
    });
    ids = new Set(head.map((workspace) => workspace.workspaceId));
    return { items, meta: { hasOlder, complete: !hasOlder && !cut } };
  }

  return {
    read,
    /** Whether the last read listed the workspace. */
    lists: (workspaceId: string | undefined) => workspaceId !== undefined && ids.has(workspaceId),
  };
}

export type WorkspaceHeadReader = ReturnType<typeof createWorkspaceHeadReader>;

export function workspaceMutationChangesHead(
  reader: WorkspaceHeadReader,
  mutation: WorkspaceMutation,
): boolean {
  if (mutation.kind !== "upsert") return true;
  return Boolean(mutation.workspace?.archivedAt) || reader.lists(mutation.workspaceId);
}

export function projectMutationChangesHead(_mutation: ProjectMutation): boolean {
  // Rare, and a rename or removal touches every archive of the project.
  return true;
}

/** The fields a head row shows or orders its agents by. */
const ROW_AGENT_FIELDS = [
  "title",
  "provider",
  "internal",
  "background",
  "lastUserMessageAt",
  "workspaceId",
] as const satisfies readonly (keyof StoredAgentRecord)[];

/**
 * Whether an agent write can change a head row. A streaming agent writes its record on every
 * snapshot; those writes change none of the row's fields, so they never re-read the head.
 */
export function agentChangeChangesHead(
  reader: WorkspaceHeadReader,
  { previous, next }: AgentRecordChange,
): boolean {
  if (!reader.lists(previous?.workspaceId) && !reader.lists(next?.workspaceId)) return false;
  if (!previous || !next) return true;
  return ROW_AGENT_FIELDS.some((field) => previous[field] !== next[field]);
}
