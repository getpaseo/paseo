import { expect, onTestFinished, test } from "vitest";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../../database/index.js";
import { MessageReceipts, messageReceiptsSchema } from "../../message-receipts/index.js";
import { MessageReceiptsTable } from "../../message-receipts/receipts-table.js";
import { interceptDatabase } from "../../test-utils/database.js";
import { gate } from "../../test-utils/gate.js";
import {
  createTestAgentClient,
  type TestAgentClientOptions,
} from "../../test-utils/fake-agent-client.js";
import { AgentManager } from "../agent-manager.js";
import { formatAgentMessage } from "../agent-messages/envelope.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
} from "../agent-messages/index.js";
import { startAgentRun } from "../agent-prompt.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { createStoredAgentTimeline, timelineSchema } from "../timeline/index.js";
import { agentMessageTurnsSchema, MessageTurns, waitForMessageTurn } from "./index.js";

async function fixture(options: TestAgentClientOptions = {}, agentStreamCoalesceWindowMs?: number) {
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: ":memory:",
    modules: [agentMessageTurnsSchema, timelineSchema, messageReceiptsSchema],
    logger,
  });
  let rejectWrites = false;
  const turns = new MessageTurns(
    interceptDatabase(db, {
      beforeWrite() {
        if (rejectWrites) throw new Error("message turn disk write failed");
      },
    }),
    logger,
  );
  let rejectNextTimelineWrite = false;
  const timeline = createStoredAgentTimeline(
    interceptDatabase(db, {
      beforeWrite() {
        if (!rejectNextTimelineWrite) return;
        rejectNextTimelineWrite = false;
        throw new Error("disk full for the final reply");
      },
    }),
  );
  const receipts = new MessageReceipts({
    database: db,
    legacyDirectory: await createTempDir("message-turn-receipts-"),
    logger,
  });
  let session: Parameters<NonNullable<TestAgentClientOptions["onSession"]>>[0];
  const manager = new AgentManager({
    messageTurns: turns,
    timeline,
    agentStreamCoalesceWindowMs,
    logger,
    clients: {
      claude: createTestAgentClient("claude", {
        ...options,
        onSession: (opened) => {
          session = opened;
        },
      }),
    },
  });
  const { id } = await manager.createAgent(
    { provider: "claude", cwd: await createTempDir("message-turn-workdir-") },
    undefined,
    {},
  );
  onTestFinished(async () => {
    await manager.closeAgent(id);
    await manager.flush();
    receipts.close();
    db.close();
  });

  const queue = {
    messageWaitState: () => undefined,
    onChange: () => () => {},
  };
  return {
    id,
    turns,
    manager,
    timeline,
    receipts,
    pruneCompletedReceipts: () => new MessageReceiptsTable(db).pruneCompleted(Date.now() + 1, 1),
    failWrites: () => {
      rejectWrites = true;
    },
    failNextTimelineWrite: () => {
      rejectNextTimelineWrite = true;
    },
    emit: (event: AgentStreamEvent) => session.emit(event),
    start: async (messageId: string, prompt = "Respond with exactly: Full reply.") => {
      const dispatched = await startAgentRun(manager, id, prompt, logger, {
        runOptions: { clientMessageId: messageId },
      });
      if (dispatched.disposition === "turn_started") await dispatched.started;
    },
    wait: (
      messageId: string,
      timeoutMs = 1_000,
      changes: Parameters<typeof waitForMessageTurn>[0]["queue"] = queue,
    ) =>
      waitForMessageTurn({
        agentId: id,
        messageId,
        timeoutMs,
        signal: new AbortController().signal,
        manager,
        turns,
        queue: changes,
        receipts,
      }),
  };
}

