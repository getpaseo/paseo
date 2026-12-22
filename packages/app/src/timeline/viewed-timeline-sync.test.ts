import { describe, expect, test, vi } from "vitest";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { DaemonClient, type DaemonTransport } from "@getpaseo/client/internal/daemon-client";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  planTimelineTailFetch,
  type ProjectedTimelineForwardFetchPlan,
} from "./timeline-sync-plan";
import {
  consumeForcedTimelineTailReplacement,
  createViewedTimelineSync,
  FRESHNESS_CHECK_QUIET_MS,
  type TimelineResponseApplyOptions,
  type TimelineResponsePayload,
  type TimelineSettledOutcome,
  type ViewedTimelineStatus,
  type ViewedTimelineSyncPorts,
} from "./viewed-timeline-sync";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

interface MembershipRequest {
  agentIds: string[];
  cursors: Record<string, { epoch: string; seq: number }> | undefined;
  succeed(timelines?: Record<string, "current" | "behind">): void;
  fail(message: string): void;
}

interface TimelineCurrentReport {
  agentId: string;
  status: ViewedTimelineStatus;
}

interface TimelineFetch {
  agentId: string;
  request: ProjectedTimelineForwardFetchPlan;
  respond(input: { hasNewer: boolean; seq?: number; outcome?: TimelineSettledOutcome }): void;
  fail(message: string): void;
  options?: TimelineResponseApplyOptions;
}

test("split panes catch up together before hidden open chats start fetching", async () => {
  const world = new TimelineWorld();
  world.openedEarlier(["a-hidden"]);
  world.sync.replaceVisibleAgentIds("panes", ["y-visible", "z-visible"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  const left = await world.nextFetch("y-visible");
  const right = await world.nextFetch("z-visible");
  world.expectNoPendingFetch();
  left.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("y-visible")).toBe("ready"));
  world.expectNoPendingFetch();
  right.respond({ hasNewer: false });
  (await world.nextFetch("a-hidden")).respond({ hasNewer: false });
  world.sync.dispose();
});

