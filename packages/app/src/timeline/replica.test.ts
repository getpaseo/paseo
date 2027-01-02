import { createStreamPresentation } from "@/agent-stream/presentation";
import { afterPaintScheduler, type AfterPaintScheduler } from "@/utils/after-paint-scheduler";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { createTestTimelineOwner } from "@/test/timeline-owner";
import { DatabaseSync } from "node:sqlite";
import { getInitDeferred, getInitKey, resolveInitDeferred } from "@/utils/agent-initialization";
import { createDeferred } from "@/test-utils/deferred";
import { ReplicaCache } from "@/runtime/replica-cache";
import {
  createSqliteReplicaRowStore,
  type ReplicaSqliteConnection,
  type SqliteValue,
} from "@/runtime/replica-cache/row-store-sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type {
  AgentSnapshotPayload,
  AgentStreamEventPayload,
  WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import type { FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import { AgentDirectoryReplica } from "@/runtime/directory-sync/agent-replica";
import { WorkspaceDirectoryReplica } from "@/runtime/directory-sync/workspace-replica";
import type { CachedTimeline } from "@/runtime/replica-cache";
import {
  normalizeWorkspaceDescriptor,
  hasRestoredCachedTimeline,
  selectAgentTimelineState,
  selectAgentTimelineTurnPresentation,
  selectAgentTurnPresentation,
  selectLoadedTimelineEnd,
  useSessionStore,
} from "@/stores/session-store";
import { useCreateFlowStore, type PendingCreateAttempt } from "@/stores/create-flow-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import type { StreamItem } from "@/types/stream";
import type { AgentStreamReducerEvent } from "./session-stream-reducers";
import { reduceTurnLiveness, type TurnLivenessTransition } from "./turn-liveness";
import {
  planTimelineOlderFetch,
  planTimelineTailFetch,
  type ProjectedTimelineForwardFetchPlan,
} from "./timeline-sync-plan";
import {
  createTimelineReplica,
  createViewedTimelineOwner,
  type TimelineReplicaStorage,
  type TimelineResponseApplyOptions,
  type TimelineResponseOutcome,
  type TimelineResponsePayload,
  type TimelineSettledOutcome,
  type ViewedTimelineOwner,
  type ViewedTimelineOwnerPorts,
} from "./viewed-timeline-sync";
import { hiddenTimelineRetentionLimit } from "@/constants/resource-budget";

const SERVER_ID = "timeline-replica-host";
const AGENT_ID = "agent-1";

const WORKSPACE = "workspace";

function agentPayload(
  id: string,
  archivedAt?: string,
  workspaceId: string = WORKSPACE,
): AgentSnapshotPayload {
  return {
    id,
    workspaceId,
    provider: "codex",
    cwd: "/repo",
    model: null,
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:01:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: id,
    labels: {},
    ...(archivedAt ? { archivedAt } : {}),
  };
}

function item(id: string, text: string, seq: number): StreamItem {
  return {
    kind: "assistant_message",
    id,
    text,
    timestamp: new Date("2026-08-26T10:00:00.000Z"),
    timelineCursor: { epoch: "epoch-1", seq, anchorSeq: seq },
  };
}

function loadedEnd() {
  return selectLoadedTimelineEnd(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID);
}

function cachedTimeline(): CachedTimeline {
  return {
    agentId: AGENT_ID,
    items: [item("cached", "cached", 4)],
    range: { epoch: "epoch-1", startSeq: 1, endSeq: 4 },
    hasOlder: true,
  };
}

function createOwner(
  storage: TimelineReplicaStorage,
  applyTurnLiveness?: (agentId: string, transitions: readonly TurnLivenessTransition[]) => void,
  fetchPage?: ViewedTimelineOwnerPorts["fetchPage"],
  observe?: ViewedTimelineOwnerPorts["observe"],
  checksFreshness = false,
  afterPaint?: AfterPaintScheduler,
): ViewedTimelineOwner {
  return createTestTimelineOwner({
    serverId: SERVER_ID,
    storage,
    applyTurnLiveness,
    fetchPage,
    observe,
    canCheckFreshness: () => checksFreshness,
    afterPaint,
  });
}

function projectedPage(input: {
  direction: "after" | "tail";
  epoch: string;
  startSeq: number;
  endSeq: number;
  maxSeq: number;
  hasNewer: boolean;
  entries: TimelineResponsePayload["entries"];
}): TimelineResponsePayload {
  return {
    requestId: `${input.direction}-${input.startSeq}-${input.endSeq}`,
    agentId: AGENT_ID,
    agent: null,
    direction: input.direction,
    projection: "projected",
    reset: false,
    epoch: input.epoch,
    window: { minSeq: 1, maxSeq: input.maxSeq, nextSeq: input.maxSeq + 1 },
    startCursor: { epoch: input.epoch, seq: input.startSeq },
    endCursor: { epoch: input.epoch, seq: input.endSeq },
    entries: input.entries,
    error: null,
    hasNewer: input.hasNewer,
    hasOlder: input.startSeq > 1,
    staleCursor: false,
    gap: false,
  };
}

/** The replies on screen: restored history followed by the live head. */
function shownAssistantTexts(): string[] {
  const session = useSessionStore.getState().sessions[SERVER_ID];
  return [
    ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
    ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
  ].flatMap((entry) => (entry.kind === "assistant_message" ? [entry.text] : []));
}

function applySynced(agentId: string, seq: number): void {
  useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, agentId, {
    items: [item(`network-${agentId}`, "network", seq)],
    head: [],
    range: { epoch: "epoch-1", startSeq: 1, endSeq: seq },
    older: "available",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
}

afterEach(() => useSessionStore.getState().clearSession(SERVER_ID));

describe("viewed timeline persistence", () => {
  it("keeps one complete reply when live chunks arrive before a cached chat catches up", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const partial = "Paragraph 1. Paragraph 2.";
    const complete = `${partial} Paragraph 3. END`;
    const owner = createOwner({
      readTimeline: async () => ({
        agentId: AGENT_ID,
        items: [{ ...item("reply-1", partial, 4), messageId: "reply-1" }],
        range: { epoch: "epoch-1", startSeq: 1, endSeq: 4 },
        hasOlder: false,
      }),
      commitTimeline: () => undefined,
    });
    try {
      owner.replaceVisibleAgentIds("test", [AGENT_ID]);
      await expect
        .poll(
          () =>
            selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID)
              .status,
        )
        .toBe("painted");
      owner.applyStreamEvent(AGENT_ID, {
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", text: " Paragraph 3.", messageId: "reply-1" },
        } as AgentStreamEventPayload,
        seq: 5,
        epoch: "epoch-1",
        timestamp: new Date("2026-08-26T10:00:01.000Z"),
      });
      owner.flushStreamAgent(AGENT_ID);
      owner.applyTimelineResponse({
        requestId: "resume",
        agentId: AGENT_ID,
        agent: null,
        direction: "after",
        projection: "projected",
        reset: false,
        epoch: "epoch-1",
        window: { minSeq: 1, maxSeq: 6, nextSeq: 7 },
        startCursor: { epoch: "epoch-1", seq: 5 },
        endCursor: { epoch: "epoch-1", seq: 6 },
        entries: [
          {
            provider: "codex",
            item: { type: "assistant_message", text: complete, messageId: "reply-1" },
            timestamp: "2026-08-26T10:00:02.000Z",
            seqStart: 2,
            seqEnd: 6,
            sourceSeqRanges: [{ startSeq: 2, endSeq: 6 }],
            collapsed: ["assistant_merge"],
          },
        ],
        error: null,
        hasNewer: false,
        hasOlder: false,
        staleCursor: false,
        gap: false,
      });
      expect.soft(shownAssistantTexts()).toEqual([complete]);
      owner.applyStreamEvent(AGENT_ID, {
        event: { type: "turn_completed", provider: "codex" } as AgentStreamEventPayload,
        seq: 7,
        epoch: "epoch-1",
        timestamp: new Date("2026-08-26T10:00:03.000Z"),
      });
      owner.flushStreamAgent(AGENT_ID);
      expect.soft(shownAssistantTexts()).toEqual([complete]);
    } finally {
      owner.dispose();
    }
  });

  it("replaces pre-rewind history when a live row arrives in a new epoch", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    applySynced(AGENT_ID, 5);
    const readTimelineState = () => {
      const timeline = selectAgentTimelineState(
        useSessionStore.getState().sessions[SERVER_ID],
        AGENT_ID,
      );
      return {
        status: timeline.status,
        texts:
          timeline.status === "cold"
            ? []
            : timeline.items.flatMap((entry) =>
                entry.kind === "assistant_message" ? [entry.text] : [],
              ),
      };
    };
    const fetches: Array<{
      direction: string;
      cursor?: { epoch: string; seq: number };
    }> = [];
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: { readTimeline: async () => undefined, commitTimeline: () => undefined },
      prepareAgent: async () => undefined,
    });
    const owner = createViewedTimelineOwner({
      serverId: SERVER_ID,
      replica,
      replaceDemandedAgentIds: () => undefined,
      applyTurnLiveness: () => undefined,
      ports: {
        afterPaint: afterPaintScheduler,
        canCheckFreshness: () => false,
        observe: () => ({ ready: Promise.resolve(), release: async () => undefined }),
        fetchPage: async (_agentId, request) => {
          fetches.push(request);
          // The chat is current until the rewind.
          if (fetches.length === 1) {
            return { hasNewer: false, endCursor: null, outcome: "applied" };
          }
          // A cursor from the pre-rewind epoch makes the daemon reset to its current tail.
          owner.applyTimelineResponse({
            requestId: "rewind-reset",
            agentId: AGENT_ID,
            agent: null,
            direction: "tail",
            projection: "projected",
            epoch: "epoch-2",
            reset: true,
            staleCursor: true,
            gap: false,
            window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
            startCursor: { epoch: "epoch-2", seq: 1 },
            endCursor: { epoch: "epoch-2", seq: 2 },
            entries: [
              {
                provider: "codex",
                item: { type: "assistant_message", text: "after rewind" },
                timestamp: "2026-08-26T10:05:00.000Z",
                seqStart: 1,
                seqEnd: 2,
                sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
                collapsed: [],
              },
            ],
            hasOlder: false,
            hasNewer: false,
            error: null,
          });
          return { hasNewer: false, endCursor: { epoch: "epoch-2", seq: 2 }, outcome: "applied" };
        },
        fetchLatestTail: async () => undefined,
        reportError: () => undefined,
      },
    });
    try {
      owner.setConnected(true);
      owner.replaceVisibleAgentIds("test", [AGENT_ID]);
      await expect.poll(() => fetches.length).toBe(1);

      owner.applyStreamEvent(AGENT_ID, {
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", text: "after rewind" },
        } as AgentStreamEventPayload,
        seq: 2,
        epoch: "epoch-2",
        timestamp: new Date("2026-08-26T10:06:00.000Z"),
      });
      owner.flushStreamAgent(AGENT_ID);

      await expect.poll(() => fetches.length).toBe(2);
      expect(fetches[1]).toMatchObject({
        direction: "after",
        cursor: { epoch: "epoch-1", seq: 5 },
      });
      await expect.poll(readTimelineState).toEqual({
        status: "synced",
        texts: ["after rewind"],
      });
    } finally {
      owner.dispose();
    }
  });

  describe("live rows that arrive before the chat has caught up", () => {
    const liveReply = (seq: number, epoch: string): AgentStreamReducerEvent => ({
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: `live ${seq}`, messageId: `live-${seq}` },
      } as AgentStreamEventPayload,
      seq,
      epoch,
      timestamp: new Date("2026-08-26T10:00:01.000Z"),
    });

    it("move the point a painted chat reads on from", async () => {
      const { owner, firstRead, restore, live } = openRestoringChat();
      await restore(cachedTimeline());
      live(liveReply(5, "epoch-1"));
      owner.setConnected(true);

      expect(await firstRead()).toMatchObject({
        direction: "after",
        cursor: { epoch: "epoch-1", seq: 5 },
      });
      expect(shownAssistantTexts()).toEqual(["cached", "live 5"]);
      owner.dispose();
    });

    it("win over a saved copy of an earlier epoch that is read later", async () => {
      const { owner, firstRead, restore, live } = openRestoringChat();
      live(liveReply(1, "epoch-2"));
      await restore(cachedTimeline());
      owner.setConnected(true);

      expect(await firstRead()).toMatchObject({
        direction: "after",
        cursor: { epoch: "epoch-2", seq: 1 },
      });
      expect(shownAssistantTexts()).toEqual(["live 1"]);
      owner.dispose();
    });

    it("are saved while the reply is still streaming", () => {
      const { owner, saved, live } = openRestoringChat();
      live(liveReply(1, "epoch-1"));

      expect(saved.at(-1)).toMatchObject({
        items: [{ kind: "assistant_message", text: "live 1" }],
        range: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      });
      owner.dispose();
    });
  });

  it("shares an in-flight cache preparation with the viewed owner", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    let release!: (value: CachedTimeline) => void;
    let reads = 0;
    const read = new Promise<CachedTimeline>((resolve) => {
      release = resolve;
    });
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: () => {
          reads += 1;
          return read;
        },
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const routePreparation = replica.prepare(AGENT_ID).done;
    const ownerPreparation = replica.prepare(AGENT_ID).done;
    release(cachedTimeline());
    await Promise.all([routePreparation, ownerPreparation]);

    expect(reads).toBe(1);
    expect(loadedEnd()).toEqual({ epoch: "epoch-1", endSeq: 4 });
  });

  it("records that an agent's cached history was read when the cache holds none", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    let release!: (value: CachedTimeline | undefined) => void;
    const read = new Promise<CachedTimeline | undefined>((resolve) => {
      release = resolve;
    });
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: { readTimeline: () => read, commitTimeline: () => undefined },
      prepareAgent: async () => undefined,
    });
    const isRestored = () =>
      hasRestoredCachedTimeline(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID);

    const preparation = replica.prepare(AGENT_ID).done;
    expect(isRestored()).toBe(false);
    release(undefined);
    await preparation;

    expect(isRestored()).toBe(true);
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID).status,
    ).toBe("cold");
  });

  it("records that an agent's cached history was read when the read fails", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => {
          throw new Error("storage unavailable");
        },
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    await expect(replica.prepare(AGENT_ID).done).rejects.toThrow("storage unavailable");

    expect(
      hasRestoredCachedTimeline(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
    ).toBe(true);
  });

  it("forgets that the cached history was read when the timeline is released", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: { readTimeline: async () => cachedTimeline(), commitTimeline: () => undefined },
      prepareAgent: async () => undefined,
    });
    await replica.prepare(AGENT_ID).done;

    useSessionStore.getState().releaseAgentTimeline(SERVER_ID, AGENT_ID);

    expect(
      hasRestoredCachedTimeline(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
    ).toBe(false);
  });

  it("paints cached history without claiming authoritative synchronization", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const owner = createOwner({
      readTimeline: async () => cachedTimeline(),
      commitTimeline: () => undefined,
    });

    owner.replaceVisibleAgentIds("test", [AGENT_ID]);

    await expect
      .poll(() =>
        selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
      )
      .toEqual({
        status: "painted",
        items: cachedTimeline().items,
        range: cachedTimeline().range,
        older: "available",
      });
    owner.dispose();
  });

  it("keeps older history available in the cache after a live event on a painted chat", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const { cache, database } = createSqliteCache();
    cache.setHosts([SERVER_ID]);
    cache.commitTimeline(SERVER_ID, AGENT_ID, cachedTimeline());
    await cache.flush();
    const owner = createOwner(cache);
    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    await expect
      .poll(() =>
        selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
      )
      .toMatchObject({ status: "painted", older: "available" });

    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "live", messageId: "live" },
      } as AgentStreamEventPayload,
      seq: 5,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:01.000Z"),
    });
    owner.flushStreamAgent(AGENT_ID);
    await cache.flush();

    expect(await cache.readTimeline(SERVER_ID, AGENT_ID)).toMatchObject({
      items: [{ id: "cached" }, { text: "live" }],
      hasOlder: true,
    });
    owner.dispose();
    database.close();
  });

  it("reconciles an overlapping projected message against its cached cursor", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const partial = "```mermaid\nflowchart LR\n  Start --> Mid";
    const complete = `${partial}dle\n  Middle --> Done\n\`\`\``;
    const owner = createOwner({
      readTimeline: async () => ({
        agentId: AGENT_ID,
        items: [item("cached", partial, 4)],
        range: { epoch: "epoch-1", startSeq: 1, endSeq: 4 },
        hasOlder: false,
      }),
      commitTimeline: () => undefined,
    });

    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    await expect
      .poll(() =>
        selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
      )
      .toMatchObject({ status: "painted" });

    owner.applyTimelineResponse({
      requestId: "page-after-cache",
      agentId: AGENT_ID,
      agent: null,
      direction: "after",
      projection: "projected",
      reset: false,
      epoch: "epoch-1",
      window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
      startCursor: { epoch: "epoch-1", seq: 5 },
      endCursor: { epoch: "epoch-1", seq: 5 },
      entries: [
        {
          provider: "mock",
          item: { type: "assistant_message", text: complete },
          timestamp: "2026-08-26T10:00:00.000Z",
          seqStart: 2,
          seqEnd: 5,
          sourceSeqRanges: [{ startSeq: 2, endSeq: 5 }],
          collapsed: ["assistant_merge"],
        },
      ],
      error: null,
      hasNewer: false,
      hasOlder: false,
      staleCursor: false,
      gap: false,
    });

    const session = useSessionStore.getState().sessions[SERVER_ID];
    expect([
      ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
      ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
    ]).toMatchObject([{ kind: "assistant_message", text: complete }]);
    owner.dispose();
  });

  it("saves live rows that follow painted history with the range they extend", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    let durable: CachedTimeline | undefined = cachedTimeline();
    let pending: CachedTimeline | undefined;
    const storage: TimelineReplicaStorage = {
      readTimeline: async () => durable,
      commitTimeline: (_serverId, _agentId, timeline) => {
        pending = timeline;
      },
    };
    const first = createOwner(storage);
    first.replaceVisibleAgentIds("test", [AGENT_ID]);
    await expect
      .poll(() =>
        selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
      )
      .toMatchObject({ status: "painted" });

    first.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "live", messageId: "live" },
      } as AgentStreamEventPayload,
      seq: 5,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:01.000Z"),
    });
    first.flushStreamAgent(AGENT_ID);

    expect(pending).toMatchObject({
      range: { epoch: "epoch-1", startSeq: 1, endSeq: 5 },
      hasOlder: true,
    });
    expect(pending?.items.map((entry) => entry.id)).toEqual(["cached", expect.any(String)]);
    durable = pending;
    first.dispose();
    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().initializeSession(SERVER_ID, null);

    const reopened = createOwner(storage);
    reopened.replaceVisibleAgentIds("test", [AGENT_ID]);
    await expect
      .poll(() =>
        selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
      )
      .toMatchObject({
        status: "painted",
        items: [
          expect.objectContaining({ id: "cached" }),
          expect.objectContaining({ text: "live" }),
        ],
      });
    reopened.dispose();
  });

  it("does not let a late cache read overwrite newer network state", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    let release!: (value: CachedTimeline) => void;
    const read = new Promise<CachedTimeline>((resolve) => {
      release = resolve;
    });
    const owner = createOwner({
      readTimeline: () => read,
      commitTimeline: () => undefined,
    });

    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    applySynced(AGENT_ID, 8);
    release(cachedTimeline());

    await expect
      .poll(() =>
        selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
      )
      .toMatchObject({ status: "synced", range: { endSeq: 8 } });
    owner.dispose();
  });

  it("paints cached rows without replacing a live head that arrives during preparation", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    let release!: (value: CachedTimeline) => void;
    const read = new Promise<CachedTimeline>((resolve) => {
      release = resolve;
    });
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: () => read,
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const preparation = replica.prepare(AGENT_ID).done;
    useSessionStore.getState().setAgentStreamState(SERVER_ID, AGENT_ID, {
      head: [item("live", "live", 5)],
    });
    release(cachedTimeline());
    await preparation;

    expect(loadedEnd()).toEqual({ epoch: "epoch-1", endSeq: 4 });
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
    ).toEqual({
      status: "painted",
      items: cachedTimeline().items,
      range: cachedTimeline().range,
      older: "available",
    });
    expect(useSessionStore.getState().sessions[SERVER_ID]?.agentStreamHead.get(AGENT_ID)).toEqual([
      item("live", "live", 5),
    ]);
  });

  it("preparing an already painted cache again keeps history out of the live head", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: { readTimeline: async () => cachedTimeline(), commitTimeline: () => undefined },
      prepareAgent: async () => undefined,
    });
    await replica.prepare(AGENT_ID).done;
    const painted = useSessionStore.getState().sessions[SERVER_ID]!.agentStreamTail.get(AGENT_ID);
    expect(painted).toEqual(cachedTimeline().items);
    await replica.prepare(AGENT_ID).done;
    const session = useSessionStore.getState().sessions[SERVER_ID]!;
    expect(session.agentStreamHead.get(AGENT_ID) ?? []).toEqual([]);
    expect(session.agentStreamTail.get(AGENT_ID)).toBe(painted);
  });

  it("reconciles a live head that overlaps the cached canonical timeline", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    let release!: (value: CachedTimeline) => void;
    const read = new Promise<CachedTimeline>((resolve) => {
      release = resolve;
    });
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: () => read,
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const preparation = replica.prepare(AGENT_ID).done;
    useSessionStore.getState().setAgentStreamState(SERVER_ID, AGENT_ID, {
      head: [item("cached", "cached", 4), item("live", "live", 5)],
    });
    release(cachedTimeline());
    await preparation;

    const session = useSessionStore.getState().sessions[SERVER_ID];
    expect([
      ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
      ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
    ]).toEqual([item("cached", "cached", 4), item("live", "live", 5)]);
    expect(loadedEnd()).toEqual({ epoch: "epoch-1", endSeq: 4 });
  });

  it("reconciles cached rows with a non-authoritative timeline painted during preparation", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    let release!: (value: CachedTimeline) => void;
    const read = new Promise<CachedTimeline>((resolve) => {
      release = resolve;
    });
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: () => read,
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const preparation = replica.prepare(AGENT_ID).done;
    useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, AGENT_ID, {
      items: [item("live", "live", 5)],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: false,
      acknowledgedClientMessageIds: [],
    });
    release(cachedTimeline());
    await preparation;

    const session = useSessionStore.getState().sessions[SERVER_ID];
    expect([
      ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
      ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
    ]).toEqual([item("cached", "cached", 4), item("live", "live", 5)]);
    expect(loadedEnd()).toEqual({ epoch: "epoch-1", endSeq: 4 });
  });

  it("persists accepted live stream commits through the owner", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    applySynced(AGENT_ID, 8);
    const commits: CachedTimeline[] = [];
    const owner = createOwner({
      readTimeline: async () => undefined,
      commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
    });
    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "live", messageId: "live" },
      } as AgentStreamEventPayload,
      seq: 9,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:01.000Z"),
    });
    owner.flushStreamAgent(AGENT_ID);

    expect(commits.at(-1)?.items.at(-1)).toMatchObject({ text: "live" });
    expect(commits.at(-1)?.range?.endSeq).toBe(9);
    owner.dispose();
  });

  it("applies and persists authoritative pages inside the owner", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const keys: string[] = [];
    const owner = createOwner({
      readTimeline: async () => undefined,
      commitTimeline: (_serverId, agentId) => keys.push(agentId),
    });

    owner.applyTimelineResponse({
      requestId: "page-1",
      agentId: AGENT_ID,
      agent: null,
      direction: "tail",
      projection: "projected",
      reset: false,
      epoch: "epoch-1",
      window: { minSeq: 1, maxSeq: 0, nextSeq: 1 },
      startCursor: null,
      endCursor: null,
      entries: [],
      error: null,
      hasNewer: false,
      hasOlder: false,
      staleCursor: false,
      gap: false,
    });

    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
    ).toMatchObject({ status: "synced" });
    expect(keys).toEqual([AGENT_ID]);
    owner.dispose();
  });

  it("persists demanded agents independently", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const keys: string[] = [];
    const owner = createOwner({
      readTimeline: async () => undefined,
      commitTimeline: (_serverId, agentId) => keys.push(agentId),
    });

    applySynced(AGENT_ID, 8);
    applySynced("agent-2", 3);
    for (const [agentId, seq] of [
      [AGENT_ID, 9],
      ["agent-2", 4],
    ] as const) {
      owner.applyStreamEvent(agentId, {
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", text: agentId, messageId: `live-${agentId}` },
        } as AgentStreamEventPayload,
        seq,
        epoch: "epoch-1",
        timestamp: new Date("2026-08-26T10:00:01.000Z"),
      });
      owner.flushStreamAgent(agentId);
    }

    expect(keys).toEqual([AGENT_ID, "agent-2"]);
    owner.dispose();
  });
});

