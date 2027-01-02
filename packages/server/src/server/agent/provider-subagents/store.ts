import type { AgentProvider, AgentTimelineItem } from "../agent-sdk-types.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../agent-timeline-store-types.js";
import type {
  AgentTimeline,
  DeleteAgentRecord,
  TimelineChild,
  TimelineScope,
} from "../timeline/index.js";

export type ProviderSubagentStatus = "running" | "completed" | "failed" | "canceled";

export interface ProviderSubagentDescriptor {
  id: string;
  parentAgentId: string;
  /** Direct provider-subagent parent. Null identifies a child of the managed agent. */
  parentSubagentId: string | null;
  provider: AgentProvider;
  title: string | null;
  description: string | null;
  status: ProviderSubagentStatus;
  createdAt: string;
  updatedAt: string;
  toolCallId: string | null;
  cwd: string | null;
  subtitle: string | null;
  archivedAt?: string | null;
}

export type ProviderSubagentInputEvent =
  | {
      type: "upsert";
      id: string;
      title?: string | null;
      description?: string | null;
      /**
       * Omit to keep the stored status. A presentation-only upsert says nothing about whether the
       * child is still running, and must not revert a finished one.
       */
      status?: ProviderSubagentStatus;
      toolCallId?: string | null;
      cwd?: string | null;
      subtitle?: string | null;
      parentSubagentId?: string | null;
      timestamp?: string;
    }
  | {
      type: "timeline";
      id: string;
      item: AgentTimelineItem;
      timestamp?: string;
    }
  | { type: "remove"; id: string };

export type ProviderSubagentStoreEvent =
  | { type: "upsert"; subagent: ProviderSubagentDescriptor }
  | {
      type: "timeline";
      parentAgentId: string;
      subagentId: string;
      provider: AgentProvider;
      row: AgentTimelineRow;
      epoch: string;
    }
  | { type: "remove"; parentAgentId: string; subagentId: string };

function childScope(parentAgentId: string, subagentId: string): TimelineScope {
  return { agentId: parentAgentId, subagentId };
}

/**
 * Sticky upsert semantics for a descriptor field: an omitted value preserves what is stored, an
 * explicit `null` clears it. Providers observe these fields incrementally, so a partial upsert
 * must never blank fields it says nothing about.
 */
function stickyField<T>(next: T | undefined, previous: T | null | undefined): T | null {
  return next === undefined ? (previous ?? null) : next;
}

const TIMELINE_BATCH_CHUNK_SIZE = 64;

interface ProviderSubagentHistoryEntry {
  provider: AgentProvider;
  event: ProviderSubagentInputEvent;
}

type HistoryEventDecision =
  | { kind: "apply"; entry: ProviderSubagentHistoryEntry }
  | { kind: "settle"; id: string; entry: ProviderSubagentHistoryEntry }
  | { kind: "ignore" };

function classifyHistoryEvent(
  entry: ProviderSubagentHistoryEntry,
  held: ReadonlyMap<string, TimelineChild>,
  settleRunning: boolean,
): HistoryEventDecision {
  const { provider, event } = entry;
  const child = held.get(event.id);
  if (!child) return { kind: "apply", entry };
  if (!settleRunning || child.descriptor?.status !== "running") return { kind: "ignore" };
  if (event.type !== "upsert" || !event.status) return { kind: "ignore" };
  const { id, status, subtitle } = event;
  return {
    kind: "settle",
    id,
    entry: { provider, event: { type: "upsert", id, status, subtitle } },
  };
}

export interface ProviderSubagentHistoryIngestor {
  push(entry: ProviderSubagentHistoryEntry): Promise<void>;
  flush(): Promise<ProviderSubagentStoreEvent[]>;
}

/**
 * Applies provider child events to the parent's timeline, which stores each child's descriptor,
 * history and retirement next to the parent's own history.
 */
export class ProviderSubagentStore {
  constructor(private readonly timeline: AgentTimeline) {}