test("backgrounding releases hidden catch-ups waiting on a visible chat", async () => {
  const world = new TimelineWorld();
  world.openedEarlier(["a-hidden"]);
  world.sync.replaceVisibleAgentIds("pane", ["z-visible"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  const visible = await world.nextFetch("z-visible");
  world.expectNoPendingFetch();
  world.sync.setActive(false);
  (await world.nextFetch("a-hidden")).respond({ hasNewer: false });
  visible.respond({ hasNewer: false });
  world.sync.dispose();
});

test("visible catch-up settles before hidden open chats start fetching", async () => {
  const world = new TimelineWorld();
  world.openedEarlier(["a-hidden"]);
  world.sync.replaceVisibleAgentIds("pane", ["z-visible"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  const visible = await world.nextFetch("z-visible");
  world.expectNoPendingFetch();
  visible.respond({ hasNewer: false });
  const hidden = await world.nextFetch("a-hidden");
  expect(world.sync.getAgentTimelineStatus("z-visible")).toBe("ready");
  hidden.respond({ hasNewer: false });
  world.sync.dispose();
});

test("a failed visible catch-up with a parked gap releases hidden chats without retrying", async () => {
  const world = new TimelineWorld();
  world.openedEarlier(["a-hidden"]);
  world.sync.replaceVisibleAgentIds("pane", ["z-visible"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  const visible = await world.nextFetch("z-visible");
  world.sync.recoverGap("z-visible", { epoch: "epoch-z-visible", endSeq: 1 });
  world.expectNoPendingFetch();
  visible.fail("temporarily unavailable");
  const hidden = await world.nextFetch("a-hidden");
  hidden.respond({ hasNewer: false });
  await world.nextError();
  world.expectNoPendingFetch();
  world.sync.retryVisibleAgentTimeline("z-visible");
  (await world.nextFetch("z-visible")).respond({ hasNewer: false });
  world.sync.dispose();
});

test("switching chats promotes the newly visible catch-up while another visible request is pending", async () => {
  const world = new TimelineWorld();
  world.openedEarlier(["a-hidden", "b-hidden"]);
  world.sync.replaceVisibleAgentIds("pane", ["z-visible"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  const previous = await world.nextFetch("z-visible");
  world.expectNoPendingFetch();
  world.sync.replaceVisibleAgentIds("pane", ["b-hidden"]);
  const current = await world.nextFetch("b-hidden");
  world.expectNoPendingFetch();
  current.respond({ hasNewer: false });
  (await world.nextFetch("a-hidden")).respond({ hasNewer: false });
  previous.respond({ hasNewer: false });
  world.sync.dispose();
});

test("reconnect drains hidden chats two at a time after the visible chat settles", async () => {
  const world = new TimelineWorld();
  const hidden = Array.from({ length: 15 }, (_, index) => `hidden-${10 + index}`);
  world.openedEarlier(hidden);
  world.show("pane", ["visible"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  const beforeDisconnect = await world.nextFetch("visible");
  world.sync.setConnected(false);
  beforeDisconnect.respond({ hasNewer: false });
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  const visible = await world.nextFetch("visible");
  world.expectNoPendingFetch();
  visible.respond({ hasNewer: false });
  const first = await world.nextFetch(hidden[0]);
  let current = await world.nextFetch(hidden[1]);
  world.expectNoPendingFetch();

  first.fail("timeline request timed out");
  for (const agentId of hidden.slice(2)) {
    const next = await world.nextFetch(agentId);
    world.expectNoPendingFetch();
    current.respond({ hasNewer: false });
    current = next;
  }
  current.respond({ hasNewer: false });
  await vi.waitFor(() => {
    expect(world.sync.getAgentTimelineStatus(hidden[0])).toBe("error");
    for (const agentId of hidden.slice(1)) {
      expect(world.sync.getAgentTimelineStatus(agentId)).toBe("ready");
    }
  });
  world.expectNoPendingFetch();
  world.sync.dispose();
});

test("focusing a queued chat starts it while both hidden catch-ups are running", async () => {
  const world = new TimelineWorld();
  world.openedEarlier(["hidden-a", "hidden-b", "next-visible"]);
  world.show("pane", ["visible"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  (await world.nextFetch("visible")).respond({ hasNewer: false });
  const first = await world.nextFetch("hidden-a");
  const second = await world.nextFetch("hidden-b");
  world.expectNoPendingFetch();

  world.show("pane", ["next-visible"]);
  expect(world.pendingFetchCount).toBe(1);
  (await world.nextFetch("next-visible")).respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("next-visible")).toBe("ready"));
  first.respond({ hasNewer: false });
  second.respond({ hasNewer: false });
  world.sync.dispose();
});

class TimelineWorld {
  constructor(
    private readonly observeMembership?: ViewedTimelineSyncPorts["observe"],
    private readonly checksFreshness = false,
  ) {}
  readonly errors: string[] = [];
  readonly appliedCurrent: string[] = [];
  readonly releasedMemberships: string[][] = [];
  readonly cursors = new Map<string, { epoch: string; endSeq: number }>();
  readonly cacheRequests: string[] = [];
  readonly forcedTimelineTailReplacements = new Set<string>();
  readonly reportedCurrent: TimelineCurrentReport[] = [];
  cacheGate: Deferred<void> | null = null;
  readonly paint = createManualAfterPaintScheduler();
  /** Chats a synchronous cache read proved to have no history. */
  readonly withoutHistory = new Set<string>();
  readonly sync = createViewedTimelineSync({
    afterPaint: this.paint,
    replaceDemandedAgentIds: () => undefined,
    onCatchUpEnded: (agentId) => {
      this.reportedCurrent.push({
        agentId,
        status: this.sync.getAgentTimelineStatus(agentId),
      });
    },
    onCatchUpOwed: () => undefined,
    onCatchUpSettled: () => undefined,
    isArchived: () => false,
    isInUse: () => false,
    hiddenTimelineLimit: Number.POSITIVE_INFINITY,
    residentAgentIds: [],
    onMembershipPublished: () => undefined,
    prepare: (agentId) => {
      this.cacheRequests.push(agentId);
      this.cacheRequestWaiters.shift()?.(agentId);
      return {
        withoutHistory: this.withoutHistory.has(agentId),
        done: Promise.resolve(this.cacheGate?.promise),
      };
    },
    canCheckFreshness: () => this.checksFreshness,
    applyCurrentTimeline: (agentId) => {
      this.appliedCurrent.push(agentId);
    },
    observe: (agentIds, cursors) => {
      if (this.observeMembership) return this.observeMembership(agentIds, cursors);
      const result = deferred<{ timelines?: Record<string, "current" | "behind"> }>();
      this.memberships.push({
        agentIds,
        cursors,
        succeed: (timelines) => result.resolve({ timelines }),
        fail: (message) => result.reject(new Error(message)),
      });
      this.releaseMembershipWaiter();
      return {
        ready: result.promise,
        release: async () => {
          this.releasedMemberships.push(agentIds);
          result.reject(new Error("Subscription released"));
        },
      };
    },
    readCursor: (agentId) => this.cursors.get(agentId),
    fetchPage: async (agentId, request, options) => {
      const result = deferred<{
        hasNewer: boolean;
        endCursor: { epoch: string; seq: number } | null;
        outcome: TimelineSettledOutcome;
      }>();
      this.fetches.push({
        agentId,
        request,
        options,
        respond: ({ hasNewer, seq = 1, outcome = "applied" }) =>
          result.resolve({
            hasNewer,
            endCursor: { epoch: `epoch-${agentId}`, seq },
            outcome,
          }),
        fail: (message) => result.reject(new Error(message)),
      });
      this.releaseFetchWaiters();
      return result.promise;
    },
    fetchLatestTail: async (agentId) => {
      this.forcedTimelineTailReplacements.add(agentId);
      try {
        await this.fetchTimeline(agentId, planTimelineTailFetch());
      } finally {
        this.forcedTimelineTailReplacements.delete(agentId);
      }
    },
    reportError: (error) => {
      this.errors.push(error instanceof Error ? error.message : String(error));
      const waiter = this.errorWaiters.shift();
      if (waiter) waiter(this.errors.at(-1) ?? "");
    },
  });

  show(sourceId: string, agentIds: string[]): void {
    this.sync.replaceVisibleAgentIds(sourceId, agentIds);
  }

  /** Chats the user opened earlier in this session and has since navigated away from. */
  openedEarlier(agentIds: string[]): void {
    this.sync.replaceVisibleAgentIds("earlier", agentIds);
    this.sync.replaceVisibleAgentIds("earlier", []);
  }

  private readonly memberships: MembershipRequest[] = [];
  private readonly membershipWaiters: Array<(request: MembershipRequest) => void> = [];
  private readonly fetches: TimelineFetch[] = [];
  private readonly fetchWaiters: Array<{
    agentId: string;
    resolve(fetch: TimelineFetch): void;
  }> = [];
  private readonly errorWaiters: Array<(message: string) => void> = [];
  private readonly cacheRequestWaiters: Array<(agentId: string) => void> = [];
  get pendingFetchCount(): number {
    return this.fetches.length;
  }

  applyTimelineResponse(payload: TimelineResponsePayload): TimelineResponsePayload {
    return consumeForcedTimelineTailReplacement(payload, this.forcedTimelineTailReplacements);
  }

  nextCacheRequest(): Promise<string> {
    const request = this.cacheRequests.at(-1);
    if (request) return Promise.resolve(request);
    return new Promise((resolve) => this.cacheRequestWaiters.push(resolve));
  }

  private fetchTimeline(
    agentId: string,
    request: ProjectedTimelineForwardFetchPlan,
  ): Promise<{ hasNewer: boolean; endCursor: { epoch: string; seq: number } | null }> {
    const result = deferred<{
      hasNewer: boolean;
      endCursor: { epoch: string; seq: number } | null;
    }>();
    this.fetches.push({
      agentId,
      request,
      respond: ({ hasNewer, seq = 1 }) =>
        result.resolve({ hasNewer, endCursor: { epoch: `epoch-${agentId}`, seq } }),
      fail: (message) => result.reject(new Error(message)),
    });
    this.releaseFetchWaiters();
    return result.promise;
  }

  nextMembership(): Promise<MembershipRequest> {
    const request = this.memberships.shift();
    if (request) return Promise.resolve(request);
    return new Promise((resolve) => this.membershipWaiters.push(resolve));
  }

  nextFetch(agentId: string): Promise<TimelineFetch> {
    const index = this.fetches.findIndex((fetch) => fetch.agentId === agentId);
    if (index >= 0) return Promise.resolve(this.fetches.splice(index, 1)[0]);
    return new Promise((resolve) => this.fetchWaiters.push({ agentId, resolve }));
  }

  expectNoPendingMembership(): void {
    expect(this.memberships).toEqual([]);
  }

  expectNoPendingFetch(): void {
    expect(this.fetches).toEqual([]);
  }

  nextError(): Promise<string> {
    const message = this.errors.at(-1);
    if (message) return Promise.resolve(message);
    return new Promise((resolve) => this.errorWaiters.push(resolve));
  }

  private releaseMembershipWaiter(): void {
    const waiter = this.membershipWaiters.shift();
    if (!waiter) return;
    const request = this.memberships.shift();
    if (request) waiter(request);
  }

  private releaseFetchWaiters(): void {
    for (let waiterIndex = this.fetchWaiters.length - 1; waiterIndex >= 0; waiterIndex -= 1) {
      const waiter = this.fetchWaiters[waiterIndex];
      const index = this.fetches.findIndex((fetch) => fetch.agentId === waiter.agentId);
      if (index < 0) continue;
      this.fetchWaiters.splice(waiterIndex, 1);
      waiter.resolve(this.fetches.splice(index, 1)[0]);
    }
  }
}

test("uses a tail fetch when an agent becomes visible", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();

  const fetch = await world.nextFetch("agent-a");
  expect(fetch.request).toEqual({
    direction: "tail",
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  fetch.respond({ hasNewer: false });
});

test("loads the cache before choosing the authoritative network request", async () => {
  const world = new TimelineWorld();
  world.cacheGate = deferred<void>();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();
  const cacheRequest = await world.nextCacheRequest();

  expect(cacheRequest).toBe("agent-a");
  expect(world.pendingFetchCount).toBe(0);

  world.cursors.set("agent-a", { epoch: "cached-epoch", endSeq: 17 });
  world.cacheGate.resolve();
  const fetch = await world.nextFetch("agent-a");

  expect(fetch.request).toEqual({
    direction: "after",
    cursor: { epoch: "cached-epoch", seq: 17 },
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  fetch.respond({ hasNewer: false });
});

test("catches up after the restored cursor when an agent becomes visible", async () => {
  const world = new TimelineWorld();
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 42 });
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();

  const fetch = await world.nextFetch("agent-a");
  expect(fetch.request).toEqual({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 42 },
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  fetch.respond({ hasNewer: false });
});

test("falls back to the latest tail when a restored cursor has more than one catch-up page", async () => {
  const world = new TimelineWorld();
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 42 });
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();

  const probe = await world.nextFetch("agent-a");
  expect(probe.request.direction).toBe("after");
  probe.respond({ hasNewer: true, seq: 82, outcome: "overflow" });

  const fallback = await world.nextFetch("agent-a");
  expect(fallback.request).toEqual({
    direction: "tail",
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  expect(
    world.applyTimelineResponse({
      requestId: "fallback-tail",
      agentId: "agent-a",
      agent: null,
      direction: "tail",
      projection: "projected",
      epoch: "epoch-agent-a",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 43, maxSeq: 82, nextSeq: 83 },
      startCursor: { epoch: "epoch-agent-a", seq: 43 },
      endCursor: { epoch: "epoch-agent-a", seq: 82 },
      hasOlder: true,
      hasNewer: false,
      entries: [],
      error: null,
    }).reset,
  ).toBe(true);
  fallback.respond({ hasNewer: false });
});

test("a gap absorbed by a running tail is recovered after the tail completes", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();
  const tail = await world.nextFetch("agent-a");

  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 9 });

  world.expectNoPendingFetch();
  tail.respond({ hasNewer: false });

  const recovery = await world.nextFetch("agent-a");
  expect(recovery.request).toEqual({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 9 },
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  recovery.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
});

test("a parked gap pages forward from the coverage established by the running tail", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  const tail = await world.nextFetch("agent-a");

  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 0 });
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 7 });
  tail.respond({ hasNewer: false, seq: 7 });

  const recovery = await world.nextFetch("agent-a");
  expect(recovery.request).toEqual({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 7 },
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  recovery.respond({ hasNewer: true, seq: 47 });
  const followUp = await world.nextFetch("agent-a");
  expect(followUp.request).toMatchObject({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 47 },
  });
  followUp.respond({ hasNewer: false, seq: 55 });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.sync.dispose();
});

test("a chat without coverage that recovers a gap loads the latest tail when history overflows a page", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  const tail = await world.nextFetch("agent-a");

  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 0 });
  tail.respond({ hasNewer: false, seq: 0 });

  const recovery = await world.nextFetch("agent-a");
  expect(recovery.request).toEqual({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 0 },
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  recovery.respond({ hasNewer: true, seq: 40, outcome: "overflow" });

  const fallback = await world.nextFetch("agent-a");
  expect(fallback.request).toEqual({
    direction: "tail",
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  fallback.respond({ hasNewer: false, seq: 90 });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.sync.dispose();
});

test("a recovery's follow-up page starts after rows another fetch applied meanwhile", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  (await world.nextFetch("agent-a")).respond({ hasNewer: false, seq: 0 });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 0 });
  const firstPage = await world.nextFetch("agent-a");
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 40 });
  firstPage.respond({ hasNewer: true, seq: 40, outcome: "overflow" });
  const latestTail = await world.nextFetch("agent-a");
  expect(latestTail.request.direction).toBe("tail");

  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 40 });
  const recovery = await world.nextFetch("agent-a");
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 300 });
  latestTail.respond({ hasNewer: false, seq: 300 });
  recovery.respond({ hasNewer: true, seq: 80 });

  const followUp = await world.nextFetch("agent-a");
  expect(followUp.request).toEqual({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 300 },
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  followUp.respond({ hasNewer: false, seq: 300 });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.sync.dispose();
});

