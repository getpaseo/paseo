import type { ArchivedAgentHeadItem, ArchiveHeadMeta } from "../../messages.js";
import {
  MAX_AGENT_QUERY_LIMIT,
  type AgentQueryPosition,
  type AgentQueryRow,
  type AgentRecordChange,
  type AgentStorage,
  type StoredAgentRecord,
} from "../../agent/agent-storage.js";
import type { WorkspaceRegistry } from "../../workspace-registry.js";
import type { CollectionSourceState } from "../../sync/index.js";

export interface AgentHeadSource {
  workspaceRegistry: Pick<WorkspaceRegistry, "get">;
  agentStorage: Pick<AgentStorage, "queryRows">;
}

/**
 * A workspace's latest archived agents, without subagents: they are archived with their parent
 * and belong to it. Background agents are listed only in a background workspace.
 */
export function createAgentHeadReader(options: { source: AgentHeadSource; limit: number }) {
  const { source, limit } = options;
  return async function read({
    workspaceId,
  }: {
    workspaceId: string;
  }): Promise<CollectionSourceState<ArchivedAgentHeadItem, ArchiveHeadMeta>> {
    const workspace = await source.workspaceRegistry.get(workspaceId);
    const excludeBackgroundAgents = workspace?.background !== true;
    const rows: AgentQueryRow[] = [];
    const target = limit + 1;
    let after: AgentQueryPosition | undefined;

    while (rows.length < target) {
      const batch = await source.agentStorage.queryRows({
        filter: {
          workspaceIds: [workspaceId],
          archived: "only",
          excludeSubagents: true,
          excludeBackgroundAgents,
        },
        order: { kind: "sort", specs: [{ key: "archived_at", direction: "desc" }] },
        ...(after ? { after } : {}),
        limit: Math.min(MAX_AGENT_QUERY_LIMIT, target - rows.length),
      });
      rows.push(...batch.rows);
      if (!batch.endPosition) break;
      after = batch.endPosition;
    }

    const hasOlder = rows.length > limit;
    const items: ArchivedAgentHeadItem[] = [];
    for (const row of rows.slice(0, limit)) {
      if (!row.archivedAt) continue;
      items.push({
        id: row.id,
        title: row.title ?? null,
        provider: row.provider,
        archivedAt: row.archivedAt,
      });
    }
    return {
      items,
      meta: { hasOlder, complete: !hasOlder },
    };
  };
}

/** The fields an archived agent's row shows or that decide whether it is listed. */
const ROW_FIELDS = [
  "archivedAt",
  "title",
  "provider",
  "internal",
  "background",
  "workspaceId",
] as const satisfies readonly (keyof StoredAgentRecord)[];

function sameLabels(left: StoredAgentRecord["labels"], right: StoredAgentRecord["labels"]) {
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every((key) => left[key] === right[key])
  );
}

/**
 * The workspaces whose agent head an agent write can change. Only a record that is or was
 * archived can, so a streaming agent never re-reads one.
 */
export function workspacesWhoseAgentHeadChanged({ previous, next }: AgentRecordChange): string[] {
  if (!previous?.archivedAt && !next?.archivedAt) return [];
  const changed =
    !previous ||
    !next ||
    ROW_FIELDS.some((field) => previous[field] !== next[field]) ||
    !sameLabels(previous.labels, next.labels);
  if (!changed) return [];
  const workspaceIds = new Set<string>();
  if (previous?.workspaceId) workspaceIds.add(previous.workspaceId);
  if (next?.workspaceId) workspaceIds.add(next.workspaceId);
  return [...workspaceIds];
}