test.each(["before completion", "in the completion flush"] as const)(
  "a history write failure %s leaves the message outcome unknown",
  async (timing) => {
    const providerFinish = gate();
    const failBeforeCompletion = timing === "before completion";
    const f = await fixture(
      { beforeTurnComplete: () => providerFinish.pass() },
      failBeforeCompletion ? 0 : 60_000,
    );
    const error = "Conversation history could not be saved: disk full for the final reply";
    try {
      // The fixture emits replies of six characters or fewer in one chunk.
      await f.start("history-error", "Respond with exactly: First.");
      await providerFinish.entered;
      await f.manager.flush();
      expect(await f.manager.getLastAssistantMessage(f.id)).toBe("First.");

      f.failNextTimelineWrite();
      f.emit({
        type: "timeline",
        provider: "claude",
        item: { type: "assistant_message", messageId: "final", text: "Final reply." },
      });
      if (failBeforeCompletion) await f.manager.flush();
      else await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.manager.getAgent(f.id)?.lastError).toBe(failBeforeCompletion ? error : undefined);

      const waiter = f.wait("history-error");
      providerFinish.release();
      expect(await waiter).toMatchObject({ status: "unknown", reply: null, error });
      expect(await f.manager.getLastAssistantMessage(f.id)).toBe("First.");
    } finally {
      providerFinish.release();
    }
  },
);

test.each(["turn_failed", "turn_canceled"] as const)(
  "%s leaves partial output in the timeline without returning a reply",
  async (type) => {
    const replyWritten = Promise.withResolvers<void>();
    const providerCanFinish = Promise.withResolvers<void>();
    const f = await fixture({
      beforeTurnComplete: () => {
        replyWritten.resolve();
        return providerCanFinish.promise;
      },
    });
    try {
      await f.start("partial");
      await replyWritten.promise;
      await f.manager.flush();
      expect(await f.manager.getLastAssistantMessage(f.id)).toBe("Full reply.");
      f.emit(
        type === "turn_failed"
          ? { type, provider: "claude", error: "fixture failure" }
          : { type, provider: "claude", reason: "interrupted" },
      );
      const error = type === "turn_failed" ? "fixture failure" : null;
      expect(await f.wait("partial")).toMatchObject({
        status: type === "turn_failed" ? "failed" : "canceled",
        reply: null,
        error,
      });
    } finally {
      providerCanFinish.resolve();
    }
  },
);

test("a successful retry replaces a rejected start's binding", async () => {
  let attempts = 0;
  const f = await fixture({
    onStartTurn: () => {
      if (++attempts === 1) throw new Error("Provider rejected the first start");
    },
  });
  await expect(f.start("retry")).rejects.toThrow("Provider rejected the first start");
  expect(await f.manager.waitForAgentEvent(f.id, { waitForActive: true })).toMatchObject({
    status: "error",
  });
  expect(await f.wait("retry")).toMatchObject({
    status: "failed",
    turnId: null,
    reply: null,
    error: "Provider rejected the first start",
  });
  await f.start("retry");
  expect(await f.wait("retry")).toMatchObject({
    status: "completed",
    turnId: expect.any(String),
    reply: "Full reply.",
    error: null,
  });
});

test("a waiter follows a refused start back to the held queue", async () => {
  const handBack = gate();
  const logger = createTestLogger();
  const f = await fixture({
    onStartTurn: () => {
      throw new Error("Provider refused the queued start");
    },
  });
  let busy = true;
  const queue = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    isRunning: () => busy,
    dispatch: (request) =>
      startAgentRun(f.manager, request.recipientId, request.prompt, logger, {
        runOptions: { clientMessageId: request.messageIds[0] },
      }),
    awaitStart: (_agentId, started) =>
      started.catch(async (error) => {
        await handBack.pass();
        throw error;
      }),
    onError: () => {},
  });

  try {
    await queue.enqueue({
      recipientId: f.id,
      messageId: "refused",
      text: "Queued prompt",
      activeTurnBehavior: "queue",
    });
    const result = f.wait("refused", 3_000, queue);
    busy = false;
    queue.notifyTurnEnded(f.id);
    await handBack.enteredDuring(result);
    expect(f.turns.get(f.id, "refused")?.status).toBe("failed");
    expect(await f.wait("refused", 10, queue)).toMatchObject({
      status: "running",
      turnId: null,
      error: null,
    });
    handBack.release();
    expect(await result).toMatchObject({
      status: "queued",
      error: "Message is held until another prompt is sent",
    });
    expect(await queue.list(f.id)).toMatchObject({
      held: true,
      items: [{ id: "refused", state: "queued" }],
    });
  } finally {
    handBack.release();
    await queue.close();
  }
});