test("reports a chat current only once its parked follow-up page completes", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  const tail = await world.nextFetch("agent-a");

  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 9 });
  tail.respond({ hasNewer: false });

  const recovery = await world.nextFetch("agent-a");
  expect(world.reportedCurrent).toEqual([]);
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");

  recovery.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  expect(world.reportedCurrent).toEqual([{ agentId: "agent-a", status: "ready" }]);
  world.sync.dispose();
});

test("a gap during manual retry is recovered before reporting ready", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  (await world.nextFetch("agent-a")).fail("unavailable");
  await world.nextError();
  world.sync.retryVisibleAgentTimeline("agent-a");
  const retry = await world.nextFetch("agent-a");
  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 9 });
  retry.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.pendingFetchCount).toBe(1));
  const recovery = await world.nextFetch("agent-a");
  expect(recovery.request).toMatchObject({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 9 },
  });
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("retrying");
  recovery.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
});

test("reports a chat current once the latest-tail fallback replaces an overflowing catch-up", async () => {
  const world = new TimelineWorld();
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 42 });
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();

  const probe = await world.nextFetch("agent-a");
  probe.respond({ hasNewer: true, seq: 82, outcome: "overflow" });

  const fallback = await world.nextFetch("agent-a");
  expect(world.reportedCurrent).toEqual([]);

  fallback.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  expect(world.reportedCurrent).toEqual([{ agentId: "agent-a", status: "ready" }]);
  world.sync.dispose();
});

test("stops owing a chat a catch-up when its tab closes mid-fetch", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("pane", ["agent-a"]);
  (await world.nextMembership()).succeed();
  await world.nextFetch("agent-a");
  expect(world.reportedCurrent).toEqual([]);

  world.sync.replaceVisibleAgentIds("pane", []);
  world.sync.replaceOpenTabAgentIds([]);

  expect(world.reportedCurrent).toEqual([{ agentId: "agent-a", status: "pending" }]);
  world.sync.dispose();
});

test("unchanged visible-set publication does not cancel paged catch-up", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
  const membership = await world.nextMembership();
  membership.succeed();
  const firstPage = await world.nextFetch("agent-a");

  world.sync.replaceVisibleAgentIds("workspace", ["agent-a", "agent-a"]);
  firstPage.respond({ hasNewer: true, seq: 5 });
  const secondPage = await world.nextFetch("agent-a");
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
  secondPage.respond({ hasNewer: false });

  await vi.waitFor(() => {
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
  });

  expect(secondPage.request).toEqual({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 5 },
    limit: 40,
    projection: "projected",
    wholeTurns: true,
  });
  world.expectNoPendingMembership();
});

test("all acknowledged agents begin catch-up independently", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-b", "agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();

  const agentB = await world.nextFetch("agent-b");
  agentB.respond({ hasNewer: false });
  const agentA = await world.nextFetch("agent-a");
  agentA.respond({ hasNewer: false });

  expect(membership.agentIds).toEqual(["agent-a", "agent-b"]);
});

test("an eviction starts and acknowledges B before A returns its late subscription ID", async () => {
  const requests: SessionInboundMessage[] = [];
  let receive!: (data: unknown, isBinary: boolean) => void;
  let open!: () => void;
  const reply = (message: SessionOutboundMessage) =>
    receive(JSON.stringify({ type: "session", message }), false);
  const transport: DaemonTransport = {
    send(data) {
      if (typeof data !== "string") throw new Error("No binary request expected");
      const frame = JSON.parse(data);
      if (frame.type === "ping") receive(JSON.stringify({ type: "pong" }), false);
      if (frame.type !== "session") return;
      requests.push(frame.message);
      if (frame.message.type === "subscription.release.request")
        reply({
          type: "subscription.release.response",
          payload: {
            requestId: frame.message.requestId,
            subscriptionId: frame.message.subscriptionId,
          },
        });
    },
    close() {},
    onMessage(handler) {
      receive = handler;
      return () => {};
    },
    onOpen(handler) {
      open = handler;
      return () => {};
    },
    onClose() {
      return () => {};
    },
    onError() {
      return () => {};
    },
  };
  const client = new DaemonClient({
    url: "ws://timeline-fixture",
    clientId: "timeline-replacement",
    transportFactory: () => transport,
    reconnect: { enabled: false },
  });
  const world = new TimelineWorld((agentIds) => client.observeTimeline(agentIds));
  const membershipRequests = () =>
    requests.filter((request) => request.type === "agent.timeline.set_subscription.request");
  try {
    const connected = client.connect();
    open();
    reply({
      type: "status",
      payload: {
        status: "server_info",
        serverId: "timeline-fixture",
        hostname: null,
        version: null,
        features: { ownedSubscriptions: true },
      },
    });
    await connected;
    world.sync.replaceVisibleAgentIds("workspace", [
      "agent-a",
      "agent-b",
      "agent-c",
      "agent-d",
      "agent-e",
    ]);
    world.sync.setConnected(true);
    await vi.waitFor(() => expect(membershipRequests()).toHaveLength(1));
    const a = membershipRequests()[0]!;
    // Closing the five tabs releases them; opening a sixth chat is what commits the swap.
    world.sync.replaceOpenTabAgentIds(["agent-f"]);
    world.sync.replaceVisibleAgentIds("workspace", ["agent-f"]);
    await vi.waitFor(() => expect(membershipRequests()).toHaveLength(2));
    const b = membershipRequests()[1]!;
    reply({
      type: "agent.timeline.set_subscription.response",
      payload: { requestId: b.requestId, agentIds: b.agentIds, subscriptionId: "server-b" },
    });
    const catchUps = await Promise.all(b.agentIds.map((agentId) => world.nextFetch(agentId)));
    for (const catchUp of catchUps) catchUp.respond({ hasNewer: false });
    await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-f")).toBe("ready"));
    reply({
      type: "agent.timeline.set_subscription.response",
      payload: { requestId: a.requestId, agentIds: a.agentIds, subscriptionId: "server-a-late" },
    });
    await vi.waitFor(() =>
      expect(requests.filter((request) => request.type === "subscription.release.request")).toEqual(
        [expect.objectContaining({ subscriptionId: "server-a-late" })],
      ),
    );
    expect(a.agentIds).toEqual(["agent-a", "agent-b", "agent-c", "agent-d", "agent-e"]);
    expect(b.agentIds).toEqual(["agent-f"]);
    world.expectNoPendingFetch();
    expect(world.errors).toEqual([]);
    world.sync.dispose();
    await vi.waitFor(() =>
      expect(
        requests
          .filter((request) => request.type === "subscription.release.request")
          .map((request) => request.subscriptionId),
      ).toEqual(["server-a-late", "server-b"]),
    );
  } finally {
    world.sync.dispose();
    await client.close();
  }
});

test("a restored workspace layout subscribes nothing until the user opens a chat", async () => {
  const world = new TimelineWorld();
  // Launch. Workspace layout rehydrates from disk carrying a tab for every chat the user
  // has ever opened on this host; none of them is open in this session yet.
  world.sync.replaceOpenTabAgentIds(["agent-a", "agent-b", "agent-c", "agent-d", "agent-e"]);
  world.sync.setConnected(true);
  world.expectNoPendingMembership();
  world.expectNoPendingFetch();

  // The workspace the app restores into shows one chat. Only that chat is fetched, so only
  // that agent is resumed on the daemon.
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  expect(membership.agentIds).toEqual(["agent-a"]);
  membership.succeed();
  (await world.nextFetch("agent-a")).respond({ hasNewer: false });
  world.expectNoPendingFetch();
  world.sync.dispose();
});

test("open chats remain subscribed beyond five views and without mounted workspace panes", async () => {
  const world = new TimelineWorld();
  const agents = ["agent-a", "agent-b", "agent-c", "agent-d", "agent-e", "agent-f"];
  world.openedEarlier(agents);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  world.sync.setConnected(true);
  const membership = await world.nextMembership();
  expect(membership.agentIds).toEqual(agents);
  membership.succeed();
  for (const agentId of agents) {
    (await world.nextFetch(agentId)).respond({ hasNewer: false });
  }
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.replaceVisibleAgentIds("workspace", []);
  world.expectNoPendingMembership();
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  world.expectNoPendingFetch();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");

  world.sync.replaceOpenTabAgentIds(agents.slice(0, 5));
  const closed = await world.nextMembership();
  expect(closed.agentIds).toEqual(agents.slice(0, 5));
  closed.succeed();
  world.sync.dispose();
});

