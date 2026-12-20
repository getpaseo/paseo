import { describe, expect, test } from "vitest";

import { AgentRunState, ForegroundPromptStart, ForegroundTurnStream } from "./agent-run-state.js";
import type { AgentStreamEvent } from "./agent-sdk-types.js";

function track(promise: Promise<void>): { readonly resolved: boolean } {
  const state = { resolved: false };
  void (async () => {
    await promise;
    state.resolved = true;
  })();
  return state;
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("waitForForegroundStart", () => {
  test("resolves once the starting turn has an id", async () => {
    const runs = new AgentRunState();
    const run = runs.createPendingRun("agent");
    const wait = track(runs.waitForForegroundStart("agent"));

    await flushMicrotasks();
    expect(wait.resolved).toBe(false);

    runs.settleForegroundStart(run, { status: "started", turnId: "turn-1" });
    await flushMicrotasks();
    expect(wait.resolved).toBe(true);
  });

  test("waits for a failed start's run to be cleared", async () => {
    const runs = new AgentRunState();
    const run = runs.createPendingRun("agent");
    const wait = track(runs.waitForForegroundStart("agent"));

    runs.settleForegroundStart(run, { status: "failed", error: "start failed" });
    await flushMicrotasks();
    expect(wait.resolved).toBe(false);
    expect(runs.hasPendingRun("agent")).toBe(true);

    runs.settleForegroundRun("agent", run.token);
    await flushMicrotasks();
    expect(wait.resolved).toBe(true);
  });

  test("resolves at once when no turn is starting", async () => {
    const runs = new AgentRunState();
    await expect(runs.waitForForegroundStart("agent")).resolves.toBeUndefined();
  });
});

describe("notificationOnly tracking", () => {
  test("tracks notification-only runs, clears on markHasRealWork, and bounds remembered turn IDs", () => {
    const runs = new AgentRunState();

    const first = runs.createPendingRun("agent", { notificationOnly: true });
    expect(runs.isNotificationOnlyRun("agent")).toBe(true);
    runs.settleForegroundStart(first, { status: "started", turnId: "turn-notif" });
    runs.settleTerminalRun("agent", "turn-notif");
    expect(runs.isNotificationOnlyRun("agent")).toBe(false);
    expect(runs.wasTurnNotificationOnly("agent", "turn-notif")).toBe(true);

    const steered = runs.createPendingRun("agent", { notificationOnly: true });
    runs.settleForegroundStart(steered, { status: "started", turnId: "turn-steered" });
    runs.markHasRealWork("agent");
    expect(runs.isNotificationOnlyRun("agent")).toBe(false);
    runs.settleTerminalRun("agent", "turn-steered");
    expect(runs.wasTurnNotificationOnly("agent", "turn-steered")).toBe(false);

    // Bounded history evicts the oldest turn ID once more than 50 notification-only turns settle.
    for (let i = 1; i <= 51; i++) {
      const run = runs.createPendingRun("agent", { notificationOnly: true });
      const turnId = `extra-${i}`;
      runs.settleForegroundStart(run, { status: "started", turnId });
      runs.settleTerminalRun("agent", turnId);
    }
    expect(runs.wasTurnNotificationOnly("agent", "turn-notif")).toBe(false);
    expect(runs.wasTurnNotificationOnly("agent", "extra-1")).toBe(false);
    expect(runs.wasTurnNotificationOnly("agent", "extra-51")).toBe(true);

    runs.discardAgentHistory("agent");
    expect(runs.wasTurnNotificationOnly("agent", "extra-51")).toBe(false);

    // Bounded agent map evicts the oldest agent entry once more than 200 agents are retained.
    for (let i = 1; i <= 201; i++) {
      const id = `agent-${i}`;
      const run = runs.createPendingRun(id, { notificationOnly: true });
      runs.settleForegroundStart(run, { status: "started", turnId: `turn-${i}` });
      runs.settleTerminalRun(id, `turn-${i}`);
    }
    expect(runs.wasTurnNotificationOnly("agent-1", "turn-1")).toBe(false);
    expect(runs.wasTurnNotificationOnly("agent-201", "turn-201")).toBe(true);
  });

  test("tracks notification-only source agent IDs even when provider omits turnId", () => {
    const runs = new AgentRunState();

    const run = runs.createPendingRun("b", {
      notificationOnly: true,
      notificationOnlySources: ["a"],
    });
    expect(runs.isRunTriggeredOnlyByNotificationFrom("b", new Set(["a"]))).toBe(true);
    expect(runs.isRunTriggeredOnlyByNotificationFrom("b", new Set(["c"]))).toBe(false);

    runs.settleForegroundStart(run, { status: "started", turnId: undefined });
    runs.settleTerminalRun("b", undefined, "synthetic-turn-1");

    expect(runs.wasTurnTriggeredOnlyByNotificationFrom("b", "synthetic-turn-1", "a")).toBe(true);
    expect(runs.wasTurnTriggeredOnlyByNotificationFrom("b", "synthetic-turn-1", "c")).toBe(false);
  });

  test("does not treat a turn coalescing notifications from multiple agents as triggered solely by one of them", () => {
    const runs = new AgentRunState();
    const run = runs.createPendingRun("t", {
      notificationOnly: true,
      notificationOnlySources: ["s", "x"],
    });

    runs.settleForegroundStart(run, { status: "started", turnId: "turn-multi" });
    runs.settleTerminalRun("t", "turn-multi");

    expect(runs.wasTurnTriggeredOnlyByNotificationFrom("t", "turn-multi", "s")).toBe(false);
    expect(runs.wasTurnTriggeredOnlyByNotificationFrom("t", "turn-multi", "x")).toBe(false);
  });
});

describe("ForegroundPromptStart", () => {
  test("holds started until canonical prompt publication finishes", async () => {
    const runs = new AgentRunState();
    const run = runs.createPendingRun("agent");
    const promptStart = new ForegroundPromptStart("agent");
    promptStart.bind(run);
    const started = track(promptStart.started);

    let finishPublish!: () => void;
    const promptPublished = new Promise<void>((resolve) => {
      finishPublish = resolve;
    });
    promptStart.holdStartUntil(promptPublished);
    runs.settleForegroundStart(run, { status: "started", turnId: "turn-1" });
    await flushMicrotasks();
    expect(started.resolved).toBe(false);

    // Even if the stream ends early while publication is still in flight, started waits for it.
    promptStart.end();
    await flushMicrotasks();
    expect(started.resolved).toBe(false);

    finishPublish();
    await flushMicrotasks();
    expect(started.resolved).toBe(true);
  });
});

function makeProgressEvent(seq: number): AgentStreamEvent {
  return {
    type: "options_changed",
    provider: "codex",
    patch: { seq },
  };
}

function makeTerminalEvent(turnId: string): AgentStreamEvent {
  return {
    type: "turn_completed",
    provider: "codex",
    turnId,
  };
}

function isTerminal(event: AgentStreamEvent): boolean {
  return event.type === "turn_completed" || event.type === "turn_failed";
}

describe("ForegroundTurnStream", () => {
  test("drains a large pre-queued burst in exact FIFO order and stops at terminal event", async () => {
    const stream = new ForegroundTurnStream("turn-burst");
    const count = 5_000;

    for (let i = 0; i < count; i++) {
      stream.waiter.callback(makeProgressEvent(i));
    }
    const terminal = makeTerminalEvent("turn-burst");
    stream.waiter.callback(terminal);
    // Events pushed after a terminal event must not be yielded.
    stream.waiter.callback(makeProgressEvent(count + 1));

    const received: AgentStreamEvent[] = [];
    for await (const event of stream.events(isTerminal)) {
      received.push(event);
    }

    expect(received).toHaveLength(count + 1);
    for (let i = 0; i < count; i++) {
      expect(received[i]).toEqual(makeProgressEvent(i));
    }
    expect(received[count]).toBe(terminal);
  });

  test("handles interleaved producer/consumer across compactions and empty waits", async () => {
    const stream = new ForegroundTurnStream("turn-interleaved");
    const received: number[] = [];
    let sawTerminal = false;

    const consumer = (async () => {
      for await (const event of stream.events(isTerminal)) {
        if (event.type === "options_changed") {
          received.push(event.patch.seq as number);
        } else if (event.type === "turn_completed") {
          sawTerminal = true;
        }
      }
    })();

    // Phase 1: push 100 events, let consumer drain some while pushing more to exercise
    // head-cursor compaction while queue stays non-empty.
    for (let i = 0; i < 100; i++) {
      stream.waiter.callback(makeProgressEvent(i));
    }
    // Interleave small async waves: consumer drains to empty, parks on queueResolve,
    // and producer wakes it repeatedly.
    let nextSeq = 100;
    for (let wave = 0; wave < 25; wave++) {
      await flushMicrotasks();
      for (let j = 0; j < 10; j++) {
        stream.waiter.callback(makeProgressEvent(nextSeq++));
      }
    }

    stream.waiter.callback(makeTerminalEvent("turn-interleaved"));
    await consumer;

    expect(sawTerminal).toBe(true);
    expect(received).toHaveLength(nextSeq);
    for (let i = 0; i < nextSeq; i++) {
      expect(received[i]).toBe(i);
    }
  });

  test("exercises compaction while backlog remains non-empty under step-by-step consumption", async () => {
    const stream = new ForegroundTurnStream("turn-compact");
    const gen = stream.events(isTerminal);

    // Seed initial backlog of 80 events.
    let produced = 0;
    for (let i = 0; i < 80; i++) {
      stream.waiter.callback(makeProgressEvent(produced++));
    }

    // Consume 1 and produce 1 for 200 iterations so the queue never empties
    // and crosses the compaction threshold (queueHead >= 64 && queueHead * 2 >= queue.length)
    // multiple times.
    const consumed: number[] = [];
    for (let i = 0; i < 200; i++) {
      const next = await gen.next();
      expect(next.done).toBe(false);
      expect(next.value?.type).toBe("options_changed");
      if (next.value?.type === "options_changed") {
        consumed.push(next.value.patch.seq as number);
      }
      stream.waiter.callback(makeProgressEvent(produced++));
    }

    stream.waiter.callback(makeTerminalEvent("turn-compact"));
    for (;;) {
      const next = await gen.next();
      if (next.done) break;
      if (next.value.type === "options_changed") {
        consumed.push(next.value.patch.seq as number);
      }
    }

    expect(consumed).toHaveLength(produced);
    for (let i = 0; i < produced; i++) {
      expect(consumed[i]).toBe(i);
    }
  });

  test("supports early return/close while events remain queued", async () => {
    const stream = new ForegroundTurnStream("turn-early-close");
    for (let i = 0; i < 150; i++) {
      stream.waiter.callback(makeProgressEvent(i));
    }

    const received: number[] = [];
    for await (const event of stream.events(isTerminal)) {
      if (event.type === "options_changed") {
        received.push(event.patch.seq as number);
      }
      if (received.length === 10) {
        break;
      }
    }

    expect(received).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test("drains remaining queued events and terminates when waiter is already settled", async () => {
    const runs = new AgentRunState();
    const stream = runs.createTurnStream("turn-settled");

    for (let i = 0; i < 80; i++) {
      stream.waiter.callback(makeProgressEvent(i));
    }
    runs.settleWaiter(stream.waiter);

    const received: number[] = [];
    for await (const event of stream.events(isTerminal)) {
      if (event.type === "options_changed") {
        received.push(event.patch.seq as number);
      }
    }

    expect(received).toHaveLength(80);
    expect(received[0]).toBe(0);
    expect(received[79]).toBe(79);
  });

  test("exits immediately when waiter is settled and queue is empty", async () => {
    const runs = new AgentRunState();
    const stream = runs.createTurnStream("turn-empty-settled");
    runs.settleWaiter(stream.waiter);

    const received: AgentStreamEvent[] = [];
    for await (const event of stream.events(isTerminal)) {
      received.push(event);
    }

    expect(received).toEqual([]);
  });
});
