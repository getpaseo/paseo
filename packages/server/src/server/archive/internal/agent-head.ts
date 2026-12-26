import { isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import type { ArchivedAgentHeadItem, ArchiveHeadMeta } from "../../messages.js";
import type {
  AgentRecordChange,
  AgentStorage,
  StoredAgentRecord,
} from "../../agent/agent-storage.js";
import type { WorkspaceRegistry } from "../../workspace-registry.js";
import type { CollectionSourceState } from "../../sync/index.js";

export interface AgentHeadSource {
  workspaceRegistry: Pick<WorkspaceRegistry, "get">;
  agentStorage: Pick<AgentStorage, "listByWorkspaces">;
}

type ArchivedAgentRecord = StoredAgentRecord & { archivedAt: string };

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function latestArchiveFirst(left: ArchivedAgentRecord, right: ArchivedAgentRecord): number {
  return compareCodeUnits(right.archivedAt, left.archivedAt) || compareCodeUnits(left.id, right.id);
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
    const records = await source.agentStorage.listByWorkspaces([workspaceId], {
      includeArchived: true,
    });
    const archived = records
      .filter(
        (record): record is ArchivedAgentRecord =>
          Boolean(record.archivedAt) &&
          !record.internal &&
          !isDelegatedAgent(record) &&
          (!record.background || workspace?.background === true),
      )
      .sort(latestArchiveFirst);
    const hasOlder = archived.length > limit;
    return {
      items: archived.slice(0, limit).map((record) => ({
        id: record.id,
        title: record.title ?? null,
        provider: record.provider,
        archivedAt: record.archivedAt,
      })),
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