test("disconnect cancels paging and reconnect restores membership before fresh catch-up", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const firstMembership = await world.nextMembership();
  firstMembership.succeed();
  const stalePage = await world.nextFetch("agent-a");

  world.sync.setConnected(false);
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
  stalePage.respond({ hasNewer: true, seq: 8 });
  world.sync.setConnected(true);
  const restoredMembership = await world.nextMembership();
  restoredMembership.succeed();
  const restoredPage = await world.nextFetch("agent-a");
  restoredPage.respond({ hasNewer: false });

  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  expect(restoredMembership.agentIds).toEqual(["agent-a"]);
  world.expectNoPendingFetch();
});

test("navigation while disconnected keeps both opened chats for reconnect", async () => {
  const world = new TimelineWorld();
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-b"]);

  world.sync.setConnected(true);
  const membership = await world.nextMembership();
  expect(membership.agentIds).toEqual(["agent-a", "agent-b"]);
  membership.succeed();
  // A dropped socket is not the user closing a chat, so reconnect owes both of them a
  // catch-up. The visible one goes first.
  (await world.nextFetch("agent-b")).respond({ hasNewer: false });
  (await world.nextFetch("agent-a")).respond({ hasNewer: false });
  world.expectNoPendingFetch();
});

test("overlapping sources deduplicate membership and retain open hidden chats", async () => {
  const world = new TimelineWorld();
  world.show("left-route", ["agent-a"]);
  world.show("right-route", ["agent-a", "agent-b"]);
  world.sync.setConnected(true);
  const combined = await world.nextMembership();
  combined.succeed();
  const [agentA, agentB] = await Promise.all([
    world.nextFetch("agent-a"),
    world.nextFetch("agent-b"),
  ]);
  agentA.respond({ hasNewer: false });
  agentB.respond({ hasNewer: false });

  world.show("left-route", []);
  world.expectNoPendingMembership();
  world.show("right-route", ["agent-b"]);

  expect(combined.agentIds).toEqual(["agent-a", "agent-b"]);
  world.expectNoPendingMembership();
  world.expectNoPendingFetch();
});

test("failed timeline fetch does not schedule a retry", async () => {
  vi.useFakeTimers();
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  (await world.nextFetch("agent-a")).fail("unavailable");
  await world.nextError();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(120_000);
  world.expectNoPendingFetch();
  world.expectNoPendingMembership();
  vi.useRealTimers();
});

test("a failed catch-up reports once and retries through the explicit retry policy", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();
  const failed = await world.nextFetch("agent-a");
  failed.fail("timeline unavailable");
  const error = await world.nextError();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");

  world.sync.retryVisibleAgentTimeline("agent-a");
  const retry = await world.nextFetch("agent-a");
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("retrying");
  retry.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  expect({ error, retryDirection: retry.request.direction }).toEqual({
    error: "timeline unavailable",
    retryDirection: "tail",
  });
  world.expectNoPendingMembership();
});

test("manual retries can immediately re-attempt a failed catch-up", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();

  const failed = await world.nextFetch("agent-a");
  failed.fail("timeline unavailable");
  await world.nextError();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");

  world.sync.retryVisibleAgentTimeline("agent-a");
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("retrying");

  const retry = await world.nextFetch("agent-a");
  retry.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
});

test("redeclaring unchanged visibility does not bypass catch-up error", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();

  const failed = await world.nextFetch("agent-a");
  failed.fail("timeline unavailable");
  await world.nextError();

  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);

  world.expectNoPendingMembership();
  world.expectNoPendingFetch();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");
});

test.each(["refocusing", "foregrounding"])(
  "%s retries a timed-out visible timeline once",
  async (trigger) => {
    const world = new TimelineWorld();
    world.show("pane", ["agent-a"]);
    world.sync.setConnected(true);
    (await world.nextMembership()).succeed();
    (await world.nextFetch("agent-a")).fail("timeline request timed out");
    await world.nextError();
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");

    const revisit = () => {
      if (trigger === "refocusing") {
        world.show("pane", []);
        world.show("pane", ["agent-a"]);
      } else {
        world.sync.setActive(false);
        world.sync.setActive(true);
      }
    };
    revisit();
    expect(world.pendingFetchCount).toBe(1);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
    (await world.nextFetch("agent-a")).fail("timeline request timed out again");
    await vi.waitFor(() => expect(world.errors).toHaveLength(2));
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");
    world.show("pane", ["agent-a"]);
    world.sync.setActive(true);
    world.expectNoPendingFetch();

    revisit();
    (await world.nextFetch("agent-a")).respond({ hasNewer: false });
    await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
    expect(world.sync.getAgentTimelineError("agent-a")).toBeNull();
    world.expectNoPendingMembership();
    world.sync.dispose();
  },
);

test("a manual retry that fails returns to the error state", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();

  const failed = await world.nextFetch("agent-a");
  failed.fail("timeline unavailable");
  await world.nextError();

  world.sync.retryVisibleAgentTimeline("agent-a");
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("retrying");

  const retry = await world.nextFetch("agent-a");
  retry.fail("timeline still unavailable");
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error"));
});

test("refocusing during a membership update retries a reconnect without replaying the backlog", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 42 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.setConnected(false);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed({ "agent-a": "behind" });
  const failed = await world.nextFetch("agent-a");
  expect(failed.request.direction).toBe("after");
  failed.fail("timeline request timed out");
  await world.nextError();

  world.show("pane", ["agent-b"]);
  const membership = await world.nextMembership();
  world.show("pane", ["agent-a"]);
  expect(world.pendingFetchCount).toBe(1);
  const retry = await world.nextFetch("agent-a");
  expect(retry.request).toEqual(failed.request);
  membership.succeed();
  retry.respond({ hasNewer: true, seq: 82, outcome: "overflow" });
  const tail = await world.nextFetch("agent-a");
  expect(tail.request.direction).toBe("tail");
  tail.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.sync.dispose();
});

test("gap recovery supersedes completed catch-up and pages through the current tail", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();
  const initial = await world.nextFetch("agent-a");
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 10 });
  initial.respond({ hasNewer: false, seq: 10 });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 10 });
  const gapPage = await world.nextFetch("agent-a");
  gapPage.respond({ hasNewer: true, seq: 15 });
  const finalPage = await world.nextFetch("agent-a");
  finalPage.respond({ hasNewer: false });

  expect([gapPage.request, finalPage.request]).toEqual([
    {
      direction: "after",
      cursor: { epoch: "epoch-agent-a", seq: 10 },
      limit: 40,
      projection: "projected",
      wholeTurns: true,
    },
    {
      direction: "after",
      cursor: { epoch: "epoch-agent-a", seq: 15 },
      limit: 40,
      projection: "projected",
      wholeTurns: true,
    },
  ]);
});

test("repeated recovery for the same running gap reuses the in-flight fetch", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const membership = await world.nextMembership();
  membership.succeed();
  const initial = await world.nextFetch("agent-a");
  initial.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  const cursor = { epoch: "epoch-agent-a", endSeq: 10 };
  world.sync.recoverGap("agent-a", cursor);
  const gapPage = await world.nextFetch("agent-a");
  world.sync.recoverGap("agent-a", cursor);

  world.expectNoPendingFetch();
  gapPage.respond({ hasNewer: false });
});

test("failed membership does not schedule a retry", async () => {
  vi.useFakeTimers();
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  (await world.nextMembership()).fail("unavailable");
  await world.nextError();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(120_000);
  world.expectNoPendingFetch();
  world.expectNoPendingMembership();
  vi.useRealTimers();
});

test("membership failure waits for manual retry", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const failed = await world.nextMembership();
  failed.fail("subscription unavailable");
  const error = await world.nextError();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");

  world.sync.retryVisibleAgentTimeline("agent-a");
  const retry = await world.nextMembership();
  retry.succeed();
  const catchUp = await world.nextFetch("agent-a");
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("retrying");
  catchUp.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  expect({ error, failed: failed.agentIds, retry: retry.agentIds }).toEqual({
    error: "subscription unavailable",
    failed: ["agent-a"],
    retry: ["agent-a"],
  });
});

test("retrying membership restores a previously loaded chat", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  (await world.nextFetch("agent-a")).respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 10 });
  world.show("workspace", ["agent-b"]);
  (await world.nextMembership()).fail("subscription unavailable");
  await world.nextError();
  world.sync.retryVisibleAgentTimeline("agent-a");
  (await world.nextMembership()).succeed();
  (await world.nextFetch("agent-b")).respond({ hasNewer: false });
  const resumed = await world.nextFetch("agent-a");
  expect(resumed.request).toMatchObject({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 10 },
  });
  resumed.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
});

