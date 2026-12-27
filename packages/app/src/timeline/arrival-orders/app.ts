import {
  createSetAgentInitializing,
  fetchWithAgentInitialization,
} from "@/hooks/use-agent-initialization";
import { type DirectoryCheckpointStorage, DirectorySync } from "@/runtime/directory-sync";
import type { CachedTimeline } from "@/runtime/replica-cache";
import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import type { StreamItem } from "@/types/stream";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  type ProjectedTimelineForwardFetchPlan,
  planTimelineTailFetch,
} from "../timeline-sync-plan";
import {
  createTimelineReplica,
  createViewedTimelineOwner,
  type TimelineReplicaStorage,
  type TimelineResponseApplyOptions,
  type TimelineResponsePayload,
  type ViewedTimelineOwner,
} from "../viewed-timeline-sync";
import { AGENT_ID, type LiveMessage, type TimelinePosition } from "./daemon";
import type { ReadableRow } from "./exchanges";

/** A phone reads its saved copy at once. A browser's storage can only answer later. */
export type Device = "phone" | "browser";

export interface HeldRow extends ReadableRow {
  id: string;
}

export interface HeldChat {
  rows: HeldRow[];
  /** The history before this position is known to exist and was not loaded. */
  olderBefore: number | null;
  /** The end of the loaded history. The next read asks only for what follows it. */
  loadedEnd: TimelinePosition | null;
}

export interface SubscribeAnswer {
  isCurrent: boolean;
  agent: AgentSnapshotPayload;
}

export interface SubscribeRequest {
  /** Where the app says its copy ends. */
  position: TimelinePosition | null;
  answer(answer: SubscribeAnswer): void;
}

export interface PageRequest {
  plan: ProjectedTimelineForwardFetchPlan;
  /** The app drops this page if more rows follow it, and loads the latest rows instead. */
  replacedWhenLonger: boolean;
  answer(page: TimelineResponsePayload): void;
}

interface Launch {
  device: Device;
  saved: CachedTimeline | null;
  /** The agent as it was when the copy was saved. */
  agent: AgentSnapshotPayload | null;
}

let launches = 0;

/**
 * The app with one chat open: the real session store, chat cache owner, sync and agent directory,
 * wired the way `session-context.tsx` and `host-runtime.ts` wire them. Its three outside worlds
 * (the socket, the disk and the screen) are held here for the simulation to move.
 */
export class SimulatedApp {
  private readonly serverId = `simulated-host-${(launches += 1)}`;
  private readonly paints = createManualAfterPaintScheduler();
  private readonly directory: DirectorySync;
  private readonly owner: ViewedTimelineOwner;
  private readonly errors: unknown[] = [];
  private pages: PageRequest[] = [];
  private subscription: SubscribeRequest | null = null;
  private savedCopy: CachedTimeline | null;
  private readonly receivedRows = new Set<number>();
  /** A page took loaded rows off the screen although it brought none the app had not received. */
  droppedRowsForNothing = false;

  constructor(private readonly launch: Launch) {
    this.savedCopy = launch.saved;
    useSessionStore.getState().initializeSession(this.serverId, null);
    this.directory = new DirectorySync(
      this.serverId,
      { markAgentLoading() {}, markAgentReady() {}, markAgentError() {} },
      this.savedDirectory(),
    );
    this.owner = this.createOwner();
  }

  /** Shows the chat before the socket is up, as a reload does. */
  open(): void {
    this.owner.replaceVisibleAgentIds("screen", [AGENT_ID]);
  }

  connect(): void {
    this.owner.setConnected(true);
  }

  disconnect(): void {
    this.owner.setConnected(false);
    useSessionStore.getState().setInitializingAgents(this.serverId, new Map());
    this.subscription = null;
    this.pages = [];
  }

  close(): void {
    this.owner.dispose();
    useSessionStore.getState().clearSession(this.serverId);
  }

