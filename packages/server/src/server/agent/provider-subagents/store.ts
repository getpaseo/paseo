import type { AgentProvider, AgentTimelineItem } from "../agent-sdk-types.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../agent-timeline-store-types.js";
import type { AgentTimeline, TimelineCommit, TimelineScope } from "../timeline/index.js";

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

export interface ProviderSubagentHistoryEvent {
  provider: AgentProvider;
  event: ProviderSubagentInputEvent;
}

/** Receives store updates inside the timeline's write queue, in the order they are stored. */
export type ProviderSubagentPublish = (update: ProviderSubagentStoreEvent) => void;

export interface ProviderSubagentHistoryOptions {
  /** Whether the parent's current runtime reports the child running. */
  ownedLive: (subagentId: string) => boolean;
  publish?: ProviderSubagentPublish;
}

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

function upsertPublisher(publish: ProviderSubagentPublish | undefined): {
  publish?: (subagent: ProviderSubagentDescriptor) => void;
} {
  return { publish: publish && ((subagent) => publish({ type: "upsert", subagent })) };
}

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

  /**
   * Resolves null when the event belongs to a retired child; nothing is recorded. `publish`
   * receives the update in write order; see `AgentTimeline.recordChild`.
   */
  async apply(
    parentAgentId: string,
    provider: AgentProvider,
    event: ProviderSubagentInputEvent,
    options: { publish?: ProviderSubagentPublish } = {},
  ): Promise<ProviderSubagentStoreEvent | null> {
    const { publish } = options;
    const scope = childScope(parentAgentId, event.id);
    if (event.type === "remove") {
      const removed: ProviderSubagentStoreEvent = {
        type: "remove",
        parentAgentId,
        subagentId: event.id,
      };
      const published = publish && (() => publish(removed));
      return (await this.timeline.removeChild(scope, { publish: published })) ? removed : null;
    }

    if (event.type === "timeline") {
      const toUpdate = ([{ row, epoch }]: TimelineCommit[]): ProviderSubagentStoreEvent => ({
        type: "timeline",
        parentAgentId,
        subagentId: event.id,
        provider,
        row,
        epoch,
      });
      const commits = await this.timeline.recordChildEntries(
        scope,
        [{ item: event.item, provider, timestamp: event.timestamp }],
        { publish: publish && ((recorded) => publish(toUpdate(recorded))) },
      );
      return commits ? toUpdate(commits) : null;
    }

    const subagent = await this.timeline.recordChild(
      scope,
      (previous) => {
        const timestamp = event.timestamp ?? new Date().toISOString();
        return {
          id: event.id,
          parentAgentId,
          provider,
          title: stickyField(event.title, previous?.title),
          description: stickyField(event.description, previous?.description),
          status: event.status ?? previous?.status ?? "running",
          createdAt: previous?.createdAt ?? timestamp,
          updatedAt: timestamp,
          toolCallId: stickyField(event.toolCallId, previous?.toolCallId),
          cwd: stickyField(event.cwd, previous?.cwd),
          subtitle: stickyField(event.subtitle, previous?.subtitle),
          parentSubagentId: stickyField(event.parentSubagentId, previous?.parentSubagentId),
        };
      },
      upsertPublisher(publish),
    );
    return subagent ? { type: "upsert", subagent } : null;
  }

  /**
   * Applies the child events of a provider history read. Children the parent does not hold are
   * imported. Children it already holds, listed or retired, keep their owned history; see
   * `settleHeld` for the one status change the history may still make.
   */
  async applyHistory(
    parentAgentId: string,
    events: readonly ProviderSubagentHistoryEvent[],
    options: ProviderSubagentHistoryOptions,
  ): Promise<ProviderSubagentStoreEvent[]> {
    const held = new Set(
      (await this.timeline.listChildren(parentAgentId)).map((child) => child.subagentId),
    );
    const updates: ProviderSubagentStoreEvent[] = [];
    for (const { provider, event } of events) {
      if (held.has(event.id)) continue;
      const update = await this.apply(parentAgentId, provider, event, options);
      if (update) updates.push(update);
    }
    updates.push(
      ...(await this.settleHeld(
        parentAgentId,
        events.filter(({ event }) => held.has(event.id)),
        options,
      )),
    );
    return updates;
  }

  /**
   * Ends held children the store still lists as running when the provider history ends them. A
   * runtime that stopped without reporting its children's end, such as a daemon quitting for an
   * update, leaves them running; the provider history records how they ended.
   *
   * Only the status changes, and only when all of these hold at the write: the stored child is
   * running, `ownedLive` says no live runtime reports it, and the last status the history reports
   * for it is completed, failed or canceled. A history without a final status says nothing, so the
   * child stays running. The child's rows are never changed.
   */
  async settleHeld(
    parentAgentId: string,
    events: readonly ProviderSubagentHistoryEvent[],
    options: ProviderSubagentHistoryOptions,
  ): Promise<ProviderSubagentStoreEvent[]> {
    const { ownedLive, publish } = options;
    const endings = new Map<string, { status: ProviderSubagentStatus; timestamp?: string }>();
    for (const { event } of events) {
      if (event.type !== "upsert" || event.status === undefined) continue;
      endings.set(event.id, { status: event.status, timestamp: event.timestamp });
    }
    const updates: ProviderSubagentStoreEvent[] = [];
    for (const [subagentId, ending] of endings) {
      if (ending.status === "running") continue;
      const subagent = await this.timeline.recordChild(
        childScope(parentAgentId, subagentId),
        (previous) => {
          if (previous?.status !== "running" || ownedLive(subagentId)) return null;
          return {
            ...previous,
            status: ending.status,
            updatedAt: ending.timestamp ?? new Date().toISOString(),
          };
        },
        upsertPublisher(publish),
      );
      if (subagent) updates.push({ type: "upsert", subagent });
    }
    return updates;
  }

  /** The parent's listed children, oldest first. Retired children are not listed. */
  async list(parentAgentId: string): Promise<ProviderSubagentDescriptor[]> {
    return (await this.timeline.listChildren(parentAgentId))
      .flatMap((child) => (!child.retired && child.descriptor ? [child.descriptor] : []))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async get(parentAgentId: string, subagentId: string): Promise<ProviderSubagentDescriptor | null> {
    return (await this.list(parentAgentId)).find((child) => child.id === subagentId) ?? null;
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
    const listed = await this.list(parentAgentId);
    await this.timeline.delete({ agentId: parentAgentId });
    return listed.map((child) => ({ type: "remove", parentAgentId, subagentId: child.id }));
  }
}