test("a fetch that finishes after membership failure cannot clear the error", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  const inFlight = await world.nextFetch("agent-a");
  world.show("workspace", ["agent-b"]);
  (await world.nextMembership()).fail("subscription unavailable");
  await world.nextError();
  inFlight.respond({ hasNewer: false });
  await Promise.resolve();
  await Promise.resolve();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");
});

test("a failed membership retry returns to error", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  (await world.nextMembership()).fail("unavailable");
  await world.nextError();
  world.sync.retryVisibleAgentTimeline("agent-a");
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("retrying");
  (await world.nextMembership()).fail("still unavailable");
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error"));
});

test("redeclaring unchanged visibility does not bypass membership error", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);

  const failed = await world.nextMembership();
  failed.fail("subscription unavailable");
  await world.nextError();

  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  world.sync.setActive(false);
  world.sync.setActive(true);

  world.expectNoPendingMembership();
  world.expectNoPendingFetch();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");
});

test("foreground recovery skips to the latest tail after one missed page", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  (await world.nextMembership()).succeed();
  (await world.nextFetch("agent-a")).respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 42 });

  world.sync.setActive(false);
  world.sync.setActive(true);
  const probe = await world.nextFetch("agent-a");
  expect(probe.request.direction).toBe("after");
  probe.respond({ hasNewer: true, seq: 82, outcome: "overflow" });
  const latest = await world.nextFetch("agent-a");
  expect(latest.request.direction).toBe("tail");
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
  latest.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
});

test("backgrounding preserves subscriptions and returning verifies the visible chat", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  const agentAMembership = await world.nextMembership();
  agentAMembership.succeed();
  const agentACatchUp = await world.nextFetch("agent-a");
  agentACatchUp.respond({ hasNewer: false });

  world.show("workspace", ["agent-b"]);
  const agentBMembership = await world.nextMembership();
  agentBMembership.succeed();
  const agentBCatchUp = await world.nextFetch("agent-b");
  agentBCatchUp.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-b")).toBe("ready"));

  world.sync.setActive(false);
  world.expectNoPendingMembership();
  world.sync.setActive(true);

  world.expectNoPendingMembership();
  expect(world.sync.getAgentTimelineStatus("agent-b")).toBe("pending");
  const resume = await world.nextFetch("agent-b");
  resume.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-b")).toBe("ready"));
  world.expectNoPendingFetch();
});

test("stale membership retry cannot overwrite a newer effective set", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  const failed = await world.nextMembership();
  failed.fail("subscription unavailable");
  await world.nextError();

  world.show("workspace", ["agent-b"]);
  const current = await world.nextMembership();
  current.succeed();
  const agentB = await world.nextFetch("agent-b");
  agentB.respond({ hasNewer: false });
  const agentA = await world.nextFetch("agent-a");
  agentA.respond({ hasNewer: false });

  expect(current.agentIds).toEqual(["agent-a", "agent-b"]);
  world.expectNoPendingMembership();
});

test("membership retry cannot run while disconnected", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const failed = await world.nextMembership();
  failed.fail("subscription unavailable");
  await world.nextError();

  world.sync.setConnected(false);
  world.expectNoPendingMembership();
  world.sync.setConnected(true);
  const restored = await world.nextMembership();
  restored.succeed();
  const catchUp = await world.nextFetch("agent-a");
  catchUp.respond({ hasNewer: false });

  expect(restored.agentIds).toEqual(["agent-a"]);
});

test("reopening a cached chat while its previous subscription is pending rechecks freshness", async () => {
  const world = new TimelineWorld(undefined, true);
  const agentId = "agent-a";
  world.cursors.set(agentId, { epoch: "cached", endSeq: 9 });
  world.show("workspace", [agentId]);
  world.sync.setConnected(true);

  try {
    const previous = await world.nextMembership();
    world.show("workspace", []);
    world.sync.replaceOpenTabAgentIds([]);
    world.show("workspace", [agentId]);
    previous.succeed({ [agentId]: "current" });

    const reopened = await world.nextMembership();
    expect(reopened.agentIds).toEqual([agentId]);
    expect(reopened.cursors).toEqual({ [agentId]: { epoch: "cached", seq: 9 } });
    reopened.succeed({ [agentId]: "current" });

    await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus(agentId)).toBe("ready"));
    expect(world.appliedCurrent).toEqual([agentId]);
    world.expectNoPendingFetch();
  } finally {
    world.sync.dispose();
  }
});

test("returning to an open hidden agent stays live after inactivity", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.show("workspace", ["agent-a"]);
  const initialMembership = await world.nextMembership();
  initialMembership.succeed();
  const agentACatchUp = await world.nextFetch("agent-a");
  agentACatchUp.respond({ hasNewer: false });

  world.show("workspace", ["agent-b"]);
  const expandedMembership = await world.nextMembership();
  expandedMembership.succeed();
  const agentBCatchUp = await world.nextFetch("agent-b");
  agentBCatchUp.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-b")).toBe("ready"));

  world.show("workspace", ["agent-a"]);

  world.expectNoPendingMembership();
  world.expectNoPendingFetch();
});

test("visible agents stay subscribed even before open-tab membership arrives", async () => {
  const world = new TimelineWorld();
  const visible = ["agent-a", "agent-b", "agent-c", "agent-d", "agent-e", "agent-f"];
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", visible);
  const membership = await world.nextMembership();
  membership.succeed();
  const catchUps = await Promise.all(visible.map((agentId) => world.nextFetch(agentId)));
  for (const catchUp of catchUps) catchUp.respond({ hasNewer: false });

  expect(membership.agentIds).toEqual(visible);

  // Hiding a pane is not closing its chat, so the sixth stays subscribed.
  world.sync.replaceVisibleAgentIds("workspace", visible.slice(0, 5));
  world.expectNoPendingMembership();

  // Closing its tab is what releases it.
  world.sync.replaceOpenTabAgentIds(visible.slice(0, 5));
  const closed = await world.nextMembership();
  closed.succeed();
  expect(closed.agentIds).toEqual(visible.slice(0, 5));
});

test("reconnect restores open demand and reopening a closed chat fetches again", async () => {
  const world = new TimelineWorld();
  world.sync.setConnected(true);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const agentAMembership = await world.nextMembership();
  agentAMembership.succeed();
  (await world.nextFetch("agent-a")).respond({ hasNewer: false });

  // Close agent-a's tab, then open agent-b.
  world.sync.replaceOpenTabAgentIds(["agent-b"]);
  world.sync.replaceVisibleAgentIds("workspace", ["agent-b"]);
  const agentBMembership = await world.nextMembership();
  agentBMembership.succeed();
  (await world.nextFetch("agent-b")).respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-b")).toBe("ready"));

  world.sync.setConnected(false);
  world.expectNoPendingMembership();
  world.sync.setConnected(true);
  const restored = await world.nextMembership();
  restored.succeed();
  (await world.nextFetch("agent-b")).respond({ hasNewer: false });
  expect(restored.agentIds).toEqual(["agent-b"]);

  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  const reopened = await world.nextMembership();
  reopened.succeed();
  (await world.nextFetch("agent-a")).respond({ hasNewer: false });
  expect(reopened.agentIds).toEqual(["agent-a", "agent-b"]);
});

test("disposing a view releases its pending observation before bootstrap completes", async () => {
  const world = new TimelineWorld();
  world.sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  world.sync.setConnected(true);
  const request = await world.nextMembership();
  world.sync.dispose();
  expect(world.releasedMemberships).toEqual([["agent-a"]]);
  request.succeed();
  await Promise.resolve();
  world.expectNoPendingFetch();
});

function freshnessWorld(): TimelineWorld {
  return new TimelineWorld(undefined, true);
}

test("a chat the daemon reports current finishes catching up without a fetch", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.sync.setConnected(true);
  world.show("pane", ["agent-a"]);

  const membership = await world.nextMembership();
  expect(membership.cursors).toEqual({ "agent-a": { epoch: "epoch-a", seq: 42 } });
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

  membership.succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  expect(world.appliedCurrent).toEqual(["agent-a"]);
  expect(world.reportedCurrent).toEqual([{ agentId: "agent-a", status: "ready" }]);
  world.expectNoPendingFetch();
  world.sync.dispose();
});