describe("conversation rewind through the owner", () => {
  const page = {
    requestId: "page-1",
    agentId: AGENT_ID,
    agent: null,
    direction: "tail",
    projection: "projected",
    reset: false,
    epoch: "epoch-1",
    error: null,
    hasNewer: false,
    hasOlder: false,
    staleCursor: false,
    gap: false,
  } as const;

  function entry(seq: number, type: "user_message" | "assistant_message", text: string) {
    return {
      seqStart: seq,
      seqEnd: seq,
      sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
      collapsed: [],
      provider: "codex",
      item: { type, text },
      timestamp: `2026-08-26T10:00:0${seq}.000Z`,
    };
  }

  function texts(items: readonly StreamItem[]): string[] {
    return items.flatMap((row) =>
      row.kind === "user_message" || row.kind === "assistant_message" ? [row.text] : [],
    );
  }

  function viewed(): string[] {
    const session = useSessionStore.getState().sessions[SERVER_ID];
    const timeline = selectAgentTimelineState(session, AGENT_ID);
    const tail = timeline.status === "cold" ? [] : timeline.items;
    return texts([...tail, ...(session?.agentStreamHead.get(AGENT_ID) ?? [])]);
  }

  function latestRewind() {
    return useSessionStore.getState().sessions[SERVER_ID]?.agentTimelineLatestRewind.get(AGENT_ID);
  }

  it("retires B from the viewed and persisted timeline without refetching", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const commits: CachedTimeline[] = [];
    const owner = createOwner({
      readTimeline: async () => undefined,
      commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
    });
    owner.applyTimelineResponse({
      ...page,
      window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
      startCursor: { epoch: "epoch-1", seq: 1 },
      endCursor: { epoch: "epoch-1", seq: 4 },
      entries: [
        entry(1, "user_message", "A"),
        entry(2, "assistant_message", "reply A"),
        entry(3, "user_message", "B"),
        entry(4, "assistant_message", "reply B"),
      ],
    });

    owner.applyStreamEvent(AGENT_ID, {
      event: { type: "rewind", retireFromSeq: 3 },
      seq: 5,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:05.000Z"),
    });
    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "C", messageId: "c" },
      } as AgentStreamEventPayload,
      seq: 6,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:06.000Z"),
    });
    owner.flushStreamAgent(AGENT_ID);

    expect(viewed()).toEqual(["A", "reply A", "C"]);
    expect(texts(commits.at(-1)?.items ?? [])).toEqual(["A", "reply A", "C"]);
    expect(commits.at(-1)?.range).toMatchObject({ epoch: "epoch-1", endSeq: 6 });
    expect(latestRewind()).toEqual({ epoch: "epoch-1", seq: 5 });
    owner.dispose();
  });

  it("brings a second client that loads after the rewind to the same conversation", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const owner = createOwner({ readTimeline: async () => undefined, commitTimeline: () => {} });

    owner.applyTimelineResponse({
      ...page,
      window: { minSeq: 1, maxSeq: 6, nextSeq: 7 },
      startCursor: { epoch: "epoch-1", seq: 1 },
      endCursor: { epoch: "epoch-1", seq: 6 },
      entries: [
        entry(1, "user_message", "A"),
        entry(2, "assistant_message", "reply A"),
        entry(6, "user_message", "C"),
      ],
      retirements: [{ seq: 5, retireFromSeq: 3 }],
    });

    expect(viewed()).toEqual(["A", "reply A", "C"]);
    expect(latestRewind()).toEqual({ epoch: "epoch-1", seq: 5 });
    owner.dispose();
  });

  function liveRewindOfB(owner: ViewedTimelineOwner, retirement: { seq: number }): void {
    owner.applyStreamEvent(AGENT_ID, {
      event: { type: "rewind", retireFromSeq: 3 },
      seq: retirement.seq,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:06.000Z"),
    });
    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "C", messageId: "c" },
      } as AgentStreamEventPayload,
      seq: retirement.seq + 1,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:07.000Z"),
    });
    owner.flushStreamAgent(AGENT_ID);
  }

  /** A, reply A, B, reply B as a page served before B was rewound. */
  const pageServedBeforeTheRewind: Parameters<ViewedTimelineOwner["applyTimelineResponse"]>[0] = {
    ...page,
    direction: "before",
    hasOlder: false,
    window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
    startCursor: { epoch: "epoch-1", seq: 1 },
    endCursor: { epoch: "epoch-1", seq: 4 },
    entries: [
      entry(1, "user_message", "A"),
      entry(2, "assistant_message", "reply A"),
      entry(3, "user_message", "B"),
      entry(4, "assistant_message", "reply B"),
    ],
  };

  function loadTheEndOfB(owner: ViewedTimelineOwner): void {
    owner.applyTimelineResponse({
      ...page,
      hasOlder: true,
      window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
      startCursor: { epoch: "epoch-1", seq: 5 },
      endCursor: { epoch: "epoch-1", seq: 5 },
      entries: [entry(5, "assistant_message", "more of B")],
    });
  }

  it("refuses an older page served before the rewind and takes the one served after it", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const owner = createOwner({ readTimeline: async () => undefined, commitTimeline: () => {} });
    loadTheEndOfB(owner);
    liveRewindOfB(owner, { seq: 6 });
    expect(viewed()).toEqual(["C"]);

    const outcome = owner.applyTimelineResponse(pageServedBeforeTheRewind);
    expect(viewed()).toEqual(["C"]);
    expect(outcome).toBe("stale");

    owner.applyTimelineResponse({
      ...pageServedBeforeTheRewind,
      window: { minSeq: 1, maxSeq: 7, nextSeq: 8 },
      // Retired rows count as covered, so the page reaches the loaded start.
      endCursor: { epoch: "epoch-1", seq: 4 },
      entries: [entry(1, "user_message", "A"), entry(2, "assistant_message", "reply A")],
    });
    expect(viewed()).toEqual(["A", "reply A", "C"]);
    owner.dispose();
  });

  it("refuses a prompt jump window served before the rewind", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const owner = createOwner({ readTimeline: async () => undefined, commitTimeline: () => {} });
    loadTheEndOfB(owner);
    liveRewindOfB(owner, { seq: 6 });

    const outcome = owner.applyTimelineResponse({
      ...pageServedBeforeTheRewind,
      mergeWindow: true,
    });
    expect(viewed()).toEqual(["C"]);
    expect(outcome).toBe("stale");
    owner.dispose();
  });

  it("refuses a first page served before a rewind that reached the chat while it loaded", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const owner = createOwner({ readTimeline: async () => undefined, commitTimeline: () => {} });
    liveRewindOfB(owner, { seq: 5 });

    const outcome = owner.applyTimelineResponse({
      ...pageServedBeforeTheRewind,
      direction: "tail",
      window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
    });
    // C waits for the history it follows.
    expect(viewed()).toEqual([]);
    expect(outcome).toBe("stale");

    owner.applyTimelineResponse({
      ...page,
      window: { minSeq: 1, maxSeq: 6, nextSeq: 7 },
      startCursor: { epoch: "epoch-1", seq: 1 },
      endCursor: { epoch: "epoch-1", seq: 6 },
      entries: [
        entry(1, "user_message", "A"),
        entry(2, "assistant_message", "reply A"),
        {
          ...entry(6, "user_message", "C"),
          item: { type: "user_message", text: "C", messageId: "c" },
        },
      ],
      retirements: [{ seq: 5, retireFromSeq: 3 }],
    });
    expect(viewed()).toEqual(["A", "reply A", "C"]);
    owner.dispose();
  });
});