test("a wait during a reused ID's pending send collects the new reply", async () => {
  const f = await fixture();
  const messageId = "reused";
  const originalPrompt = "Respond with exactly: Original reply.";
  await f.receipts.send({
    agentId: f.id,
    messageId,
    request: originalPrompt,
    send: async (beforeDispatch) => {
      await beforeDispatch();
      await f.start(messageId, originalPrompt);
    },
  });
  const original = await f.wait(messageId);
  expect(original).toMatchObject({ status: "completed", reply: "Original reply." });
  expect(f.pruneCompletedReceipts()).toBe(1);

  const newPrompt = "Respond with exactly: New reply.";
  const deliver = gate();
  const sending = f.receipts.send({
    agentId: f.id,
    messageId,
    request: newPrompt,
    send: async (beforeDispatch) => {
      await beforeDispatch();
      await deliver.pass();
      await f.start(messageId, newPrompt);
    },
  });
  try {
    await deliver.enteredDuring(sending);
    const result = f.wait(messageId);
    expect(await f.wait(messageId, 10)).toMatchObject({
      status: "running",
      turnId: null,
      reply: null,
    });
    deliver.release();
    await sending;
    const latest = await result;
    expect(latest).toMatchObject({ status: "completed", reply: "New reply." });
    expect(latest.turnId).not.toBe(original.turnId);
  } finally {
    deliver.release();
    await sending;
  }
});

test("an out-of-band command reports an unknown outcome while its handler is running", async () => {
  const handler = gate();
  const f = await fixture({
    tryHandleOutOfBand: (prompt) => (prompt === "/goal pause" ? { run: handler.pass } : null),
  });
  try {
    await f.start("pause-goal", "/goal pause");
    await handler.entered;
    expect(await f.wait("pause-goal")).toMatchObject({
      status: "unknown",
      turnId: null,
      reply: null,
      error: "Out-of-band command outcomes are not tracked",
    });
  } finally {
    handler.release();
  }
});

test.each([undefined, "steered"])(
  "a steer (%s) shares the turn with every ID in the batch",
  async (steerId) => {
    const providerCanFinish = Promise.withResolvers<void>();
    const f = await fixture({
      beforeTurnComplete: () => providerCanFinish.promise,
      steerActiveTurn: async () => ({ status: "accepted" }),
    });
    const batch = [
      formatAgentMessage({ id: "human", source: null, text: "Continue." }),
      formatAgentMessage({
        id: "peer",
        source: { kind: "agent-message", agentId: "sender" },
        text: "Respond with exactly: Shared answer.",
      }),
    ].join("\n");
    try {
      await f.start("human", batch);
      expect(
        await f.manager.steerAgentRun(f.id, "And this.", { clientMessageId: steerId }),
      ).toMatchObject({
        status: "accepted",
      });
      providerCanFinish.resolve();
      const result = await f.wait("human");
      expect(result).toMatchObject({
        status: "completed",
        turnId: expect.any(String),
        sharedTurn: true,
      });
      for (const id of steerId ? ["peer", steerId] : ["peer"]) {
        expect(await f.wait(id)).toEqual({ ...result, messageId: id });
      }
    } finally {
      providerCanFinish.resolve();
    }
  },
);

test("an ID-less steer marks a turn that started with just one message as shared", async () => {
  const finish = Promise.withResolvers<void>();
  const f = await fixture({
    beforeTurnComplete: () => finish.promise,
    steerActiveTurn: async () => ({ status: "accepted" }),
  });
  try {
    await f.start("A");
    expect((await f.wait("A", 10)).sharedTurn).toBe(false);
    await f.manager.steerAgentRun(f.id, "steer with no ID");
    finish.resolve();
    expect(await f.wait("A")).toMatchObject({ status: "completed", sharedTurn: true });
  } finally {
    finish.resolve();
  }
});