test("a chat the daemon reports behind stays quiet for the rest of the open window", async () => {
  vi.useFakeTimers();
  try {
    const world = freshnessWorld();
    world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
    world.sync.setConnected(true);
    world.show("pane", ["agent-a"]);
    const membership = await world.nextMembership();

    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS / 2);
    membership.succeed({ "agent-a": "behind" });
    const fetch = await world.nextFetch("agent-a");
    expect(fetch.request).toMatchObject({
      direction: "after",
      cursor: { epoch: "epoch-a", seq: 42 },
    });
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");
    expect(world.appliedCurrent).toEqual([]);

    // The window runs from the question, not from the answer.
    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS / 2 - 1);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");
    await vi.advanceTimersByTimeAsync(1);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");

    fetch.respond({ hasNewer: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    world.sync.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("a behind chat whose catch-up lands inside the open window never reports pending", async () => {
  vi.useFakeTimers();
  try {
    const world = freshnessWorld();
    world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
    world.sync.setConnected(true);
    const statuses: string[] = [];
    world.sync.subscribe(() => statuses.push(world.sync.getAgentTimelineStatus("agent-a")));
    world.show("pane", ["agent-a"]);
    (await world.nextMembership()).succeed({ "agent-a": "behind" });

    (await world.nextFetch("agent-a")).respond({ hasNewer: false });
    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS);

    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    expect(statuses).not.toContain("pending");
    world.sync.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("a chat with no cached cursor is not checked and fetches its tail", async () => {
  const world = freshnessWorld();
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);

  const membership = await world.nextMembership();
  expect(membership.cursors).toBeUndefined();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
  membership.succeed();

  expect((await world.nextFetch("agent-a")).request.direction).toBe("tail");
  world.sync.dispose();
});

test("an answer without an entry for a chat falls back to the fetch", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);

  (await world.nextMembership()).succeed({});

  expect((await world.nextFetch("agent-a")).request.direction).toBe("after");
  world.sync.dispose();
});

test("a chat being opened waits for its cache before the daemon compares its cursor", async () => {
  const world = freshnessWorld();
  world.cacheGate = deferred<void>();
  world.sync.setConnected(true);
  world.show("pane", ["agent-a"]);
  await world.nextCacheRequest();

  world.expectNoPendingMembership();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

  world.cursors.set("agent-a", { epoch: "cached", endSeq: 9 });
  world.cacheGate.resolve();

  const membership = await world.nextMembership();
  expect(membership.cursors).toEqual({ "agent-a": { epoch: "cached", seq: 9 } });
  membership.succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.expectNoPendingFetch();
  world.sync.dispose();
});

test("an unanswered check starts reporting pending after the delay and resolves on the answer", async () => {
  vi.useFakeTimers();
  try {
    const world = freshnessWorld();
    world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
    world.sync.setConnected(true);
    world.show("pane", ["agent-a"]);
    const membership = await world.nextMembership();
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS - 1);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");
    await vi.advanceTimersByTimeAsync(1);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
    world.expectNoPendingFetch();

    membership.succeed({ "agent-a": "current" });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    world.expectNoPendingFetch();
    world.sync.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("a slow cache read does not use up the delay for the daemon's answer", async () => {
  vi.useFakeTimers();
  try {
    const world = freshnessWorld();
    world.cacheGate = deferred<void>();
    world.sync.setConnected(true);
    world.show("pane", ["agent-a"]);
    await world.nextCacheRequest();

    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS * 4);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

    world.cursors.set("agent-a", { epoch: "cached", endSeq: 9 });
    world.cacheGate.resolve();
    const membership = await world.nextMembership();
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");

    membership.succeed({ "agent-a": "current" });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    world.sync.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("foregrounding a current chat checks over the subscription instead of fetching", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  const first = await world.nextMembership();
  first.succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.setActive(false);
  world.sync.setActive(true);

  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");
  const check = await world.nextMembership();
  expect(check.agentIds).toEqual(["agent-a"]);
  expect(check.cursors).toEqual({ "agent-a": { epoch: "epoch-a", seq: 42 } });

  check.succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.expectNoPendingFetch();
  world.sync.dispose();
});

test("a slow answer to the foreground check stays silent while the socket stayed connected", async () => {
  vi.useFakeTimers();
  try {
    const world = freshnessWorld();
    world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
    world.show("pane", ["agent-a"]);
    world.sync.setConnected(true);
    (await world.nextMembership()).succeed({ "agent-a": "current" });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");

    world.sync.setActive(false);
    world.sync.setActive(true);
    const check = await world.nextMembership();

    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS * 4);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

    check.succeed({ "agent-a": "current" });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    world.expectNoPendingFetch();
    world.sync.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("a foreground check answered behind reports pending until the fetch lands", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.setActive(false);
  world.sync.setActive(true);
  (await world.nextMembership()).succeed({ "agent-a": "behind" });

  const fetch = await world.nextFetch("agent-a");
  expect(fetch.request).toMatchObject({ direction: "after", cursor: { seq: 42 } });
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
  fetch.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.sync.dispose();
});

test("the old subscription keeps delivering until the daemon accepts its replacement", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 1 });
  world.cursors.set("agent-b", { epoch: "epoch-b", endSeq: 2 });
  world.openedEarlier(["agent-b"]);
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed({ "agent-a": "current", "agent-b": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-b")).toBe("ready"));

  world.sync.setActive(false);
  world.sync.setActive(true);
  const check = await world.nextMembership();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(world.releasedMemberships).toEqual([]);

  check.succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.releasedMemberships).toEqual([["agent-a", "agent-b"]]));
  world.sync.dispose();
});

test("losing the connection during a check releases both the check and what it replaced", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 1 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.setActive(false);
  world.sync.setActive(true);
  await world.nextMembership();
  world.sync.setConnected(false);

  await vi.waitFor(() => expect(world.releasedMemberships).toEqual([["agent-a"], ["agent-a"]]));
  world.sync.dispose();
});

test("a replacement the daemon refuses still releases the subscription it replaced", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 1 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.setActive(false);
  world.sync.setActive(true);
  const check = await world.nextMembership();
  check.fail("refused");

  await vi.waitFor(() => expect(world.releasedMemberships).toEqual([["agent-a"]]));
  world.sync.dispose();
});

test("foregrounding asks only about visible chats; hidden chats stay caught up", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 1 });
  world.cursors.set("agent-b", { epoch: "epoch-b", endSeq: 2 });
  world.openedEarlier(["agent-b"]);
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed({ "agent-a": "current", "agent-b": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-b")).toBe("ready"));

  world.sync.setActive(false);
  world.sync.setActive(true);

  const check = await world.nextMembership();
  expect(check.agentIds).toEqual(["agent-a", "agent-b"]);
  expect(check.cursors).toEqual({ "agent-a": { epoch: "epoch-a", seq: 1 } });
  expect(world.sync.getAgentTimelineStatus("agent-b")).toBe("ready");
  check.succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.expectNoPendingFetch();
  world.sync.dispose();
});

test("a gap found while the check is outstanding wins over a current answer", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  const membership = await world.nextMembership();

  world.sync.recoverGap("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.expectNoPendingFetch();
  membership.succeed({ "agent-a": "current" });

  const fetch = await world.nextFetch("agent-a");
  expect(fetch.request).toMatchObject({ direction: "after", cursor: { seq: 42 } });
  expect(world.appliedCurrent).toEqual([]);
  fetch.respond({ hasNewer: false });
  world.sync.dispose();
});

