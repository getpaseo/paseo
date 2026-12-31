import { describe, expect, test } from "vitest";

import { AgentRunState, ForegroundPromptStart } from "./agent-run-state.js";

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

for (const deliveryOutcome of ["unknown", "not_submitted", "rejected"] as const) {
  test(`retains ${deliveryOutcome} provider evidence through the sender start waiter`, async () => {
    const runs = new AgentRunState();
    const run = runs.createPendingRun("agent");
    const sender = new ForegroundPromptStart("agent");
    sender.bind(run);
    const cause = Object.assign(new Error("Native admission failed"), { deliveryOutcome });
    const rejected = expect(sender.started).rejects.toBe(cause);
    runs.settleForegroundStart(run, { status: "failed", error: cause.message, cause });
    runs.settleForegroundRun("agent", run.token);
    await rejected;
  });
}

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