describe("turn boundaries", () => {
  it("commits a turn's final reply before the turn stops running", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    applySynced(AGENT_ID, 8);
    const committedKinds = () => {
      const session = useSessionStore.getState().sessions[SERVER_ID];
      return [
        ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
        ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
      ]
        .filter((entry) => entry.id !== `network-${AGENT_ID}`)
        .map((entry) => entry.kind);
    };
    const livenessChanges: { type: string; committed: string[] }[] = [];
    const owner = createOwner(
      { readTimeline: async () => undefined, commitTimeline: () => undefined },
      (_agentId, transitions) => {
        for (const transition of transitions) {
          livenessChanges.push({ type: transition.type, committed: committedKinds() });
        }
      },
    );
    const at = (second: number) => new Date(`2026-08-26T10:00:0${second}.000Z`);

    // One frame's worth of live events: the frame flush that would commit them never runs.
    owner.applyStreamEvent(AGENT_ID, {
      event: { type: "turn_started", provider: "codex", turnId: "turn-1" },
      seq: undefined,
      epoch: undefined,
      timestamp: at(1),
    });
    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "call-1",
          name: "Bash",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "ls" },
        },
      } as AgentStreamEventPayload,
      seq: 9,
      epoch: "epoch-1",
      timestamp: at(2),
    });
    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "assistant_message", text: "Done.", messageId: "reply-1" },
      } as AgentStreamEventPayload,
      seq: 10,
      epoch: "epoch-1",
      timestamp: at(3),
    });
    owner.applyStreamEvent(AGENT_ID, {
      event: { type: "turn_completed", provider: "codex", turnId: "turn-1" },
      seq: undefined,
      epoch: undefined,
      timestamp: at(4),
    });

    expect(livenessChanges.at(-1)).toEqual({
      type: "stream_close",
      committed: ["tool_call", "assistant_message"],
    });
    owner.dispose();
  });

  it("commits timeline user_message and provider_switch synchronously without waiting for rAF", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    applySynced(AGENT_ID, 10);
    const committedKinds = () => {
      const session = useSessionStore.getState().sessions[SERVER_ID];
      return [
        ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
        ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
      ]
        .filter((entry) => entry.id !== `network-${AGENT_ID}`)
        .map((entry) => entry.kind);
    };
    const livenessChanges: Array<{ type: string; turnId?: string | null; committed: string[] }> =
      [];
    const owner = createOwner(
      { readTimeline: async () => undefined, commitTimeline: () => undefined },
      (_agentId, transitions) => {
        for (const transition of transitions) {
          livenessChanges.push({
            type: transition.type,
            turnId: transition.type === "stream_open" ? transition.turn.turnId : undefined,
            committed: committedKinds(),
          });
        }
      },
    );
    const at = (second: number) => new Date(`2026-08-26T10:00:0${second}.000Z`);

    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-2",
        item: {
          type: "provider_switch",
          fromProvider: "claude",
          toProvider: "codex",
          fromModel: null,
          toModel: "gpt-5.4",
        },
      } as AgentStreamEventPayload,
      seq: 11,
      epoch: "epoch-1",
      timestamp: at(1),
    });
    expect(committedKinds()).toEqual(["provider_switch"]);

    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-2",
        item: {
          type: "user_message",
          text: "Queued follow-up",
          clientMessageId: "queued-1",
        },
      } as AgentStreamEventPayload,
      seq: 12,
      epoch: "epoch-1",
      timestamp: at(2),
    });

    expect(committedKinds()).toEqual(["provider_switch", "user_message"]);
    expect(
      useSessionStore.getState().sessions[SERVER_ID]?.observedDeliveredQueueIds.get(AGENT_ID),
    ).toEqual(new Set(["queued-1"]));
    // A rejected user_message (no turnId) must NOT enter observedDeliveredQueueIds.
    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "user_message",
          text: "Rejected attempt",
          clientMessageId: "rejected-1",
        },
      } as AgentStreamEventPayload,
      seq: 13,
      epoch: "epoch-1",
      timestamp: at(3),
    });
    expect(
      useSessionStore
        .getState()
        .sessions[SERVER_ID]?.observedDeliveredQueueIds.get(AGENT_ID)
        ?.has("rejected-1"),
    ).toBe(false);
    expect(livenessChanges).toEqual([
      {
        type: "stream_open",
        turnId: "turn-2",
        committed: ["provider_switch", "user_message"],
      },
    ]);
    owner.dispose();
  });
});

describe("the turn footer changes together with its messages", () => {
  const OPEN_TURN = { turnId: "turn-1", startedAt: new Date("2026-08-26T09:59:00.000Z") };

  function setTurn(transition: TurnLivenessTransition): void {
    useSessionStore.getState().setAgents(SERVER_ID, (agents) => {
      const agent =
        agents.get(AGENT_ID) ?? normalizeAgentSnapshot(agentPayload(AGENT_ID), SERVER_ID);
      const next = new Map(agents);
      next.set(AGENT_ID, { ...agent, turn: reduceTurnLiveness(agent.turn, transition) });
      return next;
    });
  }
  const agentIsRunning = () => setTurn({ type: "snapshot", activeTurn: OPEN_TURN });
  const idleSnapshotArrives = () => setTurn({ type: "snapshot", activeTurn: null });

  type Footer = "running" | "settled";
  function footer(): Footer {
    const session = useSessionStore.getState().sessions[SERVER_ID];
    const turn = selectAgentTimelineTurnPresentation(session, AGENT_ID);
    return turn.isActive ? "running" : "settled";
  }
  function timerStart(): Date | null {
    const session = useSessionStore.getState().sessions[SERVER_ID];
    return selectAgentTimelineTurnPresentation(session, AGENT_ID).startedAt;
  }
  function replies(): string[] {
    const session = useSessionStore.getState().sessions[SERVER_ID];
    return [
      ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
      ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
    ]
      .filter((entry) => entry.kind === "assistant_message")
      .map((entry) => entry.text);
  }

  // A chat that was current when the connection dropped, holding `cachedReply` if given.
  function createChat(
    cachedReply: string | null,
    fetchPage?: ViewedTimelineOwnerPorts["fetchPage"],
  ): ViewedTimelineOwner {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, AGENT_ID, {
      items: cachedReply ? [item("reply-1", cachedReply, 4)] : [],
      head: [],
      range: { epoch: "epoch-1", startSeq: 1, endSeq: 4 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
    return createOwner(
      { readTimeline: async () => undefined, commitTimeline: () => undefined },
      undefined,
      fetchPage,
    );
  }

  async function connectAndCatchUp(owner: ViewedTimelineOwner): Promise<void> {
    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    owner.setConnected(true);
    await expect.poll(() => owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
  }

  function catchUpPage(input: {
    replyThroughSeq: number | null;
    reply?: string;
    /** Where the reply starts. The page carries it whole, including a part already cached. */
    replyFromSeq?: number;
  }): TimelineResponsePayload {
    const start = input.replyFromSeq ?? 5;
    const end = input.replyThroughSeq ?? 4;
    return {
      requestId: "catch-up",
      agentId: AGENT_ID,
      agent: null,
      direction: "after",
      projection: "projected",
      reset: false,
      epoch: "epoch-1",
      window: { minSeq: 1, maxSeq: end, nextSeq: end + 1 },
      startCursor: input.reply ? { epoch: "epoch-1", seq: 5 } : null,
      endCursor: input.reply ? { epoch: "epoch-1", seq: end } : null,
      entries: input.reply
        ? [
            {
              provider: "mock",
              item: { type: "assistant_message", text: input.reply },
              timestamp: "2026-08-26T10:00:02.000Z",
              seqStart: start,
              seqEnd: end,
              sourceSeqRanges: [{ startSeq: start, endSeq: end }],
              collapsed: [],
            },
          ]
        : [],
      error: null,
      hasNewer: false,
      hasOlder: false,
      staleCursor: false,
      gap: false,
    };
  }

  function recordCommits(): { commits: { footer: Footer; replies: string[] }[]; stop(): void } {
    const commits: { footer: Footer; replies: string[] }[] = [
      { footer: footer(), replies: replies() },
    ];
    const stop = useSessionStore.subscribe(() => {
      commits.push({ footer: footer(), replies: replies() });
    });
    return { commits, stop };
  }

  it.each([
    { name: "only the prompt cached", cached: null, reply: "Done.", replyFromSeq: 5 },
    { name: "a partial reply cached", cached: "Half", reply: "HalfDone.", replyFromSeq: 4 },
  ])("snapshot before messages, $name: running until messages land", async (scenario) => {
    const { cached, reply, replyFromSeq } = scenario;
    const final = [reply];
    const owner = createChat(cached);
    agentIsRunning();
    await connectAndCatchUp(owner);
    expect(footer()).toBe("running");

    owner.setConnected(false);
    expect(footer()).toBe("running");
    owner.setConnected(true);
    const recorder = recordCommits();

    idleSnapshotArrives();
    expect(footer()).toBe("running");

    owner.applyTimelineResponse(catchUpPage({ replyThroughSeq: 8, reply, replyFromSeq }));
    recorder.stop();

    expect(footer()).toBe("settled");
    expect(replies()).toEqual(final);
    // The messages and the settled footer arrive in one commit, with no state between.
    const previous = recorder.commits.at(-2);
    expect(previous?.footer).toBe("running");
    expect(previous?.replies).not.toEqual(final);
    expect(
      recorder.commits.filter(
        (commit) => commit.footer === "settled" && commit.replies.join() !== final.join(),
      ),
    ).toEqual([]);
    owner.dispose();
  });

  it("keeps caught-up reasoning settled when a permission request precedes the agent snapshot", async ({
    onTestFinished,
  }) => {
    const owner = createChat(null);
    onTestFinished(() => owner.dispose());
    agentIsRunning();
    await connectAndCatchUp(owner);
    const request = {
      id: "read",
      provider: "codex",
      kind: "tool",
      name: "Read",
      title: "Read file",
    } as const;
    useSessionStore
      .getState()
      .setPendingPermissions(
        SERVER_ID,
        new Map([["read", { key: "read", agentId: AGENT_ID, request }]]),
      );
    const page = catchUpPage({ replyThroughSeq: 5, reply: "Thinking" });
    owner.applyTimelineResponse({
      ...page,
      entries: [
        {
          ...page.entries[0],
          turnId: OPEN_TURN.turnId,
          item: { type: "reasoning", text: "Thinking" },
        },
      ],
    });
    const session = useSessionStore.getState().sessions[SERVER_ID];
    expect(session.agentStreamTail.get(AGENT_ID)).toMatchObject([
      { kind: "thought", status: "ready", text: "Thinking" },
    ]);
    expect(footer()).toBe("running");
  });

  it("messages before snapshot: running stays until the idle snapshot, then completes", async () => {
    const owner = createChat("Half");
    agentIsRunning();
    await connectAndCatchUp(owner);
    owner.setConnected(false);
    owner.setConnected(true);

    owner.applyTimelineResponse(
      catchUpPage({ replyThroughSeq: 8, reply: "HalfDone.", replyFromSeq: 4 }),
    );
    expect(replies()).toEqual(["HalfDone."]);
    expect(footer()).toBe("running");

    idleSnapshotArrives();
    expect(footer()).toBe("settled");
    owner.dispose();
  });

  it.each([
    { endsOffline: true, expectedPhase: "complete", expectedFooter: "settled" },
    { endsOffline: false, expectedPhase: "streaming", expectedFooter: "running" },
  ])(
    "reconciles a live reply after reconnect (turn ends offline: $endsOffline)",
    async ({ endsOffline, expectedPhase, expectedFooter }) => {
      const owner = createChat(null);
      try {
        agentIsRunning();
        await connectAndCatchUp(owner);
        owner.applyStreamEvent(AGENT_ID, {
          event: {
            type: "timeline",
            provider: "claude",
            turnId: OPEN_TURN.turnId,
            item: { type: "assistant_message", text: "Done.", messageId: "reply-1" },
          },
          seq: 5,
          epoch: "epoch-1",
          timestamp: new Date("2026-08-26T10:00:01.000Z"),
        });
        owner.flushStreamAgent(AGENT_ID);
        const session = () => useSessionStore.getState().sessions[SERVER_ID];
        const present = createStreamPresentation();
        const replyPhases = () => {
          const phases: string[] = [];
          present({
            display: "collapseToolCalls",
            expandedTurnHostIds: new Set(),
            isTurnActive: footer() === "running",
            tail: session()?.agentStreamTail.get(AGENT_ID) ?? [],
            head: session()?.agentStreamHead.get(AGENT_ID) ?? [],
            transform: ({ item: source, phase }) => {
              if (source.type === "assistant_message" && source.text === "Done.")
                phases.push(phase);
              return undefined;
            },
          });
          return phases;
        };
        expect(replyPhases()).toEqual(["streaming"]);

        owner.setConnected(false);
        owner.setConnected(true);
        if (endsOffline) idleSnapshotArrives();
        owner.applyTimelineResponse({
          ...catchUpPage({ replyThroughSeq: null }),
          window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
        });

        expect(footer()).toBe(expectedFooter);
        expect(replies()).toEqual(["Done."]);
        expect(replyPhases()).toEqual([expectedPhase]);
      } finally {
        owner.dispose();
      }
    },
  );

  it("a turn that ended with no new messages settles when the empty catch-up lands", async () => {
    const owner = createChat("Done.");
    agentIsRunning();
    await connectAndCatchUp(owner);
    owner.setConnected(false);
    owner.setConnected(true);
    idleSnapshotArrives();
    expect(footer()).toBe("running");

    owner.applyTimelineResponse(catchUpPage({ replyThroughSeq: null }));

    expect(footer()).toBe("settled");
    expect(replies()).toEqual(["Done."]);
    owner.dispose();
  });

  it("keeps the true idle status for every surface outside the timeline", async () => {
    const owner = createChat("Half");
    agentIsRunning();
    await connectAndCatchUp(owner);
    owner.setConnected(false);
    owner.setConnected(true);
    idleSnapshotArrives();

    expect(footer()).toBe("running");
    const session = useSessionStore.getState().sessions[SERVER_ID];
    expect(selectAgentTurnPresentation(session, AGENT_ID).isActive).toBe(false);
    owner.dispose();
  });

  it("keeps the running turn's identity and timer start when the idle status arrives", async () => {
    const owner = createChat("Half");
    agentIsRunning();
    await connectAndCatchUp(owner);
    owner.setConnected(false);
    owner.setConnected(true);
    idleSnapshotArrives();

    const session = useSessionStore.getState().sessions[SERVER_ID];
    expect(selectAgentTimelineTurnPresentation(session, AGENT_ID)).toEqual({
      isActive: true,
      isCancelling: false,
      startedAt: OPEN_TURN.startedAt,
      turnId: "turn-1",
    });
    owner.dispose();
  });

  it("an agent still running on return keeps its running footer", async () => {
    const owner = createChat("Half");
    agentIsRunning();
    await connectAndCatchUp(owner);
    owner.setConnected(false);
    owner.setConnected(true);
    agentIsRunning();

    expect(footer()).toBe("running");
    owner.applyTimelineResponse(catchUpPage({ replyThroughSeq: 6, reply: " more" }));
    expect(footer()).toBe("running");
    owner.dispose();
  });

  it("applies a snapshot at once when the chat is current", async () => {
    const owner = createChat("Done.");
    agentIsRunning();
    await connectAndCatchUp(owner);

    idleSnapshotArrives();

    expect(footer()).toBe("settled");
    owner.dispose();
  });

  it("a reconnect that finds nothing changed never leaves the settled footer", async () => {
    const owner = createChat("Done.");
    await connectAndCatchUp(owner);
    const recorder = recordCommits();

    owner.setConnected(false);
    owner.setConnected(true);
    idleSnapshotArrives();
    owner.applyTimelineResponse(catchUpPage({ replyThroughSeq: null }));
    recorder.stop();

    expect(recorder.commits.map((commit) => commit.footer)).not.toContain("running");
    owner.dispose();
  });

  type Answer = "current" | "behind";

  // A chat whose subscribes wait for the test to answer them, and whose fetches are recorded.
  function createCheckedChat(cachedReply: string | null) {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, AGENT_ID, {
      items: cachedReply ? [item("reply-1", cachedReply, 4)] : [],
      head: [],
      range: { epoch: "epoch-1", startSeq: 1, endSeq: 4 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
    const unanswered: ((answer: Answer, beforeAnswer?: () => void) => void)[] = [];
    let fetches = 0;
    let finishFetch = () => {};
    const owner = createOwner(
      { readTimeline: async () => undefined, commitTimeline: () => undefined },
      undefined,
      () => {
        fetches += 1;
        return new Promise((resolve) => {
          finishFetch = () => resolve({ hasNewer: false, endCursor: null, outcome: "applied" });
        });
      },
      () => ({
        // The host runtime keeps the answer's agent rows in this same continuation.
        ready: new Promise((resolve) => {
          unanswered.push((answer, beforeAnswer) => {
            beforeAnswer?.();
            resolve({ timelines: { [AGENT_ID]: answer } });
          });
        }),
        release: async () => undefined,
      }),
      true,
    );
    const answer = async (value: Answer, beforeAnswer?: () => void) => {
      await expect.poll(() => unanswered.length).toBeGreaterThan(0);
      unanswered.shift()?.(value, beforeAnswer);
    };
    const open = async () => {
      owner.replaceVisibleAgentIds("test", [AGENT_ID]);
      owner.setConnected(true);
      await answer("current");
      await expect.poll(() => owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
    };
    return { owner, answer, open, fetchCount: () => fetches, finishFetch: () => finishFetch() };
  }

  function leaveAndReturn(owner: ViewedTimelineOwner, way: "reconnect" | "foreground"): void {
    if (way === "reconnect") {
      owner.setConnected(false);
      owner.setConnected(true);
      return;
    }
    owner.setActive(false);
    owner.setActive(true);
  }

  it.each([
    ["reconnect", "reattaching"],
    ["foreground", "checking"],
  ] as const)(
    "freshness check on %s: the held turn stays through the check and current settles it",
    async (way, status) => {
      const chat = createCheckedChat("Done.");
      agentIsRunning();
      await chat.open();

      leaveAndReturn(chat.owner, way);
      idleSnapshotArrives();
      expect(chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe(status);
      expect(footer()).toBe("running");

      const recorder = recordCommits();
      await chat.answer("current");
      await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      recorder.stop();

      expect(footer()).toBe("settled");
      expect(replies()).toEqual(["Done."]);
      expect(chat.fetchCount()).toBe(0);
      expect(recorder.commits.map((commit) => commit.footer).slice(0, 2)).toEqual([
        "running",
        "settled",
      ]);
      chat.owner.dispose();
    },
  );

  it("freshness check: an idle row carried by the current answer settles the footer in the same step", async () => {
    const chat = createCheckedChat("Done.");
    agentIsRunning();
    await chat.open();
    leaveAndReturn(chat.owner, "reconnect");

    let footerAfterRow: Footer | null = null;
    await chat.answer("current", () => {
      idleSnapshotArrives();
      footerAfterRow = footer();
    });
    await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");

    expect(footerAfterRow).toBe("running");
    expect(footer()).toBe("settled");
    chat.owner.dispose();
  });

  it("freshness check: an agent still running keeps its footer after current", async () => {
    const chat = createCheckedChat("Half");
    agentIsRunning();
    await chat.open();
    leaveAndReturn(chat.owner, "reconnect");

    await chat.answer("current");
    await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");

    expect(footer()).toBe("running");
    idleSnapshotArrives();
    expect(footer()).toBe("settled");
    chat.owner.dispose();
  });

  it("freshness check: behind holds the turn until the fetched rows land with the completed footer", async () => {
    const chat = createCheckedChat("Half");
    agentIsRunning();
    await chat.open();
    leaveAndReturn(chat.owner, "reconnect");
    idleSnapshotArrives();

    await chat.answer("behind");
    await expect.poll(() => chat.fetchCount()).toBe(1);
    expect(footer()).toBe("running");

    const recorder = recordCommits();
    chat.owner.applyTimelineResponse(
      catchUpPage({ replyThroughSeq: 8, reply: "HalfDone.", replyFromSeq: 4 }),
    );
    recorder.stop();

    expect(footer()).toBe("settled");
    expect(replies()).toEqual(["HalfDone."]);
    expect(recorder.commits.at(-2)).toMatchObject({ footer: "running", replies: ["Half"] });
    expect(recorder.commits.at(-1)).toMatchObject({ footer: "settled", replies: ["HalfDone."] });
    chat.finishFetch();
    await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
    chat.owner.dispose();
  });

  it("catch-up failure gives the footer the true status", async () => {
    let failNext = false;
    const owner = createChat("Half", async () => {
      if (failNext) throw new Error("catch-up failed");
      return { hasNewer: false, endCursor: null, outcome: "applied" };
    });
    agentIsRunning();
    await connectAndCatchUp(owner);
    failNext = true;
    owner.setConnected(false);
    owner.setConnected(true);
    idleSnapshotArrives();

    await expect.poll(() => owner.getAgentTimelineStatus(AGENT_ID)).toBe("error");

    expect(footer()).toBe("settled");
    owner.dispose();
  });

  it("a catch-up that completes without a page still releases the footer", async () => {
    const owner = createChat("Half");
    agentIsRunning();
    await connectAndCatchUp(owner);
    owner.setConnected(false);
    idleSnapshotArrives();
    expect(footer()).toBe("running");

    owner.setConnected(true);

    await expect.poll(() => owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
    expect(footer()).toBe("settled");
    owner.dispose();
  });

  it("a chat closed while running and reopened after it finished keeps the running footer", async () => {
    const owner = createChat("Half");
    agentIsRunning();
    await connectAndCatchUp(owner);
    owner.replaceVisibleAgentIds("test", []);
    owner.replaceOpenTabAgentIds([]);
    idleSnapshotArrives();

    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    expect(footer()).toBe("running");

    owner.applyTimelineResponse(catchUpPage({ replyThroughSeq: 8, reply: "Done." }));
    expect(footer()).toBe("settled");
    owner.dispose();
  });

  it.each([
    { host: "that reports turn ids", olderTurnId: "turn-1", newerTurnId: "turn-2" },
    { host: "without turn ids", olderTurnId: null, newerTurnId: null },
  ])("on a host $host, a newer turn replaces the held one so the timer follows it", async (ids) => {
    const newerTurn = { turnId: ids.newerTurnId, startedAt: new Date("2026-08-26T09:59:30.000Z") };
    const owner = createChat("Half");
    setTurn({
      type: "snapshot",
      activeTurn: { turnId: ids.olderTurnId, startedAt: OPEN_TURN.startedAt },
    });
    await connectAndCatchUp(owner);
    owner.replaceVisibleAgentIds("test", []);
    owner.replaceOpenTabAgentIds([]);
    idleSnapshotArrives();

    setTurn({ type: "snapshot", activeTurn: newerTurn });
    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    idleSnapshotArrives();

    expect(footer()).toBe("running");
    expect(timerStart()).toEqual(newerTurn.startedAt);
    owner.dispose();
  });

  function paintChat(unsettledTurn: CachedTimeline["unsettledTurn"]): ViewedTimelineOwner {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    idleSnapshotArrives();
    return createOwner({
      readTimeline: async () => ({
        agentId: AGENT_ID,
        items: [item("reply-1", "Half", 4)],
        range: { epoch: "epoch-1", startSeq: 1, endSeq: 4 },
        hasOlder: false,
        ...(unsettledTurn ? { unsettledTurn } : {}),
      }),
      commitTimeline: () => undefined,
    });
  }

  it("first paint from cache: shows the running footer in the first frame when the cached messages were from an open turn", async () => {
    const owner = paintChat({ turnId: "turn-1", startedAt: OPEN_TURN.startedAt });
    const recorder = recordCommits();

    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    await expect.poll(() => replies()).toEqual(["Half"]);
    recorder.stop();

    expect(recorder.commits.find((commit) => commit.replies.length > 0)?.footer).toBe("running");
    expect(timerStart()).toEqual(OPEN_TURN.startedAt);
    owner.applyTimelineResponse(catchUpPage({ replyThroughSeq: 8, reply: "Done." }));
    expect(footer()).toBe("settled");
    owner.dispose();
  });

  async function subscriptionRefusedDuringCacheRead(): Promise<{
    owner: ViewedTimelineOwner;
    finishCacheRead(): void;
  }> {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    idleSnapshotArrives();
    let resolveRead: (timeline: CachedTimeline) => void = () => undefined;
    const owner = createOwner(
      {
        readTimeline: () => new Promise((resolve) => (resolveRead = resolve)),
        commitTimeline: () => undefined,
      },
      undefined,
      undefined,
      () => ({
        ready: Promise.reject(new Error("subscription refused")),
        release: async () => undefined,
      }),
    );
    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    owner.setConnected(true);
    await expect.poll(() => owner.getAgentTimelineStatus(AGENT_ID)).toBe("error");
    return {
      owner,
      finishCacheRead: () =>
        resolveRead({
          agentId: AGENT_ID,
          items: [item("reply-1", "Half", 4)],
          range: { epoch: "epoch-1", startSeq: 1, endSeq: 4 },
          hasOlder: false,
          unsettledTurn: { turnId: "turn-1", startedAt: OPEN_TURN.startedAt },
        }),
    };
  }

  it("first paint from cache: a catch-up that failed during the cache read keeps the true status", async () => {
    const { owner, finishCacheRead } = await subscriptionRefusedDuringCacheRead();

    finishCacheRead();
    await expect.poll(() => replies()).toEqual(["Half"]);

    expect(owner.getAgentTimelineStatus(AGENT_ID)).toBe("error");
    expect(footer()).toBe("settled");
    owner.dispose();
  });

  it("first paint from cache: a catch-up owed again during the cache read keeps the running footer", async () => {
    const { owner, finishCacheRead } = await subscriptionRefusedDuringCacheRead();
    owner.setConnected(false);

    finishCacheRead();
    await expect.poll(() => replies()).toEqual(["Half"]);

    expect(footer()).toBe("running");
    owner.dispose();
  });

  it("first paint from cache: shows the settled footer at once when the cached messages were from a finished turn", async () => {
    const owner = paintChat(undefined);

    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    await expect.poll(() => replies()).toEqual(["Half"]);

    expect(footer()).toBe("settled");
    owner.dispose();
  });

  it("first paint from cache: records the open turn with the messages and drops it once the turn ends", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    applySynced(AGENT_ID, 8);
    agentIsRunning();
    const commits: CachedTimeline[] = [];
    const owner = createOwner(
      {
        readTimeline: async () => undefined,
        commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
      },
      (_agentId, transitions) => {
        for (const transition of transitions) setTurn(transition);
      },
    );
    owner.applyStreamEvent(AGENT_ID, {
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "Working" },
      } as AgentStreamEventPayload,
      seq: 9,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:01.000Z"),
    });
    owner.flushStreamAgent(AGENT_ID);
    expect(commits.at(-1)?.unsettledTurn).toEqual({
      turnId: "turn-1",
      startedAt: expect.any(Date),
    });

    owner.applyStreamEvent(AGENT_ID, {
      event: { type: "turn_completed", provider: "codex", turnId: "turn-1" },
      seq: undefined,
      epoch: undefined,
      timestamp: new Date("2026-08-26T10:00:02.000Z"),
    });

    expect(commits.at(-1)?.unsettledTurn).toBeUndefined();
    owner.dispose();
  });
});

describe("create handoff lifetime", () => {
  const DRAFT_ID = "draft-1";

  afterEach(() => useCreateFlowStore.getState().clearAll());

  function sentCreateHandoff(): void {
    useCreateFlowStore.getState().setPending({
      draftId: DRAFT_ID,
      serverId: SERVER_ID,
      agentId: AGENT_ID,
      clientMessageId: "client-message-1",
      text: "Create this chat.",
      timestamp: 0,
    });
    useCreateFlowStore.getState().markLifecycle({ draftId: DRAFT_ID, lifecycle: "sent" });
  }

  function createHandoff(): PendingCreateAttempt | undefined {
    return useCreateFlowStore.getState().pendingByDraftId[DRAFT_ID];
  }

  function syncedTailPage(): Parameters<ViewedTimelineOwner["applyTimelineResponse"]>[0] {
    return {
      requestId: "tail-1",
      agentId: AGENT_ID,
      agent: null,
      direction: "tail",
      projection: "projected",
      reset: false,
      epoch: "epoch-1",
      window: { minSeq: 1, maxSeq: 0, nextSeq: 1 },
      startCursor: null,
      endCursor: null,
      entries: [],
      error: null,
      hasNewer: false,
      hasOlder: false,
      staleCursor: false,
      gap: false,
    };
  }

  interface HeldCatchUpOwner {
    owner: ViewedTimelineOwner;
    release: () => void;
  }

  async function ownerWithHeldCatchUp(): Promise<HeldCatchUpOwner> {
    let releaseTailFetch!: () => void;
    let tailFetchStarted = false;
    const tailFetched = new Promise<void>((resolve) => {
      releaseTailFetch = resolve;
    });
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: { readTimeline: async () => undefined, commitTimeline: () => undefined },
      prepareAgent: async () => undefined,
    });
    const owner = createViewedTimelineOwner({
      serverId: SERVER_ID,
      replica,
      replaceDemandedAgentIds: () => undefined,
      applyTurnLiveness: () => undefined,
      ports: {
        afterPaint: afterPaintScheduler,
        canCheckFreshness: () => false,
        observe: () => ({ ready: Promise.resolve(), release: async () => undefined }),
        fetchPage: async () => {
          tailFetchStarted = true;
          await tailFetched;
          return { hasNewer: false, endCursor: null, outcome: "applied" };
        },
        fetchLatestTail: async () => undefined,
        reportError: () => undefined,
      },
    });

    owner.setConnected(true);
    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    await expect.poll(() => tailFetchStarted).toBe(true);
    return { owner, release: releaseTailFetch };
  }

  it("keeps the handoff through the first synchronized page and releases it when the chat is current", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    sentCreateHandoff();
    const { owner, release } = await ownerWithHeldCatchUp();

    owner.applyTimelineResponse(syncedTailPage());
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
    ).toMatchObject({ status: "synced" });
    expect(createHandoff()).toMatchObject({ agentId: AGENT_ID, lifecycle: "sent" });

    release();
    await expect.poll(() => createHandoff()).toBeUndefined();
    owner.dispose();
  });

  it("releases the handoff when the chat's tab closes before catch-up completes", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    sentCreateHandoff();
    const { owner, release } = await ownerWithHeldCatchUp();

    owner.replaceVisibleAgentIds("test", []);
    owner.replaceOpenTabAgentIds([]);

    expect(createHandoff()).toBeUndefined();
    release();
    owner.dispose();
  });
});