test("a failed check reports the error and retries through membership", async () => {
  const world = freshnessWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);

  (await world.nextMembership()).fail("subscribe failed");

  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error"));
  world.sync.retryVisibleAgentTimeline("agent-a");
  const retry = await world.nextMembership();
  expect(retry.cursors).toEqual({ "agent-a": { epoch: "epoch-a", seq: 42 } });
  retry.succeed({ "agent-a": "current" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.sync.dispose();
});

test("reconnecting reports reattaching instead of pending until the check answers", async () => {
  vi.useFakeTimers();
  try {
    const world = freshnessWorld();
    world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
    world.show("pane", ["agent-a"]);
    world.sync.setConnected(true);
    (await world.nextMembership()).succeed({ "agent-a": "current" });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");

    world.sync.setConnected(false);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("reattaching");
    world.sync.setConnected(true);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("reattaching");

    const check = await world.nextMembership();
    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS * 4);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("reattaching");

    check.succeed({ "agent-a": "current" });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    world.expectNoPendingFetch();
    world.sync.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("an opened chat without a cursor stays quiet for FRESHNESS_CHECK_QUIET_MS across subscribe and tail catch-up", async () => {
  vi.useFakeTimers();
  try {
    const world = freshnessWorld();
    world.sync.setConnected(true);
    world.show("pane", ["agent-a"]);

    const membership = await world.nextMembership();
    expect(membership.cursors).toBeUndefined();
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

    membership.succeed();
    const fetch = await world.nextFetch("agent-a");
    expect(fetch.request.direction).toBe("tail");
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

    await vi.advanceTimersByTimeAsync(FRESHNESS_CHECK_QUIET_MS - 1);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("checking");

    await vi.advanceTimersByTimeAsync(1);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");

    fetch.respond({ hasNewer: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    world.sync.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("without the daemon capability nothing changes: no cursors, no checking, fetch on foreground", async () => {
  const world = new TimelineWorld();
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);

  const membership = await world.nextMembership();
  expect(membership.cursors).toBeUndefined();
  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
  membership.succeed();
  const first = await world.nextFetch("agent-a");
  expect(first.request.direction).toBe("after");
  first.respond({ hasNewer: false });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  world.sync.setActive(false);
  world.sync.setActive(true);

  expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("pending");
  expect((await world.nextFetch("agent-a")).request.direction).toBe("after");
  world.expectNoPendingMembership();
  world.sync.dispose();
});

test("discarded outcome stops without replacing the tail and clears the running catch-up", async () => {
  const world = new TimelineWorld();
  world.cursors.set("agent-a", { epoch: "epoch-agent-a", endSeq: 100 });
  world.show("pane", ["agent-a"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();
  (await world.nextFetch("agent-a")).respond({ hasNewer: false, seq: 100 });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));

  // Start a gap recovery on the visible chat, then queue a hidden chat behind it so the hidden
  // chat's fetch signals deterministically when the visible recovery finishes settling.
  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 100 });
  const discardedFetch = await world.nextFetch("agent-a");
  world.openedEarlier(["hidden-b"]);
  (await world.nextMembership()).succeed();
  world.expectNoPendingFetch();

  discardedFetch.respond({ hasNewer: true, seq: 140, outcome: "discarded" });
  const hiddenFetch = await world.nextFetch("hidden-b");
  hiddenFetch.respond({ hasNewer: false, seq: 1 });
  world.expectNoPendingFetch();

  // Because the discarded catch-up settled cleanly, a subsequent recovery starts from cursor 100
  // instead of continuing from the discarded page's cursor 140.
  world.sync.recoverGap("agent-a", { epoch: "epoch-agent-a", endSeq: 100 });
  const retryFetch = await world.nextFetch("agent-a");
  expect(retryFetch.request).toMatchObject({
    direction: "after",
    cursor: { epoch: "epoch-agent-a", seq: 100 },
  });
  retryFetch.respond({ hasNewer: false, seq: 160, outcome: "applied" });
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
  world.sync.dispose();
});

/** Every port here settles through promises, so one macrotask turn runs all queued continuations. */
function runQueuedContinuations(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe.each([false, true])("a chat with no history (checks freshness: %s)", (checksFreshness) => {
  function coldWorld(): TimelineWorld {
    const world = new TimelineWorld(undefined, checksFreshness);
    world.withoutHistory.add("agent-a");
    world.cacheGate = deferred<void>();
    world.sync.setConnected(true);
    return world;
  }

  test("fetches its tail while the attach and the cache preparation are unanswered", async () => {
    const world = coldWorld();
    world.show("pane", ["agent-a"]);
    const membership = await world.nextMembership();

    expect(world.pendingFetchCount).toBe(1);
    const fetch = await world.nextFetch("agent-a");
    expect(fetch.request.direction).toBe("tail");

    membership.succeed();
    world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 1 });
    fetch.respond({ hasNewer: false });
    await runQueuedContinuations();
    world.expectNoPendingFetch();
    world.paint.run();
    // The tail may have been read before the attach, even though it answered after it.
    const afterAttach = await world.nextFetch("agent-a");
    expect(afterAttach.request).toMatchObject({
      direction: "after",
      cursor: { epoch: "epoch-a", seq: 1 },
    });
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    afterAttach.respond({ hasNewer: false });
    world.cacheGate?.resolve();
    await runQueuedContinuations();
    world.expectNoPendingFetch();
    world.sync.dispose();
  });

  test("reads again once attached when the tail answered first", async () => {
    const world = coldWorld();
    world.show("pane", ["agent-a"]);
    const membership = await world.nextMembership();
    const tail = await world.nextFetch("agent-a");

    world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 1 });
    tail.respond({ hasNewer: false });
    await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready"));
    await runQueuedContinuations();
    world.expectNoPendingFetch();

    membership.succeed();
    await runQueuedContinuations();
    world.expectNoPendingFetch();
    world.paint.run();
    const afterAttach = await world.nextFetch("agent-a");
    expect(afterAttach.request).toMatchObject({
      direction: "after",
      cursor: { epoch: "epoch-a", seq: 1 },
    });
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("ready");
    afterAttach.respond({ hasNewer: false });
    await runQueuedContinuations();
    world.expectNoPendingFetch();
    world.sync.dispose();
  });

  async function awaitingPaint() {
    const world = coldWorld();
    world.show("pane", ["agent-a"]);
    const membership = await world.nextMembership();
    const tail = await world.nextFetch("agent-a");
    membership.succeed();
    world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 1 });
    tail.respond({ hasNewer: false });
    await runQueuedContinuations();
    return world;
  }

  test("holds a live gap's read until paint as well", async () => {
    const world = await awaitingPaint();

    world.sync.recoverGap("agent-a", { epoch: "epoch-a", endSeq: 1 });
    await runQueuedContinuations();
    world.expectNoPendingFetch();

    world.paint.run();
    const gap = await world.nextFetch("agent-a");
    expect(gap.request).toMatchObject({ direction: "after", cursor: { seq: 1 } });
    // Unlike the resume it replaced, a gap read never gives way to the latest tail.
    expect(gap.options).toBeUndefined();
    world.expectNoPendingFetch();

    gap.respond({ hasNewer: true, seq: 9 });
    expect((await world.nextFetch("agent-a")).request).toMatchObject({
      direction: "after",
      cursor: { seq: 9 },
    });
    world.sync.dispose();
  });

  test("cancels the scheduled read on switch-away and takes it on return", async () => {
    const world = await awaitingPaint();
    expect(world.paint.scheduledCount()).toBe(1);

    world.show("pane", []);
    expect(world.paint.scheduledCount()).toBe(0);
    await runQueuedContinuations();
    world.expectNoPendingFetch();

    world.show("pane", ["agent-a"]);
    world.expectNoPendingFetch();
    world.paint.run();
    expect((await world.nextFetch("agent-a")).request.direction).toBe("after");
    world.sync.dispose();
  });

  test.each([
    ["the sync is disposed", (world: TimelineWorld) => world.sync.dispose()],
    ["the host disconnects", (world: TimelineWorld) => world.sync.setConnected(false)],
  ])("cancels the scheduled read when %s", async (_name, leave) => {
    const world = await awaitingPaint();

    leave(world);

    expect(world.paint.scheduledCount()).toBe(0);
    world.sync.dispose();
  });

  test("ignores the tail answer once the chat is closed", async () => {
    const world = coldWorld();
    world.show("pane", ["agent-a"]);
    await world.nextMembership();
    const fetch = await world.nextFetch("agent-a");

    world.show("pane", []);
    world.sync.replaceOpenTabAgentIds([]);
    fetch.respond({ hasNewer: true });
    await runQueuedContinuations();

    world.expectNoPendingFetch();
    expect(world.sync.getAgentTimelineStatus("agent-a")).not.toBe("ready");
    world.sync.dispose();
  });

  test("reports a failed attach and fetches again on retry", async () => {
    const world = coldWorld();
    world.show("pane", ["agent-a"]);
    const membership = await world.nextMembership();
    const first = await world.nextFetch("agent-a");

    membership.fail("attach refused");
    expect(await world.nextError()).toBe("attach refused");
    first.respond({ hasNewer: false });
    await runQueuedContinuations();
    expect(world.sync.getAgentTimelineStatus("agent-a")).toBe("error");

    world.sync.retryVisibleAgentTimeline("agent-a");
    await world.nextMembership();
    expect((await world.nextFetch("agent-a")).request.direction).toBe("tail");
    world.sync.dispose();
  });

  test("a chat whose cache is unknown waits for it and for the attach", async () => {
    const world = coldWorld();
    world.withoutHistory.clear();
    world.show("pane", ["agent-a"]);
    await world.nextCacheRequest();
    if (checksFreshness) world.expectNoPendingMembership();
    world.expectNoPendingFetch();

    world.cacheGate?.resolve();
    const membership = await world.nextMembership();
    world.expectNoPendingFetch();
    membership.succeed();
    expect((await world.nextFetch("agent-a")).request.direction).toBe("tail");
    world.sync.dispose();
  });
});

test("a tail fetch does not run ahead of an attach that compares cursors", async () => {
  const world = freshnessWorld();
  world.withoutHistory.add("agent-b");
  world.cursors.set("agent-a", { epoch: "epoch-a", endSeq: 42 });
  world.show("pane", ["agent-a", "agent-b"]);
  world.sync.setConnected(true);

  const membership = await world.nextMembership();
  world.expectNoPendingFetch();
  membership.succeed({ "agent-a": "current" });
  expect((await world.nextFetch("agent-b")).request.direction).toBe("tail");
  world.sync.dispose();
});

