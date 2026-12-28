// Zero-Zod descriptors for the resources the daemon ships. Only type imports from messages.ts.
import type {
  ArchivedAgentHeadItem,
  ArchivedWorkspaceHeadItem,
  ArchiveHeadMeta,
  QueuedAgentMessagePayload,
} from "../messages.js";
import type { ScheduleSummary } from "../schedule/types.js";
import { defineSyncCollection } from "./descriptor.js";

/** One agent's message queue, in delivery order, plus whether it waits for the next prompt. */
export const AgentQueueCollection = defineSyncCollection<
  "agent.queue",
  { agentId: string },
  QueuedAgentMessagePayload,
  { held: boolean }
>({
  prefix: "agent.queue",
  key: ({ agentId }) => agentId,
  itemId: (item) => item.id,
  compare: (left, right) => left.seq - right.seq,
});

/** Archives each head holds per kind: user-archived and background workspaces, or agents. */
export const ARCHIVE_HEAD_LIMIT = 100;

function newestArchiveFirst<T extends { archivedAt: string }>(id: (item: T) => string) {
  return (left: T, right: T) =>
    right.archivedAt.localeCompare(left.archivedAt) || id(left).localeCompare(id(right));
}

/** The latest archived workspaces of a host: up to 100 the user archived and 100 background. */
export const ArchivedWorkspaceHead = defineSyncCollection<
  "workspace.archive",
  Record<string, never>,
  ArchivedWorkspaceHeadItem,
  ArchiveHeadMeta
>({
  prefix: "workspace.archive",
  key: () => "head",
  itemId: (item) => item.workspaceId,
  compare: newestArchiveFirst((item) => item.workspaceId),
});

/** The latest 100 archived agents of one workspace, without subagents. */
export const ArchivedAgentHead = defineSyncCollection<
  "agent.archive",
  { workspaceId: string },
  ArchivedAgentHeadItem,
  ArchiveHeadMeta
>({
  prefix: "agent.archive",
  key: ({ workspaceId }) => workspaceId,
  itemId: (item) => item.id,
  compare: newestArchiveFirst((item) => item.id),
});

/** Live (`active` and `paused`) agent heartbeats on a host. */
export const LiveHeartbeatCollection = defineSyncCollection<
  "heartbeat.live",
  Record<string, never>,
  ScheduleSummary
>({
  prefix: "heartbeat.live",
  key: () => "host",
  itemId: (schedule) => schedule.id,
  compare: (left, right) =>
    left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
});