/** One chat over a cache the test answers, with the reads it sends once connected. */
function openRestoringChat() {
  useSessionStore.getState().initializeSession(SERVER_ID, null);
  const cacheRead = createDeferred<CachedTimeline | undefined>();
  const reads: ProjectedTimelineForwardFetchPlan[] = [];
  const saved: CachedTimeline[] = [];
  const owner = createOwner(
    {
      readTimeline: () => cacheRead.promise,
      commitTimeline: (_serverId, _agentId, timeline) => saved.push(timeline),
    },
    undefined,
    async (_agentId, request) => {
      reads.push(request);
      return { hasNewer: false, endCursor: null, outcome: "applied" };
    },
  );
  owner.replaceVisibleAgentIds("test", [AGENT_ID]);
  return {
    owner,
    firstRead: async () => {
      await expect.poll(() => reads).toHaveLength(1);
      return reads[0];
    },
    saved,
    restore: async (timeline: CachedTimeline | undefined) => {
      cacheRead.resolve(timeline);
      await expect
        .poll(() =>
          hasRestoredCachedTimeline(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
        )
        .toBe(true);
    },
    live: (event: AgentStreamReducerEvent) => {
      owner.applyStreamEvent(AGENT_ID, event);
      owner.flushStreamAgent(AGENT_ID);
    },
  };
}

interface PendingChatFetch {
  agentId: string;
  request: ProjectedTimelineForwardFetchPlan;
  /** Delivers a page the way the host runtime does: queued live chunks first, then the page. */
  deliver(page: TimelineResponsePayload): TimelineResponseOutcome;
  fail(error: Error): void;
}

function openChat(
  storage: TimelineReplicaStorage,
  options?: {
    observe?: ViewedTimelineOwnerPorts["observe"];
  },
) {
  const fetches: PendingChatFetch[] = [];
  const errors: unknown[] = [];
  const fetch = (
    agentId: string,
    request: ProjectedTimelineForwardFetchPlan,
    applyOptions?: TimelineResponseApplyOptions,
  ) =>
    new Promise<{
      hasNewer: boolean;
      endCursor: { epoch: string; seq: number } | null;
      outcome: TimelineSettledOutcome;
    }>((resolve, reject) => {
      fetches.push({
        agentId,
        request,
        deliver: (page) => {
          owner.flushStreamAgent(agentId);
          const outcome = owner.applyTimelineResponse(page, applyOptions);
          if (outcome === "stale") {
            throw new Error("Unexpected stale outcome in openChat test fixture");
          }
          resolve({
            hasNewer: page.hasNewer,
            endCursor: page.endCursor,
            outcome,
          });
          return outcome;
        },
        fail: (error) => reject(error),
      });
    });
  const replica = createTimelineReplica({
    serverId: SERVER_ID,
    storage,
    prepareAgent: async () => undefined,
  });
  const owner = createViewedTimelineOwner({
    serverId: SERVER_ID,
    replica,
    replaceDemandedAgentIds: () => undefined,
    applyTurnLiveness: () => undefined,
    ports: {
      afterPaint: afterPaintScheduler,
      canCheckFreshness: () => true,
      observe:
        options?.observe ?? (() => ({ ready: Promise.resolve(), release: async () => undefined })),
      fetchPage: (agentId, request, applyOptions) => fetch(agentId, request, applyOptions),
      fetchLatestTail: async (agentId) => {
        await fetch(agentId, planTimelineTailFetch());
      },
      reportError: (error) => errors.push(error),
    },
  });
  owner.setConnected(true);
  owner.replaceVisibleAgentIds("test", [AGENT_ID]);
  return {
    owner,
    fetches,
    async nextFetch(): Promise<PendingChatFetch> {
      await expect.poll(() => fetches.length).toBeGreaterThan(0);
      return fetches.shift()!;
    },
    live(event: AgentStreamReducerEvent): void {
      owner.applyStreamEvent(AGENT_ID, event);
      owner.flushStreamAgent(AGENT_ID);
    },
    /** Answers every catch-up the chat still asks for until it reports itself current. */
    async settle(pageFor: (request: ProjectedTimelineForwardFetchPlan) => TimelineResponsePayload) {
      for (let turn = 0; turn < 20; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(errors).toEqual([]);
        const next = fetches.shift();
        if (next) next.deliver(pageFor(next.request));
        else if (owner.getAgentTimelineStatus(AGENT_ID) === "ready") return;
      }
      throw new Error("The chat never caught up");
    },
  };
}

describe("a chat that was empty when it went offline", () => {
  const EPOCH = "epoch-1";
  const PROMPT = "stream through a reconnect";
  const THOUGHT = "Thinking before the reply.";
  const TURN_ID = "turn-1";
  const TIMESTAMP = "2026-10-31T10:00:00.000Z";

  /** The daemon's timeline: one row per flushed chunk, read back as projected pages. */
  class DaemonTimeline {
    private readonly rows: Array<{ seq: number; item: AgentTimelineItem }> = [];

    record(timelineItem: AgentTimelineItem): AgentStreamReducerEvent {
      const seq = this.rows.length + 1;
      this.rows.push({ seq, item: timelineItem });
      return {
        event: { type: "timeline", provider: "mock", turnId: TURN_ID, item: timelineItem },
        seq,
        epoch: EPOCH,
        timestamp: new Date(TIMESTAMP),
      };
    }

    page(request: ProjectedTimelineForwardFetchPlan): TimelineResponsePayload {
      const maxSeq = this.rows.at(-1)?.seq ?? 0;
      const after = request.direction === "after" ? request.cursor.seq : 0;
      const entries = this.projected().filter((entry) => entry.seqEnd > after);
      const first = entries[0];
      const startSeq = request.direction === "after" ? after + 1 : first?.seqStart;
      return {
        requestId: `${request.direction}-${after}`,
        agentId: AGENT_ID,
        agent: null,
        direction: request.direction,
        projection: "projected",
        reset: false,
        epoch: EPOCH,
        window: { minSeq: this.rows[0]?.seq ?? 0, maxSeq, nextSeq: maxSeq + 1 },
        startCursor: first && startSeq !== undefined ? { epoch: EPOCH, seq: startSeq } : null,
        endCursor: first ? { epoch: EPOCH, seq: maxSeq } : null,
        entries,
        error: null,
        hasNewer: false,
        hasOlder: after > 0,
        staleCursor: false,
        gap: false,
      };
    }

    /** Contiguous reply and thought chunks read back as one row, like the daemon's projection. */
    private projected(): TimelineResponsePayload["entries"] {
      const entries: TimelineResponsePayload["entries"] = [];
      for (const { seq, item: row } of this.rows) {
        const previous = entries.at(-1);
        const continues =
          previous !== undefined &&
          ((row.type === "assistant_message" &&
            previous.item.type === "assistant_message" &&
            previous.item.messageId === row.messageId) ||
            (row.type === "reasoning" && previous.item.type === "reasoning"));
        if (
          continues &&
          (previous.item.type === "assistant_message" || previous.item.type === "reasoning") &&
          (row.type === "assistant_message" || row.type === "reasoning")
        ) {
          previous.item = { ...previous.item, text: `${previous.item.text}${row.text}` };
          previous.seqEnd = seq;
          previous.sourceSeqRanges = [{ startSeq: previous.seqStart, endSeq: seq }];
          previous.collapsed = [
            row.type === "assistant_message" ? "assistant_merge" : "reasoning_merge",
          ];
          continue;
        }
        entries.push({
          provider: "mock",
          item: row,
          timestamp: TIMESTAMP,
          seqStart: seq,
          seqEnd: seq,
          sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
          collapsed: [],
          turnId: TURN_ID,
        });
      }
      return entries;
    }
  }

  function settleChat(chat: ReturnType<typeof openChat>, daemon: DaemonTimeline): Promise<void> {
    return chat.settle((request) => daemon.page(request));
  }

  function rows(): Array<{ kind: StreamItem["kind"]; text: string }> {
    const session = useSessionStore.getState().sessions[SERVER_ID];
    return [
      ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
      ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
    ].map((entry) => ({
      kind: entry.kind,
      text: "text" in entry && typeof entry.text === "string" ? entry.text : "",
    }));
  }

  const reply = (words: number) =>
    Array.from({ length: words }, (_unused, index) => `word${index}`).join(" ");
  const chunk = (index: number) => `${index === 0 ? "" : " "}word${index}`;
  const replyChunk = (index: number): AgentTimelineItem => ({
    type: "assistant_message",
    text: chunk(index),
    messageId: "reply-1",
  });

  /**
   * Opens the chat while its timeline is empty, then drops the connection while the prompt,
   * an optional thought and the first three reply chunks are recorded.
   */
  async function goOfflineWhileTheReplyStarts(input: {
    reasoning: boolean;
    storage: TimelineReplicaStorage;
  }) {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const daemon = new DaemonTimeline();
    const chat = openChat(input.storage);
    const opened = await chat.nextFetch();
    opened.deliver(daemon.page(opened.request));
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
    ).toEqual({ status: "synced", items: [], range: null, older: "none", newer: "none" });

    chat.owner.setConnected(false);
    daemon.record({ type: "user_message", text: PROMPT, messageId: "prompt-1" });
    if (input.reasoning) daemon.record({ type: "reasoning", text: THOUGHT });
    for (const index of [0, 1, 2]) daemon.record(replyChunk(index));
    chat.owner.setConnected(true);
    const catchUp = await chat.nextFetch();
    return { daemon, chat, catchUp };
  }

  function expectedRows(reasoning: boolean, words: number) {
    return [
      { kind: "user_message", text: PROMPT },
      ...(reasoning ? [{ kind: "thought", text: THOUGHT }] : []),
      { kind: "assistant_message", text: reply(words) },
    ];
  }

  /** A saved range that starts after the prompt claims history the chat never received. */
  function expectCoverageFromTheFirstRow(commits: CachedTimeline[]): void {
    expect(commits.map((commit) => commit.range?.startSeq ?? 1)).toEqual(commits.map(() => 1));
  }

  it.each([true, false])(
    "keeps the prompt and the whole reply when live chunks arrive before a page that holds them (reasoning=%s)",
    async (reasoning) => {
      const commits: CachedTimeline[] = [];
      const { daemon, chat, catchUp } = await goOfflineWhileTheReplyStarts({
        reasoning,
        storage: {
          readTimeline: async () => undefined,
          commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
        },
      });
      try {
        chat.live(daemon.record(replyChunk(3)));
        chat.live(daemon.record(replyChunk(4)));
        catchUp.deliver(daemon.page(catchUp.request));
        chat.live(daemon.record(replyChunk(5)));
        await settleChat(chat, daemon);

        expect(rows()).toEqual(expectedRows(reasoning, 6));
        expectCoverageFromTheFirstRow(commits);
      } finally {
        chat.owner.dispose();
      }

      // The saved chat paints the same rows after a reload.
      const saved = commits.at(-1);
      useSessionStore.getState().clearSession(SERVER_ID);
      useSessionStore.getState().initializeSession(SERVER_ID, null);
      const reopened = createOwner({
        readTimeline: async () => saved,
        commitTimeline: () => undefined,
      });
      try {
        reopened.replaceVisibleAgentIds("test", [AGENT_ID]);
        await expect.poll(rows).toEqual(expectedRows(reasoning, 6));
      } finally {
        reopened.dispose();
      }
    },
  );

  it("keeps the prompt when the page already holds a chunk the chat has not seen live", async () => {
    const commits: CachedTimeline[] = [];
    const { daemon, chat, catchUp } = await goOfflineWhileTheReplyStarts({
      reasoning: true,
      storage: {
        readTimeline: async () => undefined,
        commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
      },
    });
    try {
      chat.live(daemon.record(replyChunk(3)));
      const notYetLive = daemon.record(replyChunk(4));
      catchUp.deliver(daemon.page(catchUp.request));
      chat.live(notYetLive);
      chat.live(daemon.record(replyChunk(5)));
      await settleChat(chat, daemon);

      expect(rows()).toEqual(expectedRows(true, 6));
      expectCoverageFromTheFirstRow(commits);
    } finally {
      chat.owner.dispose();
    }
  });

  it("finishes the reply when its last chunks arrive while an older page is in flight", async () => {
    const commits: CachedTimeline[] = [];
    const { daemon, chat, catchUp } = await goOfflineWhileTheReplyStarts({
      reasoning: true,
      storage: {
        readTimeline: async () => undefined,
        commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
      },
    });
    try {
      const olderPage = daemon.page(catchUp.request);
      chat.live(daemon.record(replyChunk(3)));
      chat.live(daemon.record(replyChunk(4)));
      catchUp.deliver(olderPage);
      await settleChat(chat, daemon);

      expect(rows()).toEqual(expectedRows(true, 5));
      expectCoverageFromTheFirstRow(commits);
    } finally {
      chat.owner.dispose();
    }
  });
});