test("a late ending for A only settles A while B is in flight", async () => {
  const finish = Promise.withResolvers<void>();
  const f = await fixture({ beforeTurnComplete: () => finish.promise });
  f.turns.bind(f.id, ["A"], { turnId: "turn-A", status: "running", error: null });
  try {
    await f.start("B", "Respond with exactly: Reply B.");
    const b = await f.wait("B", 10);
    expect(b).toMatchObject({ status: "running", turnId: expect.any(String) });
    f.emit({ type: "turn_completed", provider: "claude", turnId: "turn-A" });
    expect(await f.wait("A")).toMatchObject({ turnId: "turn-A", status: "completed", reply: null });
    expect(await f.wait("B", 10)).toEqual(b);
    finish.resolve();
    expect(await f.wait("B")).toMatchObject({ status: "completed", reply: "Reply B." });
  } finally {
    finish.resolve();
  }
});

test("wait returns a permission checkpoint, then its reply after the caller answers", async () => {
  const f = await fixture();
  await f.start("approval", 'Create a file named "permission.txt" with the content "ok".');
  const pending = await f.wait("approval");
  expect(pending).toMatchObject({
    status: "permission",
    reply: null,
    permission: { id: expect.any(String) },
  });
  await f.manager.respondToPermission(f.id, pending.permission!.id, { behavior: "allow" });
  expect(await f.wait("approval")).toMatchObject({
    status: "completed",
    turnId: pending.turnId,
    permission: null,
  });
});

test("message wait sees a terminal record written during subscription", async () => {
  const f = await fixture();
  const result = await f.wait("during-subscription", 1_000, {
    messageWaitState: () => undefined,
    onChange: () => {
      f.turns.bind(f.id, ["during-subscription"], {
        turnId: null,
        status: "completed",
        error: null,
      });
      return () => {};
    },
  });
  expect(result).toMatchObject({ status: "completed", turnId: null });
});

test("a close makes a still-running record unknown, and deletion removes it", async () => {
  const finish = Promise.withResolvers<void>();
  const f = await fixture({ beforeTurnComplete: () => finish.promise });
  try {
    await f.start("close");
    await f.manager.closeAgent(f.id);
    expect(await f.wait("close")).toMatchObject({
      status: "unknown",
      turnId: expect.any(String),
      reply: null,
    });
    await f.manager.deleteAgentState(f.id);
    expect(await f.wait("close")).toMatchObject({ status: "not_found" });
  } finally {
    finish.resolve();
  }
});

test("a failed terminal database write leaves the run intact and releases the message waiter", async () => {
  const finish = Promise.withResolvers<void>();
  const f = await fixture({ beforeTurnComplete: () => finish.promise });
  try {
    await f.start("failed-write");
    f.failWrites();
    const waiter = f.wait("failed-write");
    finish.resolve();
    expect(await waiter).toMatchObject({
      status: "unknown",
      turnId: expect.any(String),
      reply: null,
    });
    expect(await f.manager.getLastAssistantMessage(f.id)).toBe("Full reply.");
  } finally {
    finish.resolve();
  }
});

test("the full reply stays within the existing timeline budget and keeps its truncation marker", async () => {
  const f = await fixture();
  await f.start("long-reply", "Respond with exactly: " + "x".repeat(265_000));
  const result = await f.wait("long-reply", 5_000);
  expect(result.status).toBe("completed");
  expect(result.reply?.slice(-15)).toMatch(/…\[truncated\]$/);
  expect(Buffer.byteLength(result.reply!)).toBeGreaterThan(260_000);
  expect(Buffer.byteLength(result.reply!)).toBeLessThanOrEqual(256 * 1024);
});

test("a receipt with no binding waits for live dispatch, then reports an unproven outcome", async () => {
  const f = await fixture();
  const providerAccepted = Promise.withResolvers<void>();
  const crash = Promise.withResolvers<void>();
  const send = f.receipts.send({
    agentId: f.id,
    messageId: "no-binding",
    request: "prompt",
    send: async (beforeDispatch) => {
      await beforeDispatch();
      providerAccepted.resolve();
      await crash.promise;
      throw new Error("Lost connection after provider acceptance");
    },
  });
  const rejected = expect(send).rejects.toThrow("Lost connection");
  try {
    await providerAccepted.promise;
    expect(await f.wait("no-binding", 10)).toMatchObject({ status: "running", turnId: null });
    const result = f.wait("no-binding");
    crash.resolve();
    await rejected;
    expect(await result).toMatchObject({ status: "unknown", turnId: null });
  } finally {
    crash.resolve();
  }
});