  /** Resolves null when the event belongs to a retired child; nothing is recorded. */
  async apply(
    parentAgentId: string,
    provider: AgentProvider,
    event: ProviderSubagentInputEvent,
  ): Promise<ProviderSubagentStoreEvent | null> {
    const scope = childScope(parentAgentId, event.id);
    if (event.type === "remove") {
      if (!(await this.timeline.removeChild(scope))) return null;
      return { type: "remove", parentAgentId, subagentId: event.id };
    }

    if (event.type === "timeline") {
      const commits = await this.timeline.recordChildEntries(scope, [
        { item: event.item, provider, timestamp: event.timestamp },
      ]);
      if (!commits) return null;
      const [{ row, epoch }] = commits;
      return {
        type: "timeline",
        parentAgentId,
        subagentId: event.id,
        provider,
        row,
        epoch,
      };
    }

    const subagent = await this.timeline.recordChild(scope, (previous) => {
      const timestamp = event.timestamp ?? new Date().toISOString();
      const status = event.status ?? previous?.status ?? "running";
      // Resuming a child clears archivedAt; late or terminal upserts preserve it.
      const archivedAt = event.status === "running" ? null : (previous?.archivedAt ?? null);
      return {
        id: event.id,
        parentAgentId,
        provider,
        title: stickyField(event.title, previous?.title),
        description: stickyField(event.description, previous?.description),
        status,
        createdAt: previous?.createdAt ?? timestamp,
        updatedAt: timestamp,
        toolCallId: stickyField(event.toolCallId, previous?.toolCallId),
        cwd: stickyField(event.cwd, previous?.cwd),
        subtitle: stickyField(event.subtitle, previous?.subtitle),
        parentSubagentId: stickyField(event.parentSubagentId, previous?.parentSubagentId),
        archivedAt,
      };
    });
    return subagent ? { type: "upsert", subagent } : null;
  }

  /**
   * Commits a batch of timeline items for one child in a single timeline transaction.
   * Resolves an empty array when the child is retired or `items` is empty.
   */
  applyTimelineBatch(
    parentAgentId: string,
    provider: AgentProvider,
    subagentId: string,
    items: readonly { item: AgentTimelineItem; timestamp?: string }[],
  ): Promise<ProviderSubagentStoreEvent[]> {
    return this.writeTimelineItems({
      parentAgentId,
      provider,
      subagentId,
      items,
      collectUpdates: true,
    });
  }

  private async writeTimelineItems(input: {
    parentAgentId: string;
    provider: AgentProvider;
    subagentId: string;
    items: readonly { item: AgentTimelineItem; timestamp?: string }[];
    collectUpdates: boolean;
  }): Promise<ProviderSubagentStoreEvent[]> {
    const { parentAgentId, provider, subagentId, items, collectUpdates } = input;
    if (items.length === 0) return [];
    const scope = childScope(parentAgentId, subagentId);
    const commits = await this.timeline.recordChildEntries(
      scope,
      items.map((entry) => ({ item: entry.item, provider, timestamp: entry.timestamp })),
    );
    if (!commits || !collectUpdates) return [];
    return commits.map(({ row, epoch }) => ({
      type: "timeline" as const,
      parentAgentId,
      subagentId,
      provider,
      row,
      epoch,
    }));
  }