describe("overflow catch-up replacement", () => {
  const EPOCH = "epoch-1";
  const TIMESTAMP = "2026-10-31T10:00:00.000Z";

  function cachedTimelineA(): CachedTimeline {
    return {
      agentId: AGENT_ID,
      items: [item("cached-1", "Timeline A cached", 16)],
      range: { epoch: EPOCH, startSeq: 1, endSeq: 16 },
      hasOlder: false,
    };
  }

  function assistantEntry(input: {
    startSeq: number;
    endSeq: number;
    text: string;
  }): TimelineResponsePayload["entries"][number] {
    return {
      provider: "mock",
      item: {
        type: "assistant_message",
        text: input.text,
        messageId: `msg-${input.endSeq}`,
      },
      timestamp: TIMESTAMP,
      seqStart: input.startSeq,
      seqEnd: input.endSeq,
      sourceSeqRanges: [{ startSeq: input.startSeq, endSeq: input.endSeq }],
      collapsed: [],
    };
  }

  function assistantPage(input: {
    direction: "after" | "tail";
    startSeq: number;
    endSeq: number;
    maxSeq: number;
    hasNewer: boolean;
    text: string;
  }): TimelineResponsePayload {
    return projectedPage({
      ...input,
      epoch: EPOCH,
      entries: [assistantEntry(input)],
    });
  }

  function tailTexts(): string[] {
    return (useSessionStore.getState().sessions[SERVER_ID]?.agentStreamTail.get(AGENT_ID) ?? [])
      .filter((entry) => entry.kind === "assistant_message")
      .map((entry) => entry.text);
  }

  it("keeps the cached timeline untouched when an overflowing resume after-page is superseded by fetchLatestTail", async () => {
    const initKey = getInitKey(SERVER_ID, AGENT_ID);
    resolveInitDeferred(initKey);
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const commits: CachedTimeline[] = [];
    const chat = openChat(
      {
        readTimeline: async () => cachedTimelineA(),
        commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
      },
      {
        observe: () => ({
          ready: Promise.resolve({ timelines: { [AGENT_ID]: "behind" } }),
          release: async () => undefined,
        }),
      },
    );

    try {
      const afterFetch = await chat.nextFetch();
      expect(afterFetch.request.direction).toBe("after");
      expect(tailTexts()).toEqual(["Timeline A cached"]);
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        true,
      );
      expect(getInitDeferred(initKey)?.requestDirection).toBe("after");

      const overflowOutcome = afterFetch.deliver(
        assistantPage({
          direction: "after",
          startSeq: 17,
          endSeq: 56,
          maxSeq: 100,
          hasNewer: true,
          text: "Intermediate throwaway phase 28",
        }),
      );
      expect(overflowOutcome).toBe("overflow");

      const tailFetch = await chat.nextFetch();
      expect(tailFetch.request.direction).toBe("tail");
      expect(tailTexts()).toEqual(["Timeline A cached"]);
      expect(commits).toEqual([]);
      expect(getInitDeferred(initKey)).toBeDefined();

      const tailOutcome = tailFetch.deliver(
        assistantPage({
          direction: "tail",
          startSeq: 61,
          endSeq: 100,
          maxSeq: 100,
          hasNewer: false,
          text: "Final authoritative GFM table",
        }),
      );
      expect(tailOutcome).toBe("applied");

      await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      expect(tailTexts()).toEqual(["Final authoritative GFM table"]);
      expect(commits.length).toBe(1);
      expect(commits[0]?.range?.endSeq).toBe(100);
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();
    } finally {
      resolveInitDeferred(initKey);
      chat.owner.dispose();
    }
  });

  it("still commits non-overflow after-pages and multi-page gap recovery", async () => {
    const initKey = getInitKey(SERVER_ID, AGENT_ID);
    resolveInitDeferred(initKey);
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const commits: CachedTimeline[] = [];
    const chat = openChat(
      {
        readTimeline: async () => cachedTimelineA(),
        commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
      },
      {
        observe: () => ({
          ready: Promise.resolve({ timelines: { [AGENT_ID]: "behind" } }),
          release: async () => undefined,
        }),
      },
    );

    try {
      // 1. Non-overflow resume after-page (hasNewer: false) commits normally.
      const resumeFetch = await chat.nextFetch();
      expect(resumeFetch.request.direction).toBe("after");
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        true,
      );
      expect(getInitDeferred(initKey)?.requestDirection).toBe("after");
      const resumeOutcome = resumeFetch.deliver(
        assistantPage({
          direction: "after",
          startSeq: 17,
          endSeq: 24,
          maxSeq: 24,
          hasNewer: false,
          text: "Incremental catch-up",
        }),
      );
      expect(resumeOutcome).toBe("applied");
      await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      expect(tailTexts()).toEqual(["Timeline A cached", "Incremental catch-up"]);
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();

      // 2. Gap recovery with hasNewer: true walks every page without discarding or calling fetchLatestTail.
      chat.owner.recoverGap(AGENT_ID, { epoch: EPOCH, endSeq: 24 });
      const gapPage1 = await chat.nextFetch();
      expect(gapPage1.request.direction).toBe("after");
      expect(
        gapPage1.deliver(
          assistantPage({
            direction: "after",
            startSeq: 25,
            endSeq: 64,
            maxSeq: 80,
            hasNewer: true,
            text: "Gap page 1",
          }),
        ),
      ).toBe("applied");
      expect(tailTexts()).toEqual(["Timeline A cached", "Incremental catch-up", "Gap page 1"]);

      const gapPage2 = await chat.nextFetch();
      expect(gapPage2.request.direction).toBe("after");
      expect(
        gapPage2.deliver(
          assistantPage({
            direction: "after",
            startSeq: 65,
            endSeq: 80,
            maxSeq: 80,
            hasNewer: false,
            text: "Gap page 2",
          }),
        ),
      ).toBe("applied");
      await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      expect(tailTexts()).toEqual([
        "Timeline A cached",
        "Incremental catch-up",
        "Gap page 1",
        "Gap page 2",
      ]);
      expect(commits.at(-1)?.range?.endSeq).toBe(80);
    } finally {
      chat.owner.dispose();
    }
  });

  it("skips to fetchLatestTail when gap recovery overflows on a chat with no applied history", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const commits: CachedTimeline[] = [];
    const chat = openChat({
      readTimeline: async () => undefined,
      commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
    });

    try {
      const initialTail = await chat.nextFetch();
      expect(initialTail.request.direction).toBe("tail");
      // Park a gap recovery while the chat still has no applied cursor (!applied).
      chat.owner.recoverGap(AGENT_ID, { epoch: EPOCH, endSeq: 0 });
      expect(
        initialTail.deliver({
          requestId: "empty-tail",
          agentId: AGENT_ID,
          agent: null,
          direction: "tail",
          projection: "projected",
          reset: false,
          epoch: EPOCH,
          window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
          startCursor: null,
          endCursor: null,
          entries: [],
          error: null,
          hasNewer: false,
          hasOlder: false,
          staleCursor: false,
          gap: false,
        }),
      ).toBe("applied");
      const commitsAfterEmptyTail = commits.length;

      const gapFetch = await chat.nextFetch();
      expect(gapFetch.request).toMatchObject({
        direction: "after",
        cursor: { epoch: EPOCH, seq: 0 },
      });
      expect(
        gapFetch.deliver(
          assistantPage({
            direction: "after",
            startSeq: 1,
            endSeq: 40,
            maxSeq: 90,
            hasNewer: true,
            text: "Intermediate throwaway gap page",
          }),
        ),
      ).toBe("overflow");
      expect(tailTexts()).toEqual([]);
      expect(commits).toHaveLength(commitsAfterEmptyTail);

      const fallbackTail = await chat.nextFetch();
      expect(fallbackTail.request).toEqual(planTimelineTailFetch());
      expect(
        fallbackTail.deliver(
          assistantPage({
            direction: "tail",
            startSeq: 51,
            endSeq: 90,
            maxSeq: 90,
            hasNewer: false,
            text: "Authoritative latest tail",
          }),
        ),
      ).toBe("applied");

      await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      expect(tailTexts()).toEqual(["Authoritative latest tail"]);
      expect(commits.at(-1)?.range?.endSeq).toBe(90);
    } finally {
      chat.owner.dispose();
    }
  });

  it("clears initializing state when fetchLatestTail fails after overflow", async () => {
    const initKey = getInitKey(SERVER_ID, AGENT_ID);
    resolveInitDeferred(initKey);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().initializeSession(SERVER_ID, null);

    const chat = openChat(
      { readTimeline: async () => cachedTimelineA(), commitTimeline: () => undefined },
      {
        observe: () => ({
          ready: Promise.resolve({ timelines: { [AGENT_ID]: "behind" } }),
          release: async () => undefined,
        }),
      },
    );

    try {
      const afterFetch = await chat.nextFetch();
      expect(
        afterFetch.deliver(
          assistantPage({
            direction: "after",
            startSeq: 17,
            endSeq: 56,
            maxSeq: 76,
            hasNewer: true,
            text: "Overflow intermediate page",
          }),
        ),
      ).toBe("overflow");

      const tailFetch = await chat.nextFetch();
      tailFetch.fail(new Error("tail failed"));

      await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("error");
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();
    } finally {
      resolveInitDeferred(initKey);
      chat.owner.dispose();
    }
  });

  it("clears initializing state when a catch-up is cancelled before an in-flight overflow settles", async () => {
    const initKey = getInitKey(SERVER_ID, AGENT_ID);
    resolveInitDeferred(initKey);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().initializeSession(SERVER_ID, null);

    const chat = openChat(
      { readTimeline: async () => cachedTimelineA(), commitTimeline: () => undefined },
      {
        observe: () => ({
          ready: Promise.resolve({ timelines: { [AGENT_ID]: "behind" } }),
          release: async () => undefined,
        }),
      },
    );

    try {
      const afterFetch = await chat.nextFetch();
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        true,
      );
      expect(getInitDeferred(initKey)?.requestDirection).toBe("after");

      // Closing the tab cancels the catch-up while the chat stays resident in hidden retention.
      chat.owner.replaceVisibleAgentIds("test", []);
      chat.owner.replaceOpenTabAgentIds([]);

      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();

      // The in-flight page landing as overflow must finish processing without starting a tail
      // fallback or resurrecting an init deferred.
      expect(
        afterFetch.deliver(
          assistantPage({
            direction: "after",
            startSeq: 17,
            endSeq: 56,
            maxSeq: 76,
            hasNewer: true,
            text: "Late overflow after cancel",
          }),
        ),
      ).toBe("overflow");

      // Driving an unrelated chat fetch forces the cancelled continuation to complete first.
      chat.owner.replaceVisibleAgentIds("other", ["other-agent"]);
      const otherFetch = await chat.nextFetch();
      expect(otherFetch.agentId).toBe("other-agent");
      expect(chat.fetches).toEqual([]);
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();
    } finally {
      resolveInitDeferred(initKey);
      chat.owner.dispose();
    }
  });

  it("clears initializing state when an after page reports hasNewer without an endCursor", async () => {
    const initKey = getInitKey(SERVER_ID, AGENT_ID);
    resolveInitDeferred(initKey);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().initializeSession(SERVER_ID, null);

    const chat = openChat(
      { readTimeline: async () => cachedTimelineA(), commitTimeline: () => undefined },
      {
        observe: () => ({
          ready: Promise.resolve({ timelines: { [AGENT_ID]: "behind" } }),
          release: async () => undefined,
        }),
      },
    );

    try {
      const afterFetch = await chat.nextFetch();
      expect(
        afterFetch.deliver({
          ...assistantPage({
            direction: "after",
            startSeq: 17,
            endSeq: 26,
            maxSeq: 76,
            hasNewer: true,
            text: "Cursorless overflow page",
          }),
          endCursor: null,
        }),
      ).toBe("applied");

      await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("error");
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();
    } finally {
      resolveInitDeferred(initKey);
      chat.owner.dispose();
    }
  });

  it("clears initializing state on owner dispose without clobbering a replacement owner", async () => {
    const initKey = getInitKey(SERVER_ID, AGENT_ID);
    resolveInitDeferred(initKey);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().initializeSession(SERVER_ID, null);

    const first = openChat(
      { readTimeline: async () => cachedTimelineA(), commitTimeline: () => undefined },
      {
        observe: () => ({
          ready: Promise.resolve({ timelines: { [AGENT_ID]: "behind" } }),
          release: async () => undefined,
        }),
      },
    );
    let second: ReturnType<typeof openChat> | undefined;

    try {
      const staleFetch = await first.nextFetch();
      expect(getInitDeferred(initKey)?.requestDirection).toBe("after");

      // Online client replacement disposes the old owner while isConnected stays true.
      first.owner.dispose();
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();

      second = openChat(
        { readTimeline: async () => cachedTimelineA(), commitTimeline: () => undefined },
        {
          observe: () => ({
            ready: Promise.resolve({ timelines: { [AGENT_ID]: "behind" } }),
            release: async () => undefined,
          }),
        },
      );
      const currentFetch = await second.nextFetch();
      const currentDeferred = getInitDeferred(initKey);
      expect(currentDeferred?.requestDirection).toBe("after");

      // Reject the stale fetch and wait for an unrelated async read on the replacement owner so
      // the stale catch handler finishes while currentFetch is still pending.
      staleFetch.fail(new Error("stale client closed"));
      second.owner.replaceVisibleAgentIds("other", ["other-agent"]);
      const otherFetch = await second.nextFetch();
      expect(otherFetch.agentId).toBe("other-agent");

      expect(getInitDeferred(initKey)).toBe(currentDeferred);
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        true,
      );

      expect(
        currentFetch.deliver(
          assistantPage({
            direction: "after",
            startSeq: 17,
            endSeq: 26,
            maxSeq: 26,
            hasNewer: false,
            text: "Replacement owner synced",
          }),
        ),
      ).toBe("applied");
      await expect.poll(() => second!.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();
    } finally {
      resolveInitDeferred(initKey);
      first.owner.dispose();
      second?.owner.dispose();
    }
  });

  function displayOnlyCachedTimeline(): CachedTimeline {
    return {
      agentId: AGENT_ID,
      items: Array.from({ length: 8 }, (_, index) => {
        const seq = index + 1;
        return item(`cached-${seq}`, `m${seq}`, seq);
      }),
      range: null,
      hasOlder: true,
    };
  }

  function authoritativeTailRange(startSeq: number, endSeq: number): TimelineResponsePayload {
    return projectedPage({
      direction: "tail",
      epoch: EPOCH,
      startSeq,
      endSeq,
      maxSeq: endSeq,
      hasNewer: false,
      entries: Array.from({ length: endSeq - startSeq + 1 }, (_, index) => {
        const seq = startSeq + index;
        return assistantEntry({ startSeq: seq, endSeq: seq, text: `m${seq}` });
      }),
    });
  }

  async function verifyLateTailAfterCancel(input: {
    shouldRejectObserve?: (agentIds: string[]) => boolean;
    cancel: (chat: ReturnType<typeof openChat>) => Promise<void> | void;
    recover: (chat: ReturnType<typeof openChat>) => void;
  }): Promise<void> {
    const initKey = getInitKey(SERVER_ID, AGENT_ID);
    const expectInitCleared = () => {
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        false,
      );
      expect(getInitDeferred(initKey)).toBeUndefined();
    };
    resolveInitDeferred(initKey);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().initializeSession(SERVER_ID, null);

    const observedCursors: Array<Record<string, { epoch: string; seq: number }> | undefined> = [];
    const chat = openChat(
      { readTimeline: async () => displayOnlyCachedTimeline(), commitTimeline: () => undefined },
      {
        observe: (agentIds, cursors) => {
          observedCursors.push(cursors);
          if (input.shouldRejectObserve?.(agentIds)) {
            return {
              ready: Promise.reject(new Error("subscription failed")),
              release: async () => undefined,
            };
          }
          const timelines = cursors?.[AGENT_ID]
            ? {
                [AGENT_ID]:
                  cursors[AGENT_ID].seq >= 54 ? ("current" as const) : ("behind" as const),
              }
            : undefined;
          return {
            ready: Promise.resolve(timelines && agentIds.includes(AGENT_ID) ? { timelines } : {}),
            release: async () => undefined,
          };
        },
      },
    );

    try {
      const tailFetch = await chat.nextFetch();
      expect(tailFetch.request).toEqual(planTimelineTailFetch());
      expect(tailTexts()).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"]);
      expect(useSessionStore.getState().sessions[SERVER_ID]?.initializingAgents.get(AGENT_ID)).toBe(
        true,
      );
      expect(getInitDeferred(initKey)?.requestDirection).toBe("tail");

      await input.cancel(chat);
      expectInitCleared();

      // The in-flight authoritative tail (>40 rows ahead) lands after the latch was cleared.
      expect(tailFetch.deliver(authoritativeTailRange(50, 54))).toBe("applied");
      expect(tailTexts()).toEqual(["m50", "m51", "m52", "m53", "m54"]);
      expect(
        selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
      ).toMatchObject({
        status: "synced",
        range: { epoch: EPOCH, startSeq: 50, endSeq: 54 },
        older: "available",
      });
      expectInitCleared();

      input.recover(chat);
      await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      expect(observedCursors.at(-1)?.[AGENT_ID]).toEqual({ epoch: EPOCH, seq: 54 });
      expect(tailTexts()).toEqual(["m50", "m51", "m52", "m53", "m54"]);
      expectInitCleared();
    } finally {
      resolveInitDeferred(initKey);
      chat.owner.dispose();
    }
  }

  it("replaces un-ranged cached rows when a late tail arrives after closing the tab mid-catch-up", async () => {
    await verifyLateTailAfterCancel({
      cancel(chat) {
        // Closing the tab cancels the catch-up while keeping the chat resident in hidden retention.
        chat.owner.replaceVisibleAgentIds("test", []);
        chat.owner.replaceOpenTabAgentIds([]);
      },
      recover(chat) {
        chat.owner.replaceVisibleAgentIds("test", [AGENT_ID]);
        chat.owner.replaceOpenTabAgentIds([AGENT_ID]);
      },
    });
  });

  it("replaces un-ranged cached rows when a late tail arrives after a failed subscription cancels catch-up", async () => {
    let rejectedOtherAgent = false;
    await verifyLateTailAfterCancel({
      shouldRejectObserve(agentIds) {
        if (rejectedOtherAgent || !agentIds.includes("other-agent")) return false;
        rejectedOtherAgent = true;
        return true;
      },
      async cancel(chat) {
        // A failing membership reconcile cancels the in-flight catch-up and clears the init latch.
        chat.owner.replaceVisibleAgentIds("other", ["other-agent"]);
        await expect.poll(() => chat.owner.getAgentTimelineStatus(AGENT_ID)).toBe("error");
      },
      recover(chat) {
        chat.owner.retryVisibleAgentTimeline(AGENT_ID);
      },
    });
  });
});