  get subscribeRequest(): SubscribeRequest | null {
    return this.subscription;
  }

  get pageRequest(): PageRequest | null {
    return this.pages[0] ?? null;
  }

  get awaitsPaint(): boolean {
    return this.paints.scheduledCount() > 0;
  }

  paint(): void {
    this.paints.run();
  }

  receive({ agentId, event, seq, seqStart, epoch, timestamp }: LiveMessage): void {
    if (seq !== undefined) this.receivedRows.add(seq);
    this.owner.applyStreamEvent(agentId, {
      event,
      seq,
      seqStart,
      epoch,
      timestamp: new Date(timestamp),
    });
  }

  receiveAgent(agent: AgentSnapshotPayload): void {
    this.directory.acceptFetchedAgent({ agent, project: null });
  }

  /** Stands in for the timer that applies queued live rows. */
  applyQueuedRows(): void {
    this.owner.flushStreamAgent(AGENT_ID);
  }

  held(): HeldChat {
    this.assertCaughtUp();
    const session = useSessionStore.getState().sessions[this.serverId];
    const timeline = selectAgentTimelineState(session, AGENT_ID);
    const settled = timeline.status === "cold" ? [] : timeline.items;
    const synced = timeline.status === "synced";
    return readChat({
      items: [...settled, ...(session?.agentStreamHead.get(AGENT_ID) ?? [])],
      range: synced ? timeline.range : null,
      hasOlder: synced && timeline.older === "available",
    });
  }

  /** What the device keeps for the next launch. */
  saved(): CachedTimeline | null {
    return this.savedCopy;
  }

  private loadedRange() {
    const session = useSessionStore.getState().sessions[this.serverId];
    return selectAgentTimelineState(session, AGENT_ID).range;
  }

  private assertCaughtUp(): void {
    if (this.errors.length > 0) {
      throw new Error("The app reported an error", { cause: this.errors[0] });
    }
    const status = this.owner.getAgentTimelineStatus(AGENT_ID);
    if (status !== "ready") throw new Error(`The app never caught up, it is still ${status}`);
  }

  private savedDirectory(): DirectoryCheckpointStorage {
    const agent = this.launch.agent && normalizeAgentSnapshot(this.launch.agent, this.serverId);
    return {
      readAgent: async () => (agent ? { ...agent, projectPlacement: null } : undefined),
      readWorkspace: async () => undefined,
      readDirectory: async () => ({
        agents: new Map(),
        workspaces: new Map(),
        projects: new Map(),
      }),
      commitDirectoryMutations() {},
    };
  }

  private savedTimelines(): TimelineReplicaStorage {
    const storage: TimelineReplicaStorage = {
      readTimeline: async () => this.savedCopy ?? undefined,
      commitTimeline: (_serverId, _agentId, timeline) => {
        this.savedCopy = timeline;
      },
    };
    if (this.launch.device === "phone") storage.readTimelineSync = () => this.savedCopy;
    return storage;
  }

  private createOwner(): ViewedTimelineOwner {
    const { directory, serverId } = this;
    const setAgentInitializing = createSetAgentInitializing(
      serverId,
      useSessionStore.getState().setInitializingAgents,
    );
    return createViewedTimelineOwner({
      serverId,
      replica: createTimelineReplica({
        serverId,
        storage: this.savedTimelines(),
        prepareAgent: (agentId) => directory.prepareAgentRoute(agentId),
      }),
      replaceDemandedAgentIds: (agentIds) => directory.setAgentRouteDemand(agentIds),
      applyTurnLiveness: (agentId, transitions) =>
        directory.applyAgentTurnLiveness(agentId, transitions),
      ports: {
        afterPaint: this.paints,
        canCheckFreshness: () => true,
        observe: (agentIds, cursors) => this.subscribe(agentIds, cursors),
        fetchPage: (agentId, request, options) =>
          fetchWithAgentInitialization({
            serverId,
            agentId,
            direction: request.direction,
            setAgentInitializing,
            fetch: async () => {
              const { page, outcome } = await this.loadPage(request, options);
              return { hasNewer: page.hasNewer, endCursor: page.endCursor, outcome };
            },
          }),
        fetchLatestTail: async () => {
          await this.loadPage(planTimelineTailFetch());
        },
        reportError: (error) => this.errors.push(error),
      },
    });
  }

