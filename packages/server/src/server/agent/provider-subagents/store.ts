import type { AgentProvider, AgentTimelineItem, HeldProviderSubagent } from "../agent-sdk-types.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../agent-timeline-store-types.js";
import type { AgentTimeline, TimelineScope } from "../timeline/index.js";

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

// Rows read from a held child's tail to find its newest message. Tool rows can follow the last
// message; without one in this window the provider reads that child's history in full.
const HELD_TAIL_ROWS = 200;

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
  async applyTimelineBatch(
    parentAgentId: string,
    provider: AgentProvider,
    subagentId: string,
    items: readonly { item: AgentTimelineItem; timestamp?: string }[],
  ): Promise<ProviderSubagentStoreEvent[]> {
    if (items.length === 0) return [];
    const scope = childScope(parentAgentId, subagentId);
    const commits = await this.timeline.recordChildEntries(
      scope,
      items.map((entry) => ({ item: entry.item, provider, timestamp: entry.timestamp })),
    );
    if (!commits) return [];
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
   * Applies a sequence of provider child events in exact order while coalescing consecutive
   * timeline events for the same `(provider, id)` into a single `recordChildEntries` transaction.
   */
  async applyBatch(
    parentAgentId: string,
    events: readonly { provider: AgentProvider; event: ProviderSubagentInputEvent }[],
  ): Promise<ProviderSubagentStoreEvent[]> {
    const updates: ProviderSubagentStoreEvent[] = [];
    for (let index = 0; index < events.length; ) {
      const current = events[index];
      if (current.event.type === "timeline") {
        const subagentId = current.event.id;
        const provider = current.provider;
        const items: Array<{ item: AgentTimelineItem; timestamp?: string }> = [];
        while (index < events.length) {
          const candidate = events[index];
          if (
            candidate.provider !== provider ||
            candidate.event.type !== "timeline" ||
            candidate.event.id !== subagentId
          )
            break;
          items.push({ item: candidate.event.item, timestamp: candidate.event.timestamp });
          index += 1;
        }
        const committed = await this.applyTimelineBatch(parentAgentId, provider, subagentId, items);
        updates.push(...committed);
        continue;
      }
      const update = await this.apply(parentAgentId, current.provider, current.event);
      if (update) updates.push(update);
      index += 1;
    }
    return updates;
  }

  /**
   * Applies the child events of a provider history read. Children the parent already holds,
   * listed or retired, are skipped: like the parent's, their owned history is never changed.
   */
  async applyHistory(
    parentAgentId: string,
    events: readonly { provider: AgentProvider; event: ProviderSubagentInputEvent }[],
  ): Promise<ProviderSubagentStoreEvent[]> {
    const held = new Set(
      (await this.timeline.listChildren(parentAgentId)).map((child) => child.subagentId),
    );
    const filtered = events.filter(({ event }) => !held.has(event.id));
    return this.applyBatch(parentAgentId, filtered);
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

  /**
   * The children the parent holds, retired ones included, with the newest provider message each
   * one recorded, so a resuming provider continues after it instead of replaying the history.
   * A child with no recorded message is left out.
   */
  async held(parentAgentId: string): Promise<HeldProviderSubagent[]> {
    const held: HeldProviderSubagent[] = [];
    for (const child of await this.timeline.listChildren(parentAgentId)) {
      const lastMessageId = await this.lastMessageId(parentAgentId, child.subagentId);
      if (lastMessageId) held.push({ id: child.subagentId, lastMessageId });
    }
    return held;
  }

  private async lastMessageId(parentAgentId: string, subagentId: string): Promise<string | null> {
    const { rows } = await this.timeline.fetch(childScope(parentAgentId, subagentId), {
      direction: "tail",
      limit: HELD_TAIL_ROWS,
    });
    for (let index = rows.length - 1; index >= 0; index--) {
      const { item } = rows[index];
      if ((item.type === "assistant_message" || item.type === "user_message") && item.messageId) {
        return item.messageId;
      }
    }
    return null;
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
  async deleteParent(parentAgentId: string): Promise<ProviderSubagentStoreEvent[]> {
    const listed = await this.list(parentAgentId, { includeArchived: true });
    await this.timeline.delete({ agentId: parentAgentId });
    return listed.map((child) => ({ type: "remove", parentAgentId, subagentId: child.id }));
  }
}