function createSqliteCache() {
  const database = new DatabaseSync(":memory:");
  let beforeRead = async () => {};
  const connection: ReplicaSqliteConnection = {
    async exec(sql) {
      database.exec(sql);
    },
    async run(sql, params = []) {
      database.prepare(sql).run(...params);
    },
    async all<Row>(sql: string, params: readonly SqliteValue[] = []) {
      const rows = database.prepare(sql).all(...params) as Row[];
      if (sql.includes("FROM rows") && sql.includes("WHERE")) await beforeRead();
      return rows;
    },
    async transaction(operation) {
      database.exec("BEGIN IMMEDIATE");
      try {
        await operation(connection);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const storage = createSqliteReplicaRowStore({ open: async () => connection }, 1);
  const cache = new ReplicaCache(storage, { clearLegacyCache: async () => {} });
  return {
    cache,
    database,
    reopen: () => new ReplicaCache(storage, { clearLegacyCache: async () => {} }),
    holdRead: (operation: () => Promise<void>) => {
      beforeRead = operation;
    },
  };
}

// One source row per projected entry, with a prompt at seq 5, 15, ..., 75.
function longTimelineEntry(seq: number): TimelineResponsePayload["entries"][number] {
  return {
    provider: "codex",
    item:
      seq % 10 === 5
        ? { type: "user_message", text: `Prompt ${seq}`, messageId: `prompt-${seq}` }
        : {
            type: "tool_call",
            callId: `call-${seq}`,
            name: "Read",
            status: "completed",
            detail: { type: "read", filePath: `/tmp/${seq}.ts` },
            error: null,
          },
    timestamp: new Date(Date.UTC(2026, 7, 26, 10, 0, seq)).toISOString(),
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
  };
}

function longTimelinePage(input: {
  direction: "tail" | "before" | "after";
  startSeq: number;
  endSeq: number;
  hasOlder: boolean;
}): TimelineResponsePayload {
  const entries = [];
  for (let seq = input.startSeq; seq <= input.endSeq; seq += 1)
    entries.push(longTimelineEntry(seq));
  return {
    requestId: `${input.direction}-${input.startSeq}`,
    agentId: AGENT_ID,
    agent: null,
    direction: input.direction,
    projection: "projected",
    reset: false,
    epoch: "epoch-1",
    window: { minSeq: 1, maxSeq: 80, nextSeq: 81 },
    startCursor: entries.length > 0 ? { epoch: "epoch-1", seq: input.startSeq } : null,
    endCursor: entries.length > 0 ? { epoch: "epoch-1", seq: input.endSeq } : null,
    entries,
    error: null,
    hasNewer: false,
    hasOlder: input.hasOlder,
    staleCursor: false,
    gap: false,
  };
}

function ownerWithRequests(storage: TimelineReplicaStorage) {
  const requests: ProjectedTimelineForwardFetchPlan[] = [];
  const replica = createTimelineReplica({
    serverId: SERVER_ID,
    storage,
    prepareAgent: async () => undefined,
  });
  const owner = createViewedTimelineOwner({
    serverId: SERVER_ID,
    replica,
    replaceDemandedAgentIds: () => undefined,
    applyTurnLiveness: () => undefined,
    ports: {
      afterPaint: afterPaintScheduler,
      canCheckFreshness: () => false,
      observe: () => ({ ready: Promise.resolve(), release: async () => undefined }),
      fetchPage: async (_agentId, request) => {
        requests.push(request);
        return { outcome: "applied", hasNewer: false, endCursor: null };
      },
      fetchLatestTail: async () => undefined,
      reportError: () => undefined,
    },
  });
  return { owner, requests };
}

function timelineSeqs(): number[] {
  const timeline = selectAgentTimelineState(
    useSessionStore.getState().sessions[SERVER_ID],
    AGENT_ID,
  );
  return timeline.status === "cold"
    ? []
    : timeline.items.map((timelineItem) => timelineItem.timelineCursor?.seq ?? -1);
}

function seqRange(first: number, last: number): number[] {
  const seqs = [];
  for (let seq = first; seq <= last; seq += 1) seqs.push(seq);
  return seqs;
}

describe("SQLite baseline restoration", () => {
  it.each([false, true])(
    "keeps display-only cached history under a live event (synced=%s)",
    async (synced) => {
      useSessionStore.getState().initializeSession(SERVER_ID, null);
      const { cache, database, holdRead } = createSqliteCache();
      cache.setHosts([SERVER_ID]);
      cache.commitTimeline(SERVER_ID, AGENT_ID, {
        ...cachedTimeline(),
        items: [item("earlier", "earlier", 1), ...cachedTimeline().items],
        range: null,
      });
      await cache.flush();
      holdRead(async () => {
        if (synced) applySynced(AGENT_ID, 8);
        else
          useSessionStore.getState().setAgentStreamState(SERVER_ID, AGENT_ID, {
            head: [item("cached", "cached", 4), item("live", "live", 5)],
          });
      });
      const replica = createTimelineReplica({
        serverId: SERVER_ID,
        storage: cache,
        prepareAgent: async () => {},
      });
      await replica.prepare(AGENT_ID).done;
      const session = useSessionStore.getState().sessions[SERVER_ID];
      const timeline = selectAgentTimelineState(session, AGENT_ID);
      expect(timeline.status).toBe(synced ? "synced" : "painted");
      expect([
        ...(timeline.status === "cold" ? [] : timeline.items),
        ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
      ]).toEqual(
        synced
          ? [item(`network-${AGENT_ID}`, "network", 8)]
          : [item("earlier", "earlier", 1), item("cached", "cached", 4), item("live", "live", 5)],
      );
      expect(loadedEnd()).toEqual(synced ? { epoch: "epoch-1", endSeq: 8 } : undefined);
      database.close();
    },
  );

  it("starts the timeline disk read while agent preparation is pending", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const { cache, database, holdRead } = createSqliteCache();
    cache.setHosts([SERVER_ID]);
    cache.commitTimeline(SERVER_ID, AGENT_ID, cachedTimeline());
    await cache.flush();
    let readStarted = false;
    let release!: () => void;
    const agentReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    holdRead(async () => {
      readStarted = true;
    });
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: cache,
      prepareAgent: () => agentReady,
    });
    const preparation = replica.prepare(AGENT_ID).done;
    try {
      await expect.poll(() => readStarted, { timeout: 500 }).toBe(true);
    } finally {
      release();
      await preparation;
      database.close();
    }
  });

  it("reopens a trimmed long chat with forward catch-up and pages older history from its boundary", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const { cache, database, reopen } = createSqliteCache();
    cache.setHosts([SERVER_ID]);
    const first = ownerWithRequests(cache);
    first.owner.applyTimelineResponse(
      longTimelinePage({ direction: "tail", startSeq: 41, endSeq: 220, hasOlder: true }),
    );
    first.owner.applyTimelineResponse(
      longTimelinePage({ direction: "before", startSeq: 1, endSeq: 40, hasOlder: false }),
    );
    expect(timelineSeqs()).toHaveLength(220);
    first.owner.dispose();
    await cache.flush();

    useSessionStore.getState().clearSession(SERVER_ID);
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const restoredCache = reopen();
    restoredCache.setHosts([SERVER_ID]);
    const second = ownerWithRequests(restoredCache);
    try {
      second.owner.setConnected(true);
      second.owner.replaceVisibleAgentIds("test", [AGENT_ID]);

      await expect.poll(() => second.requests).toHaveLength(1);
      expect(second.requests[0]).toMatchObject({
        direction: "after",
        cursor: { epoch: "epoch-1", seq: 220 },
      });
      // The newest 200 start at seq 21. The first complete turn starts at 25.
      expect(timelineSeqs()).toEqual(seqRange(25, 220));

      second.owner.applyTimelineResponse(
        longTimelinePage({ direction: "after", startSeq: 221, endSeq: 220, hasOlder: true }),
      );
      const synced = selectAgentTimelineState(
        useSessionStore.getState().sessions[SERVER_ID],
        AGENT_ID,
      );
      expect(synced).toMatchObject({
        status: "synced",
        range: { epoch: "epoch-1", startSeq: 25, endSeq: 220 },
        older: "available",
      });
      if (synced.status !== "synced" || !synced.range) throw new Error("timeline not synced");
      expect(
        planTimelineOlderFetch({ epoch: synced.range.epoch, seq: synced.range.startSeq }),
      ).toMatchObject({ direction: "before", cursor: { epoch: "epoch-1", seq: 25 } });

      // The daemon answers `before 25` with every entry anchored at or below 24.
      second.owner.applyTimelineResponse(
        longTimelinePage({ direction: "before", startSeq: 1, endSeq: 24, hasOlder: false }),
      );
      expect(timelineSeqs()).toEqual(seqRange(1, 220));
      expect(
        selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
      ).toMatchObject({ range: { startSeq: 1, endSeq: 220 }, older: "none" });
    } finally {
      second.owner.dispose();
      database.close();
    }
  });
});