  /**
   * Groups consecutive timeline events for the same `(provider, id)` into `writeTimelineItems`
   * transactions while applying non-timeline events in exact order. When `maxTimelineChunkSize` is
   * set, long timeline runs flush incrementally instead of buffering in memory.
   */
  private createBatchWriter(
    parentAgentId: string,
    options: { collectUpdates: boolean; maxTimelineChunkSize?: number },
  ): ProviderSubagentHistoryIngestor {
    const updates: ProviderSubagentStoreEvent[] = [];
    let pending: {
      provider: AgentProvider;
      subagentId: string;
      items: Array<{ item: AgentTimelineItem; timestamp?: string }>;
    } | null = null;

    const flushPendingTimeline = async (): Promise<void> => {
      if (!pending || pending.items.length === 0) {
        pending = null;
        return;
      }
      const { provider, subagentId, items } = pending;
      pending = null;
      const committed = await this.writeTimelineItems({
        parentAgentId,
        provider,
        subagentId,
        items,
        collectUpdates: options.collectUpdates,
      });
      for (const update of committed) updates.push(update);
    };

    return {
      push: async ({ provider, event }) => {
        if (event.type === "timeline") {
          if (pending && (pending.provider !== provider || pending.subagentId !== event.id)) {
            await flushPendingTimeline();
          }
          pending ??= { provider, subagentId: event.id, items: [] };
          pending.items.push({ item: event.item, timestamp: event.timestamp });
          if (
            options.maxTimelineChunkSize !== undefined &&
            pending.items.length >= options.maxTimelineChunkSize
          ) {
            await flushPendingTimeline();
          }
          return;
        }
        await flushPendingTimeline();
        const update = await this.apply(parentAgentId, provider, event);
        if (options.collectUpdates && update) updates.push(update);
      },
      flush: async () => {
        await flushPendingTimeline();
        return updates;
      },
    };
  }

  /**
   * Applies a sequence of provider child events in exact order while coalescing consecutive
   * timeline events for the same `(provider, id)` into a single `recordChildEntries` transaction.
   */
  async applyBatch(
    parentAgentId: string,
    events: readonly { provider: AgentProvider; event: ProviderSubagentInputEvent }[],
  ): Promise<ProviderSubagentStoreEvent[]> {
    const writer = this.createBatchWriter(parentAgentId, { collectUpdates: true });
    for (const entry of events) {
      await writer.push(entry);
    }
    return writer.flush();
  }

  /**
   * Returns a predicate backed by the store's held-child rule so callers that must defer writes
   * (such as reconciliation) can drop already-held child history before buffering it. Callers
   * still apply retained events through `applyHistory` so commit-time state is re-checked.
   */
  async createHistoryFilter(
    parentAgentId: string,
    options?: { settleRunning?: boolean },
  ): Promise<(entry: ProviderSubagentHistoryEntry) => boolean> {
    const held = new Map(
      (await this.timeline.listChildren(parentAgentId)).map((child) => [child.subagentId, child]),
    );
    const settleRunning = options?.settleRunning === true;
    return (entry) => classifyHistoryEvent(entry, held, settleRunning).kind !== "ignore";
  }

  /**
   * Streams child events from a provider history read into the timeline in bounded chunks so large
   * child transcripts never buffer their full history or committed rows in memory.
   */
  async createHistoryIngestor(
    parentAgentId: string,
    options?: { settleRunning?: boolean; collectUpdates?: boolean },
  ): Promise<ProviderSubagentHistoryIngestor> {
    const collectUpdates = options?.collectUpdates !== false;
    const settleRunning = options?.settleRunning === true;
    const held = new Map(
      (await this.timeline.listChildren(parentAgentId)).map((child) => [child.subagentId, child]),
    );
    const settlements = new Map<string, ProviderSubagentHistoryEntry>();
    const writer = this.createBatchWriter(parentAgentId, {
      collectUpdates,
      maxTimelineChunkSize: TIMELINE_BATCH_CHUNK_SIZE,
    });

    return {
      push: async (entry) => {
        const decision = classifyHistoryEvent(entry, held, settleRunning);
        if (decision.kind === "ignore") return;
        if (decision.kind === "settle") {
          settlements.set(decision.id, decision.entry);
          return;
        }
        await writer.push(decision.entry);
      },
      flush: async () => {
        for (const entry of settlements.values()) {
          await writer.push(entry);
        }
        settlements.clear();
        return writer.flush();
      },
    };
  }

  /**
   * Applies the child events of a provider history read. Children the parent already holds,
   * listed or retired, keep what is stored: like the parent's, their owned history is never
   * changed. With `settleRunning` the caller knows no child can still be running, as before a
   * reopened session is subscribed, so one stored as running takes the status the history
   * ends on.
   */
  async applyHistory(
    parentAgentId: string,
    events: readonly { provider: AgentProvider; event: ProviderSubagentInputEvent }[],
    options?: { settleRunning?: boolean },
  ): Promise<ProviderSubagentStoreEvent[]> {
    if (events.length === 0) return [];
    const ingestor = await this.createHistoryIngestor(parentAgentId, options);
    for (const entry of events) {
      await ingestor.push(entry);
    }
    return ingestor.flush();
  }