  private subscribe(
    agentIds: string[],
    cursors: Record<string, TimelinePosition> | undefined,
  ): { ready: Promise<SubscriptionReady>; release: () => Promise<void> } {
    const keepAgents = this.directory.captureSubscribedAgents(agentIds);
    const ready = new Promise<SubscriptionReady>((resolve) => {
      const position = cursors?.[AGENT_ID] ?? null;
      this.subscription = {
        position,
        answer: ({ isCurrent, agent }) => {
          this.subscription = null;
          if (!position) return resolve({});
          resolve({
            timelines: { [AGENT_ID]: isCurrent ? "current" : "behind" },
            agents: isCurrent ? { [AGENT_ID]: agent } : {},
          });
        },
      };
    }).then((answer) => {
      if (answer.agents) keepAgents(answer.agents);
      return answer;
    });
    return { ready, release: async () => undefined };
  }

  private async loadPage(
    plan: ProjectedTimelineForwardFetchPlan,
    options?: TimelineResponseApplyOptions,
  ) {
    const keepAgents = this.directory.captureSubscribedAgents([AGENT_ID]);
    const page = await new Promise<TimelineResponsePayload>((resolve) => {
      const request: PageRequest = {
        plan,
        replacedWhenLonger: options?.discardOnOverflow === true,
        answer: (answered) => {
          this.pages = this.pages.filter((pending) => pending !== request);
          resolve(answered);
        },
      };
      this.pages.push(request);
    });
    if (page.agent) keepAgents({ [AGENT_ID]: page.agent });
    const before = this.loadedRange();
    let receivedUpTo = before?.endSeq ?? 0;
    while (this.receivedRows.has(receivedUpTo + 1)) receivedUpTo += 1;
    const outcome = this.owner.applyTimelineResponse(page, options);
    const after = this.loadedRange();
    if (before && page.window.maxSeq <= receivedUpTo && after?.startSeq !== before.startSeq) {
      this.droppedRowsForNothing = true;
    }
    if (outcome === "stale") throw new Error("No exchange rewinds, so no page can be stale");
    return { page, outcome };
  }
}

interface SubscriptionReady {
  timelines?: Record<string, "current" | "behind">;
  agents?: Record<string, AgentSnapshotPayload>;
}

export function readSavedChat(timeline: CachedTimeline): HeldChat {
  return readChat(timeline);
}

function readChat({
  items,
  range,
  hasOlder,
}: Pick<CachedTimeline, "items" | "range" | "hasOlder">): HeldChat {
  return {
    rows: items.map(readStreamItem),
    olderBefore: hasOlder && range ? range.startSeq : null,
    loadedEnd: range && { epoch: range.epoch, seq: range.endSeq },
  };
}

function readStreamItem(item: StreamItem): HeldRow {
  const { id } = item;
  switch (item.kind) {
    case "user_message":
      return { id, kind: "prompt", text: item.text };
    case "thought":
      return { id, kind: "thought", text: item.text };
    case "assistant_message":
      return { id, kind: "reply", text: item.text };
    case "tool_call": {
      if (item.payload.source !== "agent") throw new Error("No exchange runs orchestrator tools");
      const { agentMessage, callId, status } = item.payload.data;
      if (agentMessage) return { id, kind: "agent message", text: agentMessage.text };
      return { id, kind: "tool", text: `${callId} ${status}` };
    }
    default:
      throw new Error(`No exchange shows a ${item.kind} row`);
  }
}