describe("timeline memory lifetime", () => {
  const ACTIVE = "active-agent";
  const OTHER = "other-agent";
  const ARCHIVED = "archived-agent";
  /** An agent whose row never got its archive timestamp, in a workspace that was archived. */
  const IN_ARCHIVED_WORKSPACE = "agent-in-archived-workspace";
  const ARCHIVED_WORKSPACE = "archived-workspace";
  const openOwners: ViewedTimelineOwner[] = [];
  afterEach(() => {
    for (const owner of openOwners.splice(0)) owner.dispose();
  });

  function directoryEntry(id: string): FetchAgentsEntry {
    return {
      agent: agentPayload(id),
      project: {
        projectKey: "/repo",
        projectName: "repo",
        checkout: {
          cwd: "/repo",
          isGit: false,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
        },
      },
    };
  }

  function historyPage(agentId: string): TimelineResponsePayload {
    return {
      requestId: `tail-${agentId}`,
      agentId,
      agent: null,
      direction: "tail",
      projection: "projected",
      reset: false,
      epoch: "epoch-1",
      window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
      startCursor: { epoch: "epoch-1", seq: 1 },
      endCursor: { epoch: "epoch-1", seq: 1 },
      entries: [
        {
          provider: "codex",
          item: { type: "assistant_message", text: `history of ${agentId}` },
          timestamp: "2026-08-26T10:00:00.000Z",
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
          collapsed: [],
        },
      ],
      error: null,
      hasNewer: false,
      hasOlder: false,
      staleCursor: false,
      gap: false,
    };
  }

  /**
   * A host with an active directory and a viewed-timeline owner. Fetches reach the store the
   * way the host runtime delivers them: the agent row first, then the page, whether or not
   * the catch-up that asked for it is still current.
   */
  function openHost(
    activeAgentIds: string[],
    storage: TimelineReplicaStorage = {
      readTimeline: async () => undefined,
      commitTimeline: () => undefined,
    },
  ) {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const directory = new AgentDirectoryReplica(SERVER_ID, () => undefined);
    const workspaces = new WorkspaceDirectoryReplica(SERVER_ID);
    workspaces.commitSnapshot(
      {
        workspaces: new Map([[WORKSPACE, normalizeWorkspaceDescriptor(workspaceDescriptor())]]),
        projects: new Map(),
      },
      [],
    );
    directory.commitSnapshot(activeAgentIds.map(directoryEntry), []);
    const requests: Array<ProjectedTimelineForwardFetchPlan & { agentId: string }> = [];
    const held = new Map<string, () => void>();
    const holding = new Set<string>();
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage,
      prepareAgent: async () => undefined,
    });
    const owner: ViewedTimelineOwner = createViewedTimelineOwner({
      serverId: SERVER_ID,
      replica,
      replaceDemandedAgentIds: () => undefined,
      applyTurnLiveness: () => undefined,
      ports: {
        afterPaint: afterPaintScheduler,
        canCheckFreshness: () => false,
        observe: () => ({ ready: Promise.resolve(), release: async () => undefined }),
        fetchPage: async (agentId, request) => {
          requests.push({ agentId, ...request });
          if (holding.has(agentId)) {
            await new Promise<void>((resolve) => held.set(agentId, resolve));
          }
          if (agentId === ARCHIVED) {
            directory.submitTimelineAgent(
              directory.captureTimeline(agentId),
              agentPayload(agentId, "2026-09-11T00:00:00.000Z"),
            );
          }
          if (agentId === IN_ARCHIVED_WORKSPACE) {
            directory.submitTimelineAgent(
              directory.captureTimeline(agentId),
              agentPayload(agentId, undefined, ARCHIVED_WORKSPACE),
            );
          }
          const page = historyPage(agentId);
          // Nothing was written since the first page, so a catch-up after it is empty.
          owner.applyTimelineResponse(
            request.direction === "after"
              ? { ...page, direction: "after", entries: [], startCursor: null, endCursor: null }
              : page,
          );
          return { hasNewer: false, endCursor: null, outcome: "applied" };
        },
        fetchLatestTail: async () => undefined,
        reportError: () => undefined,
      },
    });
    owner.setConnected(true);
    openOwners.push(owner);
    return {
      directory,
      workspaces,
      owner,
      requests,
      get fetches() {
        return requests.map((request) => request.agentId);
      },
      view(agentIds: string[]) {
        owner.replaceVisibleAgentIds("workspace", agentIds);
      },
      hold(agentId: string) {
        holding.add(agentId);
      },
      async deliverHeld(agentId: string) {
        await expect.poll(() => held.has(agentId)).toBe(true);
        held.get(agentId)?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    };
  }

  function workspaceDescriptor(): WorkspaceDescriptorPayload {
    return {
      id: WORKSPACE,
      projectId: "project",
      projectDisplayName: "project",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "worktree",
      name: WORKSPACE,
      title: WORKSPACE,
      status: "done",
      activityAt: null,
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    };
  }

  function timelineStatus(agentId: string): string {
    return selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], agentId).status;
  }

  function residentAgentIds(): string[] {
    const session = useSessionStore.getState().sessions[SERVER_ID];
    if (!session) return [];
    return [
      ...new Set([
        ...session.agentStreamTail.keys(),
        ...session.agentStreamHead.keys(),
        ...session.agentTimelineCursor.keys(),
        ...session.agentAuthoritativeHistoryApplied.keys(),
        ...session.agentTimelineHasOlder.keys(),
        ...session.agentTimelineHasNewer.keys(),
        ...session.agentHistorySyncGeneration.keys(),
      ]),
    ].sort();
  }

  it("keeps hidden active chats cached and switches back without a fetch", async () => {
    const host = openHost([ACTIVE, OTHER]);
    host.view([ACTIVE]);
    await expect.poll(() => timelineStatus(ACTIVE)).toBe("synced");
    host.view([OTHER]);
    await expect.poll(() => timelineStatus(OTHER)).toBe("synced");
    host.view([ACTIVE]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(timelineStatus(ACTIVE)).toBe("synced");
    expect(timelineStatus(OTHER)).toBe("synced");
    expect(host.fetches).toEqual([ACTIVE, OTHER]);
  });

  it("releases a hidden chat's timeline when its agent is archived", async () => {
    const host = openHost([ACTIVE, OTHER]);
    host.view([ACTIVE]);
    await expect.poll(() => timelineStatus(ACTIVE)).toBe("synced");
    host.view([OTHER]);
    await expect.poll(() => timelineStatus(OTHER)).toBe("synced");

    host.directory.applyDelta({ kind: "remove", agentId: ACTIVE });

    expect(timelineStatus(ACTIVE)).toBe("cold");
    expect(residentAgentIds()).toEqual([OTHER]);
  });

  it("releases an archived chat's timeline once its tab is no longer shown", async () => {
    const host = openHost([ACTIVE]);
    host.view([ACTIVE]);
    await expect.poll(() => timelineStatus(ACTIVE)).toBe("synced");

    host.directory.archive(ACTIVE, "2026-09-11T00:00:00.000Z");
    expect(timelineStatus(ACTIVE)).toBe("synced");
    host.view([]);

    expect(timelineStatus(ACTIVE)).toBe("cold");
    expect(residentAgentIds()).toEqual([]);
  });

  it("releases every timeline of a workspace when the active list drops its agents", async () => {
    const host = openHost([ACTIVE, OTHER]);
    host.view([ACTIVE]);
    await expect.poll(() => timelineStatus(ACTIVE)).toBe("synced");
    host.view([OTHER]);
    await expect.poll(() => timelineStatus(OTHER)).toBe("synced");
    host.view([]);

    host.directory.commitSnapshot([], []);

    expect(residentAgentIds()).toEqual([]);
  });

  it("releases hidden timelines of a removed workspace whose agent rows still look active", async () => {
    const host = openHost([ACTIVE, OTHER]);
    host.view([ACTIVE]);
    await expect.poll(() => timelineStatus(ACTIVE)).toBe("synced");
    host.view([OTHER]);
    await expect.poll(() => timelineStatus(OTHER)).toBe("synced");

    host.workspaces.removeWorkspaceSnapshot(WORKSPACE);

    expect(timelineStatus(OTHER)).toBe("synced");
    expect(residentAgentIds()).toEqual([OTHER]);
    host.view([]);
    expect(residentAgentIds()).toEqual([]);
  });

  it("releases a History chat whose unarchived row belongs to an archived workspace", async () => {
    const host = openHost([ACTIVE]);
    host.view([IN_ARCHIVED_WORKSPACE]);
    await expect.poll(() => timelineStatus(IN_ARCHIVED_WORKSPACE)).toBe("synced");

    host.view([]);

    expect(timelineStatus(IN_ARCHIVED_WORKSPACE)).toBe("cold");
    expect(residentAgentIds()).toEqual([]);
  });

  it("keeps an archived chat open from History through active-list syncs and releases it on leave", async () => {
    const host = openHost([ACTIVE]);
    host.view([ARCHIVED]);
    await expect.poll(() => timelineStatus(ARCHIVED)).toBe("synced");

    host.directory.commitSnapshot([directoryEntry(ACTIVE)], []);
    host.directory.applyDelta({ kind: "remove", agentId: ARCHIVED });
    expect(timelineStatus(ARCHIVED)).toBe("synced");

    host.view([]);
    expect(timelineStatus(ARCHIVED)).toBe("cold");
    expect(residentAgentIds()).toEqual([]);

    host.view([ARCHIVED]);
    await expect.poll(() => timelineStatus(ARCHIVED)).toBe("synced");
    expect(host.fetches).toEqual([ARCHIVED, ARCHIVED]);
  });

  it("ignores a History read that answers after the archived chat was left", async () => {
    const host = openHost([ACTIVE]);
    host.hold(ARCHIVED);
    host.view([ARCHIVED]);
    await expect.poll(() => host.fetches).toEqual([ARCHIVED]);

    host.view([]);
    await host.deliverHeld(ARCHIVED);

    expect(timelineStatus(ARCHIVED)).toBe("cold");
    expect(residentAgentIds()).toEqual([]);
  });

  it("does not paint a cached archived chat back after it was left", async () => {
    let finishRead!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    let reading = false;
    const host = openHost([ACTIVE], {
      readTimeline: async (_serverId, agentId) => {
        reading = true;
        await readStarted;
        return { ...cachedTimeline(), agentId };
      },
      commitTimeline: () => undefined,
    });
    host.view([ARCHIVED]);
    await expect.poll(() => reading).toBe(true);

    host.view([]);
    finishRead();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(timelineStatus(ARCHIVED)).toBe("cold");
    expect(residentAgentIds()).toEqual([]);
  });

  describe("hidden chats beyond the retention limit", () => {
    const LIMIT = hiddenTimelineRetentionLimit;
    /** One more than can be hidden at once, plus the chat left on screen. */
    const CHATS = Array.from({ length: LIMIT + 2 }, (_, index) => `chat-${index + 10}`);
    const OLDEST = CHATS[0];
    const ALL_BUT_SECOND = CHATS.filter((agentId) => agentId !== CHATS[1]);

    async function waitForSynced(agentId: string) {
      await expect.poll(() => timelineStatus(agentId)).toBe("synced");
    }

    async function visit(host: ReturnType<typeof openHost>, agentId: string) {
      host.view([agentId]);
      await waitForSynced(agentId);
    }

    async function visitAll(host: ReturnType<typeof openHost>) {
      for (const agentId of CHATS) await visit(host, agentId);
    }

    it("releases the least recently shown chat and keeps the rest", async () => {
      const host = openHost(CHATS);

      await visitAll(host);

      expect(timelineStatus(OLDEST)).toBe("cold");
      expect(residentAgentIds()).toEqual(CHATS.slice(1));
    });

    it("counts a chat shown again as the most recent", async () => {
      const host = openHost(CHATS);
      for (const agentId of CHATS.slice(0, -1)) await visit(host, agentId);
      await visit(host, OLDEST);

      await visit(host, CHATS.at(-1) ?? "");

      expect(timelineStatus(OLDEST)).toBe("synced");
      expect(timelineStatus(CHATS[1])).toBe("cold");
    });

    it("never releases a shown chat", async () => {
      const host = openHost(CHATS);
      for (const agentId of CHATS) {
        host.owner.replaceVisibleAgentIds(agentId, [agentId]);
        await waitForSynced(agentId);
      }

      expect(residentAgentIds()).toEqual(CHATS);
    });

    it("reads a released chat from the replica and catches it up when shown again", async () => {
      const { cache, database } = createSqliteCache();
      cache.setHosts([SERVER_ID]);
      try {
        const host = openHost(CHATS, cache);
        await visitAll(host);
        await cache.flush();
        const fetchesBefore = host.fetches.length;

        await visit(host, OLDEST);

        expect(host.fetches.slice(fetchesBefore)).toEqual([OLDEST]);
        // Only what the replica does not already hold is asked for.
        expect(host.requests.at(-1)).toMatchObject({
          agentId: OLDEST,
          direction: "after",
          cursor: { epoch: "epoch-1", seq: 1 },
        });
        const session = useSessionStore.getState().sessions[SERVER_ID];
        expect(session?.agentStreamTail.get(OLDEST)).toEqual([
          expect.objectContaining({ kind: "assistant_message", text: `history of ${OLDEST}` }),
        ]);
      } finally {
        database.close();
      }
    });

    it("keeps a chat that a hidden panel still mounts until its last panel unmounts", async () => {
      const host = openHost(CHATS);
      await visit(host, OLDEST);
      const { mountAgentTimeline } = useSessionStore.getState();
      const unmountTab = mountAgentTimeline(SERVER_ID, OLDEST);
      const unmountSheet = mountAgentTimeline(SERVER_ID, OLDEST);

      await visitAll(host);
      unmountTab();
      // Hiding the last chat puts one more than the limit out of sight. The mounted chat is the
      // oldest, so the next one goes.
      host.view([]);
      expect(timelineStatus(OLDEST)).toBe("synced");
      expect(timelineStatus(CHATS[1])).toBe("cold");

      unmountSheet();
      await visit(host, CHATS[1]);
      expect(timelineStatus(OLDEST)).toBe("cold");
    });

    it("keeps a chat whose send the host has not acknowledged", async () => {
      const host = openHost(CHATS);
      await visit(host, OLDEST);
      useSessionStore.getState().beginAgentMessageSubmission(SERVER_ID, OLDEST, {
        kind: "user_message",
        id: "unsent",
        clientMessageId: "unsent",
        text: "still sending",
        timestamp: new Date("2026-08-26T10:00:01.000Z"),
      });

      await visitAll(host);

      expect(timelineStatus(OLDEST)).toBe("synced");
      expect(timelineStatus(CHATS[1])).toBe("synced");
    });

    it("counts the transcripts a replaced owner left in memory", async () => {
      const first = openHost(CHATS);
      for (const agentId of CHATS.slice(0, -1)) await visit(first, agentId);
      first.owner.dispose();

      // A connection switch builds a new client, and with it a new owner over the same session.
      const second = openHost(CHATS);
      await visit(second, CHATS.at(-1) ?? "");

      expect(residentAgentIds()).toEqual(CHATS.slice(1));
    });

    it("releases the rows of a chat that closing a tab pushes past the limit", async () => {
      const host = openHost(CHATS);
      await visit(host, OLDEST);
      const unmount = useSessionStore.getState().mountAgentTimeline(SERVER_ID, OLDEST);
      await visitAll(host);
      unmount();

      host.owner.replaceOpenTabAgentIds(ALL_BUT_SECOND);

      expect(residentAgentIds()).toEqual(CHATS.slice(1));
    });

    it("keeps the recency order a replaced owner left", async () => {
      const first = openHost(CHATS);
      for (const agentId of CHATS.slice(0, -1)) await visit(first, agentId);
      await visit(first, OLDEST);
      first.owner.dispose();

      const second = openHost(CHATS);
      await visit(second, CHATS.at(-1) ?? "");

      expect(residentAgentIds()).toEqual(ALL_BUT_SECOND);
    });

    it("drops live rows and late pages for a released chat", async () => {
      const host = openHost(CHATS);
      await visitAll(host);

      expect(host.owner.applyTimelineResponse(historyPage(OLDEST))).toBe("discarded");
      host.owner.applyStreamEvent(OLDEST, {
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "user_message", text: "late", messageId: "late" },
        },
        seq: 2,
        epoch: "epoch-1",
        timestamp: new Date("2026-08-26T10:00:01.000Z"),
      });

      expect(residentAgentIds()).toEqual(CHATS.slice(1));
    });
  });
});