  /** The parent's listed children, oldest first. Retired children are not listed. */
  async list(
    parentAgentId: string,
    options?: { includeArchived?: boolean; ids?: ReadonlySet<string> },
  ): Promise<ProviderSubagentDescriptor[]> {
    const includeArchived = options?.includeArchived === true;
    return (await this.timeline.listChildren(parentAgentId, options?.ids))
      .flatMap((child) => {
        if (child.retired || !child.descriptor) return [];
        if (!includeArchived && child.descriptor.archivedAt != null) return [];
        return [child.descriptor];
      })
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async get(parentAgentId: string, subagentId: string): Promise<ProviderSubagentDescriptor | null> {
    return (
      (
        await this.list(parentAgentId, {
          includeArchived: true,
          ids: new Set([subagentId]),
        })
      )[0] ?? null
    );
  }

  /**
   * Archives finished children under `parentAgentId` in one timeline commit, skipping any still
   * `"running"`. Returns archived entries, skipped running IDs, and upsert events to broadcast.
   */
  async archiveFinished(
    parentAgentId: string,
    options?: {
      subagentIds?: readonly string[];
      parentSubagentId?: string | null;
      archivedAt?: string;
    },
  ): Promise<{
    archived: Array<{ subagentId: string; archivedAt: string }>;
    skippedIds: string[];
    events: Array<Extract<ProviderSubagentStoreEvent, { type: "upsert" }>>;
  }> {
    const requestedIds = options?.subagentIds ? new Set(options.subagentIds) : null;
    const filterParent = options?.parentSubagentId !== undefined;
    const stamp = options?.archivedAt ?? new Date().toISOString();
    return this.timeline.updateChildren(parentAgentId, (children) => {
      const updates: Array<{ subagentId: string; descriptor: ProviderSubagentDescriptor }> = [];
      const archived: Array<{ subagentId: string; archivedAt: string }> = [];
      const skippedIds: string[] = [];
      const events: Array<Extract<ProviderSubagentStoreEvent, { type: "upsert" }>> = [];
      const ordered = children
        .flatMap((child) => (!child.retired && child.descriptor ? [child.descriptor] : []))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
      for (const descriptor of ordered) {
        if (requestedIds && !requestedIds.has(descriptor.id)) continue;
        if (filterParent && (descriptor.parentSubagentId ?? null) !== options?.parentSubagentId) {
          continue;
        }
        if (descriptor.status === "running") {
          skippedIds.push(descriptor.id);
          continue;
        }
        if (descriptor.archivedAt != null) {
          archived.push({ subagentId: descriptor.id, archivedAt: descriptor.archivedAt });
          continue;
        }
        const next: ProviderSubagentDescriptor = { ...descriptor, archivedAt: stamp };
        updates.push({ subagentId: descriptor.id, descriptor: next });
        archived.push({ subagentId: descriptor.id, archivedAt: stamp });
        events.push({ type: "upsert", subagent: next });
      }
      return { updates, result: { archived, skippedIds, events } };
    });
  }

  fetchTimeline(
    parentAgentId: string,
    subagentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    return this.timeline.fetch(childScope(parentAgentId, subagentId), options);
  }

  /** Deletes the parent's history and every child's, retired children included. */
  async deleteParent(
    parentAgentId: string,
    deleteRecord?: DeleteAgentRecord,
  ): Promise<ProviderSubagentStoreEvent[]> {
    const listed = await this.list(parentAgentId, { includeArchived: true });
    await this.timeline.delete({ agentId: parentAgentId }, deleteRecord);
    return listed.map((child) => ({ type: "remove", parentAgentId, subagentId: child.id }));
  }
}