test("large visible/desired/acknowledged sets drain visible first then hidden two at a time in sorted order", async () => {
  const world = new TimelineWorld();
  const hidden = Array.from(
    { length: 180 },
    (_, index) => `hidden-${String(index).padStart(3, "0")}`,
  );
  const leftVisible = Array.from(
    { length: 30 },
    (_, index) => `vis-l-${String(index).padStart(2, "0")}`,
  );
  const rightVisible = Array.from(
    { length: 30 },
    (_, index) => `vis-r-${String(index).padStart(2, "0")}`,
  );

  world.openedEarlier(hidden);
  world.show("left", leftVisible);
  world.show("right", rightVisible);
  world.sync.setConnected(true);

  const membership = await world.nextMembership();
  expect(membership.agentIds).toEqual([...hidden, ...leftVisible, ...rightVisible].sort());
  membership.succeed();

  // All 60 visible agents start together; no hidden agent starts while any visible agent is pending.
  const visibleFetches = await Promise.all(
    [...leftVisible, ...rightVisible].map((agentId) => world.nextFetch(agentId)),
  );
  world.expectNoPendingFetch();

  for (const agentId of [...leftVisible, ...rightVisible]) {
    expect(world.sync.getAgentTimelineStatus(agentId)).toBe("pending");
  }
  for (const agentId of hidden) {
    expect(world.sync.getAgentTimelineStatus(agentId)).toBe("pending");
  }

  // Completing all but the last visible agent must still keep hidden agents parked.
  for (const fetch of visibleFetches.slice(0, -1)) {
    fetch.respond({ hasNewer: false });
  }
  await vi.waitFor(() => expect(world.sync.getAgentTimelineStatus(leftVisible[0]!)).toBe("ready"));
  world.expectNoPendingFetch();

  // Completing the last visible agent releases hidden catch-ups two at a time in sorted order.
  visibleFetches.at(-1)!.respond({ hasNewer: false });
  let first = await world.nextFetch(hidden[0]!);
  let second = await world.nextFetch(hidden[1]!);
  world.expectNoPendingFetch();

  for (const nextId of hidden.slice(2)) {
    first.respond({ hasNewer: false });
    const next = await world.nextFetch(nextId);
    world.expectNoPendingFetch();
    first = second;
    second = next;
  }
  first.respond({ hasNewer: false });
  second.respond({ hasNewer: false });

  await vi.waitFor(() => {
    for (const agentId of [...hidden, ...leftVisible, ...rightVisible]) {
      expect(world.sync.getAgentTimelineStatus(agentId)).toBe("ready");
    }
  });
  world.expectNoPendingFetch();
  world.sync.dispose();
});

test("promoting an in-flight hidden chat to visible frees a hidden slot once backgrounded", async () => {
  const world = new TimelineWorld();
  world.openedEarlier(["hidden-a", "hidden-b", "hidden-c"]);
  world.show("pane", ["visible"]);
  world.sync.setConnected(true);
  (await world.nextMembership()).succeed();

  (await world.nextFetch("visible")).respond({ hasNewer: false });
  const hiddenA = await world.nextFetch("hidden-a");
  const hiddenB = await world.nextFetch("hidden-b");
  world.expectNoPendingFetch();

  // Making hidden-a visible keeps hidden-c parked while active (hidden-a is a running visible chat).
  world.show("pane", ["hidden-a"]);
  world.expectNoPendingFetch();

  // Backgrounding lifts the visible-priority wait; because hidden-a is visible, only hidden-b
  // holds a hidden slot, so hidden-c starts immediately.
  world.sync.setActive(false);
  const hiddenC = await world.nextFetch("hidden-c");
  world.expectNoPendingFetch();

  hiddenA.respond({ hasNewer: false });
  hiddenB.respond({ hasNewer: false });
  hiddenC.respond({ hasNewer: false });
  await vi.waitFor(() => {
    expect(world.sync.getAgentTimelineStatus("hidden-a")).toBe("ready");
    expect(world.sync.getAgentTimelineStatus("hidden-b")).toBe("ready");
    expect(world.sync.getAgentTimelineStatus("hidden-c")).toBe("ready");
  });
  world.sync.dispose();
});

test("multi-source visibility cache, archiving, and tab closing stay consistent across large sets", async () => {
  const archived = new Set<string>();
  const demandedHistory: string[][] = [];
  const owed: string[] = [];
  const ended: string[] = [];
  const appliedCurrent: string[] = [];
  const cursors = new Map<string, { epoch: string; endSeq: number }>();

  const ids = Array.from({ length: 120 }, (_, i) => `agent-${String(i).padStart(3, "0")}`);
  for (let i = 0; i < ids.length; i += 2) {
    cursors.set(ids[i]!, { epoch: "ep-1", endSeq: i + 1 });
  }

  let membershipResolve:
    | ((value: { timelines?: Record<string, "current" | "behind"> }) => void)
    | null = null;
  const observeHistory: Array<{ agentIds: string[]; cursorKeys: string[] }> = [];

  const sync = createViewedTimelineSync({
    prepare: () => ({ withoutHistory: false, done: Promise.resolve() }),
    afterPaint: { schedule: () => () => undefined },
    isArchived: (agentId) => archived.has(agentId),
    isInUse: () => false,
    hiddenTimelineLimit: Number.POSITIVE_INFINITY,
    residentAgentIds: [],
    onMembershipPublished: () => undefined,
    replaceDemandedAgentIds: (agentIds) => {
      demandedHistory.push([...agentIds]);
    },
    canCheckFreshness: () => true,
    observe: (agentIds, reqCursors) => {
      observeHistory.push({
        agentIds: [...agentIds],
        cursorKeys: reqCursors ? Object.keys(reqCursors) : [],
      });
      return {
        ready: new Promise((resolve) => {
          membershipResolve = resolve;
        }),
        release: async () => undefined,
      };
    },
    applyCurrentTimeline: (agentId) => {
      appliedCurrent.push(agentId);
    },
    readCursor: (agentId) => cursors.get(agentId),
    fetchPage: async (agentId) => ({
      outcome: "applied",
      hasNewer: false,
      endCursor: { epoch: `ep-${agentId}`, seq: 10 },
    }),
    fetchLatestTail: async () => undefined,
    onCatchUpEnded: (agentId) => {
      ended.push(agentId);
    },
    onCatchUpOwed: (agentId) => {
      owed.push(agentId);
    },
    onCatchUpSettled: () => undefined,
    reportError: (error) => {
      throw error;
    },
  });

  // Open all 120 agents across two overlapping sources, then hide most of them.
  sync.replaceVisibleAgentIds("src-a", ids.slice(0, 80));
  sync.replaceVisibleAgentIds("src-b", ids.slice(40, 120));

  sync.replaceVisibleAgentIds("src-a", ids.slice(0, 10));
  sync.replaceVisibleAgentIds("src-b", ids.slice(5, 15));

  sync.setConnected(true);
  await vi.waitFor(() => expect(observeHistory).toHaveLength(1));
  expect(observeHistory[0]!.agentIds).toEqual(ids);
  expect(observeHistory[0]!.cursorKeys).toEqual(ids.filter((_, i) => i % 2 === 0));

  const timelines: Record<string, "current" | "behind"> = {};
  for (let i = 0; i < ids.length; i += 2) {
    timelines[ids[i]!] = i % 4 === 0 ? "current" : "behind";
  }
  membershipResolve!({ timelines });

  await vi.waitFor(() => {
    for (const id of ids) {
      expect(sync.getAgentTimelineStatus(id)).toBe("ready");
    }
  });
  expect(appliedCurrent).toEqual(ids.filter((_, i) => i % 4 === 0));

  // Archive every 3rd agent: visible ones (< 15) stay demanded, hidden ones (>= 15) are dropped.
  for (let i = 0; i < ids.length; i += 3) {
    archived.add(ids[i]!);
  }
  sync.archiveChanged();

  const expectedAfterArchive = ids.filter((id, i) => i < 15 || !archived.has(id));
  expect(demandedHistory.at(-1)).toEqual(expectedAfterArchive);
  for (let i = 0; i < ids.length; i += 1) {
    expect(sync.isResident(ids[i]!)).toBe(i < 15 || !archived.has(ids[i]!));
  }

  // Close all tabs except the first 20; visible agents (< 15) remain demanded.
  sync.replaceOpenTabAgentIds(ids.slice(0, 20));
  const expectedAfterTabClose = ids.slice(0, 20).filter((id, i) => i < 15 || !archived.has(id));
  expect(demandedHistory.at(-1)).toEqual(expectedAfterTabClose);

  // Dispose clears demanded state cleanly.
  sync.dispose();
  expect(demandedHistory.at(-1)).toEqual([]);
  expect(owed.length).toBeGreaterThan(0);
  expect(ended.length).toBeGreaterThan(0);
});