describe("TimelineReplica synchronous preparation", () => {
  afterEach(() => {
    useSessionStore.getState().clearSession(SERVER_ID);
  });

  function setupSession(agentId: string = AGENT_ID) {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    useSessionStore
      .getState()
      .setAgents(
        SERVER_ID,
        new Map([[agentId, normalizeAgentSnapshot(agentPayload(agentId), SERVER_ID)]]),
      );
  }

  it("hydrates synchronously before any microtask tick and skips async readTimeline", async () => {
    setupSession();
    let asyncReads = 0;
    let syncReads = 0;
    let prepareAgentCalls = 0;
    const prepareAgentDone = createDeferred();
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => {
          asyncReads += 1;
          return undefined;
        },
        readTimelineSync: () => {
          syncReads += 1;
          return cachedTimeline();
        },
        commitTimeline: () => undefined,
      },
      prepareAgent: () => {
        prepareAgentCalls += 1;
        return prepareAgentDone.promise;
      },
    });

    const preparation = replica.prepare(AGENT_ID).done;

    const session = useSessionStore.getState().sessions[SERVER_ID];
    const timeline = selectAgentTimelineState(session, AGENT_ID);
    expect(syncReads).toBe(1);
    expect(asyncReads).toBe(0);
    expect(prepareAgentCalls).toBe(1);
    expect(hasRestoredCachedTimeline(session, AGENT_ID)).toBe(true);
    expect(timeline).toMatchObject({
      status: "painted",
      items: [expect.objectContaining({ id: "cached", text: "cached" })],
    });
    expect(loadedEnd()).toEqual({ epoch: "epoch-1", endSeq: 4 });
    expect(
      useSessionStore.getState().sessions[SERVER_ID]?.agentTimelineCursor.get(AGENT_ID),
    ).toEqual({ epoch: "epoch-1", startSeq: 1, endSeq: 4 });

    prepareAgentDone.resolve();
    await preparation;
    expect(asyncReads).toBe(0);
  });

  it("propagates prepareAgent rejection after synchronous hydration", async () => {
    setupSession();
    const failure = new Error("agent preparation failed");
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => undefined,
        readTimelineSync: () => cachedTimeline(),
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => {
        throw failure;
      },
    });

    const preparation = replica.prepare(AGENT_ID).done;
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID).status,
    ).toBe("painted");
    await expect(preparation).rejects.toBe(failure);
  });

  it("marks a definitive sync cache miss (null) restored without calling async readTimeline", async () => {
    setupSession();
    let syncReads = 0;
    let asyncReads = 0;
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => {
          asyncReads += 1;
          return cachedTimeline();
        },
        readTimelineSync: () => {
          syncReads += 1;
          return null;
        },
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const preparation = replica.prepare(AGENT_ID).done;
    const session = useSessionStore.getState().sessions[SERVER_ID];
    expect(syncReads).toBe(1);
    expect(asyncReads).toBe(0);
    expect(hasRestoredCachedTimeline(session, AGENT_ID)).toBe(true);
    expect(selectAgentTimelineState(session, AGENT_ID).status).toBe("cold");

    await preparation;
    expect(asyncReads).toBe(0);
  });

  it("falls back to async readTimeline when readTimelineSync returns undefined", async () => {
    setupSession();
    let syncReads = 0;
    let asyncReads = 0;
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => {
          asyncReads += 1;
          return cachedTimeline();
        },
        readTimelineSync: () => {
          syncReads += 1;
          return undefined;
        },
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const preparation = replica.prepare(AGENT_ID).done;
    expect(syncReads).toBe(1);
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID).status,
    ).toBe("cold");

    await preparation;
    expect(asyncReads).toBe(1);
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
    ).toMatchObject({
      status: "painted",
      items: [expect.objectContaining({ id: "cached", text: "cached" })],
    });
    expect(
      useSessionStore.getState().sessions[SERVER_ID]?.agentTimelineCursor.get(AGENT_ID),
    ).toEqual({ epoch: "epoch-1", startSeq: 1, endSeq: 4 });
  });

  it("skips readTimelineSync when the timeline is already synced", async () => {
    setupSession();
    applySynced(AGENT_ID, 10);
    let syncReads = 0;
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => cachedTimeline(),
        readTimelineSync: () => {
          syncReads += 1;
          return cachedTimeline();
        },
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    await replica.prepare(AGENT_ID).done;
    expect(syncReads).toBe(0);
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID).status,
    ).toBe("synced");
  });

  it("has no loaded end for a display-only sync timeline", async () => {
    setupSession();
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => undefined,
        readTimelineSync: () => ({
          agentId: AGENT_ID,
          items: [item("display", "display", 2)],
          range: null,
          hasOlder: false,
        }),
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const preparation = replica.prepare(AGENT_ID).done;
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID),
    ).toMatchObject({
      status: "painted",
      items: [expect.objectContaining({ id: "display", text: "display" })],
    });
    expect(loadedEnd()).toBeUndefined();
    expect(
      useSessionStore.getState().sessions[SERVER_ID]?.agentTimelineCursor.get(AGENT_ID),
    ).toBeUndefined();
    await preparation;
  });

  it("merges live stream items on the sync fast path before catch-up", async () => {
    setupSession();
    useSessionStore.getState().setAgentStreamState(SERVER_ID, AGENT_ID, {
      tail: [],
      head: [item("live", "live", 5)],
    });
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => undefined,
        readTimelineSync: () => cachedTimeline(),
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const preparation = replica.prepare(AGENT_ID).done;
    const timeline = selectAgentTimelineState(
      useSessionStore.getState().sessions[SERVER_ID],
      AGENT_ID,
    );
    expect(timeline).toMatchObject({
      status: "painted",
      items: [expect.objectContaining({ id: "cached", text: "cached" })],
    });
    expect(
      useSessionStore.getState().sessions[SERVER_ID]?.agentTimelineCursor.get(AGENT_ID),
    ).toEqual({ epoch: "epoch-1", startSeq: 1, endSeq: 4 });
    expect(useSessionStore.getState().sessions[SERVER_ID]?.agentStreamHead.get(AGENT_ID)).toEqual([
      expect.objectContaining({ id: "live", text: "live" }),
    ]);
    await preparation;
  });

  it("works unchanged when readTimelineSync is omitted (web/memory storage)", async () => {
    setupSession();
    const replica = createTimelineReplica({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => cachedTimeline(),
        commitTimeline: () => undefined,
      },
      prepareAgent: async () => undefined,
    });

    const preparation = replica.prepare(AGENT_ID).done;
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID).status,
    ).toBe("cold");
    await preparation;
    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID).status,
    ).toBe("painted");
  });
});

describe("tail fetch for a chat with no cached history", () => {
  const reply = (seq: number) => ({
    type: "assistant_message" as const,
    text: `reply ${seq}`,
    messageId: `reply-${seq}`,
  });
  const liveReply = (owner: ViewedTimelineOwner, seq: number) => {
    owner.applyStreamEvent(AGENT_ID, {
      event: { type: "timeline", provider: "codex", item: reply(seq) } as AgentStreamEventPayload,
      seq,
      epoch: "epoch-1",
      timestamp: new Date("2026-08-26T10:00:00.000Z"),
    });
    owner.flushStreamAgent(AGENT_ID);
  };
  const page = (direction: "tail" | "after", startSeq: number, endSeq: number) =>
    projectedPage({
      direction,
      epoch: "epoch-1",
      startSeq,
      endSeq,
      maxSeq: endSeq,
      hasNewer: false,
      entries: Array.from({ length: endSeq - startSeq + 1 }, (_, index) => {
        const seq = startSeq + index;
        return {
          provider: "codex",
          item: reply(seq),
          timestamp: "2026-08-26T10:00:00.000Z",
          seqStart: seq,
          seqEnd: seq,
          sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
          collapsed: [],
        };
      }),
    });

  // The host holds rows 1 to 3 when it reads the tail; row 4 is what a later read returns.
  function openUncachedChat({ appendedRows = 1 } = {}) {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const paint = createManualAfterPaintScheduler();
    const commits: CachedTimeline[] = [];
    const followUpPage = (): TimelineResponsePayload =>
      appendedRows > 0
        ? page("after", 4, 3 + appendedRows)
        : { ...page("after", 4, 3), startCursor: null, endCursor: null };
    const attach = createDeferred();
    const answer = createDeferred();
    const requests: ProjectedTimelineForwardFetchPlan[] = [];
    const outcomes: TimelineResponseOutcome[] = [];
    const owner: ViewedTimelineOwner = createOwner(
      {
        readTimeline: async () => undefined,
        readTimelineSync: () => null,
        commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
      },
      undefined,
      async (_agentId, request) => {
        requests.push(request);
        await answer.promise;
        const response = request.direction === "tail" ? page("tail", 1, 3) : followUpPage();
        const outcome = owner.applyTimelineResponse(response);
        outcomes.push(outcome);
        if (outcome === "stale") throw new Error("Unexpected stale page");
        return { hasNewer: false, endCursor: response.endCursor, outcome };
      },
      () => ({ ready: attach.promise, release: async () => undefined }),
      false,
      paint,
    );
    owner.setConnected(true);
    owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    return { owner, attach, answer, requests, outcomes, paint, commits };
  }

  it("shows each live and fetched row once, in order", async () => {
    const { owner, attach, answer, requests, outcomes, paint } = openUncachedChat();
    try {
      liveReply(owner, 2);
      expect(requests).toMatchObject([{ direction: "tail" }]);
      liveReply(owner, 3);
      liveReply(owner, 4);

      attach.resolve();
      answer.resolve();
      await expect.poll(() => paint.scheduledCount()).toBe(1);
      paint.run();
      await expect.poll(() => outcomes).toEqual(["applied", "applied"]);
      expect(requests).toMatchObject([
        { direction: "tail" },
        { direction: "after", cursor: { epoch: "epoch-1", seq: 4 } },
      ]);
      expect(owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      expect(shownAssistantTexts()).toEqual(["reply 1", "reply 2", "reply 3", "reply 4"]);

      liveReply(owner, 5);
      expect(shownAssistantTexts()).toEqual([
        "reply 1",
        "reply 2",
        "reply 3",
        "reply 4",
        "reply 5",
      ]);
    } finally {
      owner.dispose();
    }
  });

  it("shows a row appended after the tail was read and before the attach", async () => {
    const { owner, attach, answer, requests, outcomes, paint } = openUncachedChat();
    try {
      answer.resolve();
      await expect.poll(() => owner.getAgentTimelineStatus(AGENT_ID)).toBe("ready");
      expect(shownAssistantTexts()).toEqual(["reply 1", "reply 2", "reply 3"]);

      // Row 4 was appended while nothing was attached, so no live event ever carries it.
      attach.resolve();
      await expect.poll(() => paint.scheduledCount()).toBe(1);
      expect(requests).toMatchObject([{ direction: "tail" }]);
      paint.run();
      await expect.poll(() => outcomes).toEqual(["applied", "applied"]);
      expect(requests).toMatchObject([
        { direction: "tail" },
        { direction: "after", cursor: { epoch: "epoch-1", seq: 3 } },
      ]);
      expect(shownAssistantTexts()).toEqual(["reply 1", "reply 2", "reply 3", "reply 4"]);
    } finally {
      owner.dispose();
    }
  });

  it("publishes and persists nothing when the follow-up read finds no new row", async () => {
    const { owner, attach, answer, outcomes, paint, commits } = openUncachedChat({
      appendedRows: 0,
    });
    try {
      attach.resolve();
      answer.resolve();
      await expect.poll(() => paint.scheduledCount()).toBe(1);
      const held = useSessionStore.getState();
      const persisted = commits.length;

      paint.run();
      await expect.poll(() => outcomes).toEqual(["applied", "applied"]);

      expect(useSessionStore.getState()).toBe(held);
      expect(commits).toHaveLength(persisted);
    } finally {
      owner.dispose();
    }
  });

  it.each([
    [
      "the host's history generation moved on",
      () => useSessionStore.getState().bumpHistorySyncGeneration(SERVER_ID),
    ],
    [
      "newer rows were still owed",
      () =>
        useSessionStore.getState().applyDiscardedTimelineResponse(SERVER_ID, AGENT_ID, {
          newer: true,
          synchronized: false,
          acknowledgedClientMessageIds: [],
        }),
    ],
    [
      "a turn was still unsettled",
      () =>
        useSessionStore
          .getState()
          .setAgentTimelineUnsettledTurn(SERVER_ID, AGENT_ID, { turnId: "turn", startedAt: null }),
    ],
  ])("publishes an empty page when %s", async (_name, leaveBehind) => {
    const { owner, attach, answer, outcomes, paint, commits } = openUncachedChat({
      appendedRows: 0,
    });
    const syncState = () => {
      const session = useSessionStore.getState().sessions[SERVER_ID];
      return {
        generationCurrent:
          session?.agentHistorySyncGeneration.get(AGENT_ID) === session?.historySyncGeneration,
        newer: session?.agentTimelineHasNewer.get(AGENT_ID),
        unsettled: session?.agentTimelineUnsettledTurn.has(AGENT_ID),
      };
    };
    const settled = { generationCurrent: true, newer: false, unsettled: false };
    try {
      attach.resolve();
      answer.resolve();
      await expect.poll(() => paint.scheduledCount()).toBe(1);
      leaveBehind();
      expect(syncState()).not.toEqual(settled);
      const persisted = commits.length;

      paint.run();
      await expect.poll(() => outcomes).toEqual(["applied", "applied"]);

      expect(syncState()).toEqual(settled);
      expect(commits).toHaveLength(persisted + 1);
      expect(commits.at(-1)?.unsettledTurn).toBeUndefined();
    } finally {
      owner.dispose();
    }
  });

  it("publishes and persists a repeated tail only when it changes something", () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const commits: CachedTimeline[] = [];
    const owner = createOwner({
      readTimeline: async () => undefined,
      commitTimeline: (_serverId, _agentId, timeline) => commits.push(timeline),
    });
    try {
      owner.applyTimelineResponse(page("tail", 1, 3));
      const held = useSessionStore.getState();
      const persisted = commits.length;

      owner.applyTimelineResponse(page("tail", 1, 3));
      expect(useSessionStore.getState()).toBe(held);
      expect(commits).toHaveLength(persisted);

      useSessionStore.getState().bumpHistorySyncGeneration(SERVER_ID);
      owner.applyTimelineResponse(page("tail", 1, 3));
      const session = useSessionStore.getState().sessions[SERVER_ID];
      expect(session?.agentHistorySyncGeneration.get(AGENT_ID)).toBe(
        session?.historySyncGeneration,
      );
      expect(commits).toHaveLength(persisted + 1);
    } finally {
      owner.dispose();
    }
  });

  it("waits for an asynchronous cache read and resumes from it", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const read = createDeferred();
    const directions: string[] = [];
    const owner = createOwner(
      {
        readTimeline: async () => {
          await read.promise;
          return cachedTimeline();
        },
        readTimelineSync: () => undefined,
        commitTimeline: () => undefined,
      },
      undefined,
      async (_agentId, request) => {
        directions.push(request.direction);
        return { hasNewer: false, endCursor: null, outcome: "applied" };
      },
    );
    try {
      owner.setConnected(true);
      owner.replaceVisibleAgentIds("test", [AGENT_ID]);
      read.resolve();
      // A fetch that had not waited for the read would be first in this list, asking for a tail.
      await expect.poll(() => directions).toEqual(["after"]);
    } finally {
      owner.dispose();
    }
  });
});

describe("restart after a tail page larger than the cache item target", () => {
  it("catches up after the cached end instead of fetching the tail again", async () => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const { cache, database } = createSqliteCache();
    cache.setHosts([SERVER_ID]);
    cache.commitTimeline(SERVER_ID, AGENT_ID, {
      agentId: AGENT_ID,
      items: Array.from({ length: 52 }, (_, index) => ({
        ...item(`row-${index + 1}`, `row ${index + 1}`, index + 1),
        turnId: "long-turn",
      })),
      range: { epoch: "epoch-1", startSeq: 1, endSeq: 52 },
      hasOlder: true,
    });
    await cache.flush();
    const requests: ProjectedTimelineForwardFetchPlan[] = [];
    const owner = createOwner(cache, undefined, async (_agentId, request) => {
      requests.push(request);
      return { hasNewer: false, endCursor: null, outcome: "applied" };
    });
    try {
      owner.setConnected(true);
      owner.replaceVisibleAgentIds("test", [AGENT_ID]);
      await expect
        .poll(() => requests)
        .toMatchObject([{ direction: "after", cursor: { epoch: "epoch-1", seq: 52 } }]);
    } finally {
      owner.dispose();
      await cache.flush();
      database.close();
    }
  });
});
