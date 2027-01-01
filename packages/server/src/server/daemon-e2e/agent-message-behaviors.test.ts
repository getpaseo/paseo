import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { expect, test } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { OpenCodeBridge } from "../agent/providers/opencode/bridge.js";
import { OpenCodeV2AgentClient } from "../agent/providers/opencode/v2/agent.js";
import { V2Harness } from "../agent/providers/opencode/test-utils/v2-harness.js";
import {
  createTestAgentClients,
  type TestAgentClientOptions,
} from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";

/** A recipient whose first turn keeps running until the test ends it. Its provider can steer. */
async function createWorkingRecipient(options: { olderClient?: boolean } = {}) {
  const artifacts = path.resolve(".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "agent-message-behaviors-"));
  const runtime = new V2Harness();
  runtime.autoComplete = false;
  runtime.api.model.list = async () => ({ location: runtime.info.location, data: [] });
  runtime.api.provider.list = async () => ({
    location: runtime.info.location,
    data: [{ id: "test", name: "Test", activation: "enabled", package: "test" }],
  });
  // A steer is admitted to the running execution, rather than starting another one.
  runtime.prompt = async (input) => {
    runtime.prompts.push(input.text);
    if (runtime.prompts.length === 1) runtime.startExecution();
  };
  // The daemon always runs the bridge, which gives OpenCode agents their Paseo tools.
  const bridge = new OpenCodeBridge({
    paseoHome: path.join(root, "bridge"),
    logger: createTestLogger(),
  });
  await bridge.start();
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      ...createTestAgentClients(),
      opencode: new OpenCodeV2AgentClient({
        logger: createTestLogger(),
        runtime: runtime.runtime,
        bridge,
      }),
    },
    paseoHomeRoot: path.join(root, "daemon"),
    workDir: path.join(root, "static"),
    cleanup: false,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    // An older CLI or connected host does not advertise the capability.
    ...(options.olderClient
      ? { capabilities: { [CLIENT_CAPS.agentActiveTurnBehaviors]: false } }
      : {}),
  });
  const close = async () => {
    await client.close();
    await daemon.close();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const recipient = await client.createAgent({
      provider: "opencode",
      cwd: root,
      title: "Worker",
    });
    const sender = await client.createAgent({ provider: "claude", cwd: root });
    await client.sendMessage(recipient.id, "Long work");
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "running");
    return { client, runtime, recipient, sender, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test("an agent's message without a behavior steers a steering turn and can be overridden to queue", async () => {
  const { client, runtime, recipient, sender, close } = await createWorkingRecipient();
  try {
    const steered = await client.sendAgentMessage(recipient.id, "Adjust approach", {
      sourceAgentId: sender.id,
    });
    expect(steered).toMatchObject({ disposition: "steered", activeTurnBehavior: "steer" });
    expect(steered).not.toHaveProperty("deliveryStatus");
    expect(steered.guidance).toBe(
      "Steered the running turn. The agent reads your message at its next step and keeps working.",
    );
    expect(runtime.prompts).toHaveLength(2);
    expect(runtime.prompts[1]).toContain("Adjust approach");

    const queued = await client.sendAgentMessage(recipient.id, "Report when done", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "queue",
    });
    expect(queued).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    expect(queued.guidance).toContain("Queued, not delivered yet.");
    expect(queued.guidance).toContain('"steer" (it joins the running turn)');
    expect(runtime.prompts).toHaveLength(2);

    runtime.finishExecution();
    await expect.poll(() => runtime.prompts.length, { timeout: 10_000 }).toBe(3);
    expect(runtime.prompts[2]).toContain("Report when done");
  } finally {
    await close();
  }
});

test("an agent's steer joins the running turn at once", async () => {
  const { client, runtime, recipient, sender, close } = await createWorkingRecipient();
  try {
    const receipt = await client.sendAgentMessage(recipient.id, "Use the other API", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "steer",
    });
    expect(receipt).toMatchObject({ disposition: "steered", activeTurnBehavior: "steer" });
    expect(receipt).not.toHaveProperty("deliveryStatus");
    expect(receipt.guidance).toBe(
      "Steered the running turn. The agent reads your message at its next step and keeps working.",
    );
    expect(runtime.prompts).toHaveLength(2);
    expect(runtime.prompts[1]).toContain("Use the other API");
  } finally {
    await close();
  }
});

test("an older client's agent steer still waits for the running turn to end", async () => {
  const { client, runtime, recipient, sender, close } = await createWorkingRecipient({
    olderClient: true,
  });
  try {
    // Older CLIs and connected hosts send steer for every default agent send.
    const receipt = await client.sendAgentMessage(recipient.id, "Report when done", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "steer",
    });
    expect(receipt).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    expect(runtime.prompts).toHaveLength(1);
    runtime.finishExecution();
    await expect.poll(() => runtime.prompts.length, { timeout: 10_000 }).toBe(2);
  } finally {
    await close();
  }
});

test("a non-agent queued prompt waits behind a running turn without interrupting and delivers as a raw user prompt", async () => {
  const { client, runtime, recipient, close } = await createWorkingRecipient();
  try {
    let aborts = 0;
    const originalAbort = runtime.api.session.abort;
    runtime.api.session.abort = async (input) => {
      aborts += 1;
      return originalAbort(input);
    };

    const receipt = await client.sendAgentMessage(recipient.id, "Decision approved", {
      activeTurnBehavior: "queue",
    });
    expect(receipt).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    expect(receipt.guidance).toContain("Queued, not delivered yet.");
    expect(runtime.active).toBe(true);
    expect(aborts).toBe(0);
    expect(runtime.prompts).toEqual(["Long work"]);

    runtime.finishExecution();
    await expect.poll(() => runtime.prompts.length, { timeout: 10_000 }).toBe(2);
    expect(aborts).toBe(0);
    expect(runtime.prompts[1]).toBe("Decision approved");
  } finally {
    await close();
  }
});

test("a retry of a delivered queued message is not delivered again", async () => {
  const { client, runtime, recipient, close } = await createWorkingRecipient();
  try {
    const send = () =>
      client.sendAgentMessage(recipient.id, "Decision approved", {
        activeTurnBehavior: "queue",
        messageId: "decision",
      });
    expect(await send()).toMatchObject({ deliveryStatus: "queued" });
    runtime.finishExecution();
    // The message leaves the queue once its delivery is recorded.
    await expect
      .poll(async () => (await client.listAgentQueue(recipient.id)).items, { timeout: 10_000 })
      .toEqual([]);

    expect(await send()).not.toHaveProperty("deliveryStatus");
    expect((await client.listAgentQueue(recipient.id)).items).toEqual([]);
    expect(runtime.prompts).toEqual(["Long work", "Decision approved"]);
  } finally {
    await close();
  }
});

test("deleting an agent fails an open wait for its queued message", async () => {
  const { client, recipient, close } = await createWorkingRecipient();
  const messageId = "wait-while-deleting";
  try {
    expect(
      await client.sendAgentMessage(recipient.id, "Report when done", {
        activeTurnBehavior: "queue",
        messageId,
      }),
    ).toMatchObject({ deliveryStatus: "queued" });

    const waiting = client.waitForAgentMessage(recipient.id, messageId, { timeoutMs: 5_000 });
    // This round trip on the same connection lets the wait request start before deletion.
    expect((await client.listAgentQueue(recipient.id)).items).toMatchObject([{ id: messageId }]);
    await Promise.all([
      expect(waiting).rejects.toThrow(`Agent not found: ${recipient.id}`),
      client.deleteAgent(recipient.id),
    ]);
  } finally {
    await close();
  }
});

test("paseo.agents.ref().send with activeTurnBehavior queue works while running and starts immediately when idle", async () => {
  const { client, runtime, recipient, close } = await createWorkingRecipient();
  try {
    const paseo = createPaseoApi(client);
    // Start execution for every prompt so each turn stays active until finishExecution().
    runtime.prompt = async (input) => {
      runtime.prompts.push(input.text);
      if (!runtime.active) runtime.startExecution();
    };

    await paseo.agents.ref(recipient.id).send("Answer from Inbox", {
      activeTurnBehavior: "queue",
    });
    expect(runtime.active).toBe(true);
    expect(runtime.prompts).toEqual(["Long work"]);

    runtime.finishExecution();
    await expect.poll(() => runtime.prompts.length, { timeout: 10_000 }).toBe(2);
    expect(runtime.prompts[1]).toBe("Answer from Inbox");

    // Finish turn 2 so the recipient returns to idle, then queue another non-agent prompt.
    runtime.finishExecution();
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "idle");

    const startedAt = Date.now();
    const idleReceipt = await client.sendAgentMessage(recipient.id, "Immediate while idle", {
      activeTurnBehavior: "queue",
    });
    expect(idleReceipt).toMatchObject({
      deliveryStatus: "queued",
      activeTurnBehavior: "queue",
      guidance: "The agent is idle, so your message starts a turn now.",
    });
    await expect.poll(() => runtime.prompts.length, { timeout: 1_500 }).toBe(3);
    // Starts immediately rather than waiting for the 2-second agent batching quiet window.
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(runtime.prompts[2]).toBe("Immediate while idle");
  } finally {
    await close();
  }
});

/** A Claude recipient running an initial turn, with named turn gates to inspect each mode transition. */
async function createModeBoundaryRecipient(input: {
  initialModeId: string;
  title: string;
  initialPrompt: string;
  heldPrompts: readonly string[];
  steerActiveTurn?: TestAgentClientOptions["steerActiveTurn"];
}) {
  const artifacts = path.resolve(".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "agent-mode-boundary-"));
  const executedTurns: Array<{ prompt: string; modeId: string | undefined }> = [];
  const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
  for (const prompt of [input.initialPrompt, ...input.heldPrompts]) {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.set(prompt, { promise, release });
  }
  const gateFor = (prompt: string) => [...gates].find(([needle]) => prompt.includes(needle))?.[1];
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      beforeSetMode: async (modeId) => {
        if (modeId === "missing") throw new Error("Unknown mode");
      },
      onStartTurn: (prompt, config) => {
        executedTurns.push({ prompt: String(prompt), modeId: config.modeId });
      },
      // An interrupt ends only the running turn. A held prompt that replaces it stays held.
      onInterrupt: () => {
        const running = executedTurns.at(-1);
        if (running) gateFor(running.prompt)?.release();
      },
      beforeTurnComplete: async (prompt) => {
        await gateFor(String(prompt))?.promise;
      },
      ...(input.steerActiveTurn ? { steerActiveTurn: input.steerActiveTurn } : {}),
    }),
    paseoHomeRoot: path.join(root, "daemon"),
    workDir: path.join(root, "static"),
    cleanup: false,
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const close = async () => {
    for (const gate of gates.values()) {
      gate.release();
    }
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const agent = await client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: input.initialModeId,
      title: input.title,
    });
    await client.sendMessage(agent.id, input.initialPrompt);
    await client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "running");
    const releaseTurn = (prompt: string) => {
      gates.get(prompt)?.release();
    };
    const waitForTurn = async (index: number) => {
      await expect.poll(() => executedTurns.length, { timeout: 10_000 }).toBe(index + 1);
      return executedTurns[index];
    };
    return { agent, client, releaseTurn, waitForTurn, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test("the sender sees a rejected mode even when the next queued prompt runs", async () => {
  const { agent, client, releaseTurn, waitForTurn, close } = await createModeBoundaryRecipient({
    initialModeId: "default",
    title: "Mode validation",
    initialPrompt: "Initial work",
    heldPrompts: [],
  });
  const messages: unknown[] = [];
  client.subscribeRawMessages((message) => messages.push(message));
  try {
    await client.observeEvents(["activity_log"]).ready;
    await client.sendAgentMessage(agent.id, "Invalid follow-up", {
      activeTurnBehavior: "queue",
      sessionMode: "missing",
    });
    await client.sendAgentMessage(agent.id, "Valid follow-up", { activeTurnBehavior: "queue" });
    releaseTurn("Initial work");
    expect(await waitForTurn(1)).toMatchObject({ prompt: "Valid follow-up" });
    await expect
      .poll(() => messages, { timeout: 10_000 })
      .toContainEqual(
        expect.objectContaining({
          type: "activity_log",
          payload: expect.objectContaining({
            type: "error",
            content: expect.stringContaining('Invalid mode "missing"'),
          }),
        }),
      );
  } finally {
    await close();
  }
});

test("a direct broader-mode send while a plan-mode message is queued runs as two separate turns in their respective modes", async () => {
  const { agent, client, releaseTurn, waitForTurn, close } = await createModeBoundaryRecipient({
    initialModeId: "default",
    title: "Mode Boundary Worker",
    initialPrompt: "Initial work",
    heldPrompts: ["Edit production files"],
  });
  try {
    const queuedReceipt = await client.sendAgentMessage(agent.id, "Inspect files read-only", {
      activeTurnBehavior: "queue",
      sessionMode: "plan",
    });
    expect(queuedReceipt).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });

    const directReceipt = await client.sendAgentMessage(agent.id, "Edit production files", {
      activeTurnBehavior: "interrupt",
      sessionMode: "bypassPermissions",
    });
    expect(directReceipt).toEqual({ messageId: expect.any(String) });

    expect(await waitForTurn(1)).toEqual({
      prompt: "Edit production files",
      modeId: "bypassPermissions",
    });
    expect((await client.listAgentQueue(agent.id)).items).toMatchObject([
      { text: "Inspect files read-only", state: "queued" },
    ]);

    releaseTurn("Edit production files");
    expect(await waitForTurn(2)).toEqual({
      prompt: "Inspect files read-only",
      modeId: "plan",
    });
    await client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle");
  } finally {
    await close();
  }
});

test("a direct bypassPermissions send while an implicit-mode message is queued on a restricted-mode agent runs as two separate turns", async () => {
  const { agent, client, releaseTurn, waitForTurn, close } = await createModeBoundaryRecipient({
    initialModeId: "always-ask",
    title: "Implicit Mode Worker",
    initialPrompt: "Initial restricted turn",
    heldPrompts: ["Apply edits in bypass mode"],
  });
  try {
    const queuedReceipt = await client.sendAgentMessage(agent.id, "Queued in existing mode", {
      activeTurnBehavior: "queue",
    });
    expect(queuedReceipt).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });

    const directReceipt = await client.sendAgentMessage(agent.id, "Apply edits in bypass mode", {
      activeTurnBehavior: "interrupt",
      sessionMode: "bypassPermissions",
    });
    expect(directReceipt).toEqual({ messageId: expect.any(String) });

    expect(await waitForTurn(1)).toEqual({
      prompt: "Apply edits in bypass mode",
      modeId: "bypassPermissions",
    });
    expect((await client.listAgentQueue(agent.id)).items).toMatchObject([
      { text: "Queued in existing mode", state: "queued" },
    ]);

    releaseTurn("Apply edits in bypass mode");
    expect(await waitForTurn(2)).toEqual({
      prompt: "Queued in existing mode",
      modeId: "bypassPermissions",
    });
    await client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle");
  } finally {
    await close();
  }
});

test.each(["steer", "interrupt"] as const)(
  "a human direct %s keeps queued user messages in the host queue and dispatches them after the turn ends",
  async (behavior) => {
    const { client, runtime, recipient, close } = await createWorkingRecipient();
    try {
      const queuedReceipt = await client.sendAgentMessage(recipient.id, "Queued user follow-up", {
        activeTurnBehavior: "queue",
      });
      expect(queuedReceipt).toMatchObject({
        deliveryStatus: "queued",
        activeTurnBehavior: "queue",
      });

      const directReceipt = await client.sendAgentMessage(recipient.id, "Human direct prompt", {
        activeTurnBehavior: behavior,
      });
      expect(directReceipt).toEqual({ messageId: expect.any(String) });

      await expect.poll(() => runtime.prompts.length, { timeout: 5_000 }).toBe(2);
      expect(runtime.prompts[1]).toBe("Human direct prompt");
      expect(runtime.prompts[1]).not.toContain("Queued user follow-up");

      const queueState = await client.listAgentQueue(recipient.id);
      expect(queueState.items).toHaveLength(1);
      expect(queueState.items[0]).toMatchObject({
        text: "Queued user follow-up",
        state: "queued",
      });

      runtime.finishExecution();
      await expect.poll(() => runtime.prompts.length, { timeout: 10_000 }).toBe(3);
      expect(runtime.prompts[2]).toBe("Queued user follow-up");
      await expect
        .poll(async () => (await client.listAgentQueue(recipient.id)).items.length, {
          timeout: 5_000,
        })
        .toBe(0);
    } finally {
      await close();
    }
  },
);

test("agent steer falls back to queue on a non-steering provider without interrupting, while explicit interrupt replaces the turn", async () => {
  const artifacts = path.resolve(".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "agent-non-steering-behavior-"));
  const runtime = new V2Harness();
  runtime.autoComplete = false;
  runtime.api.model.list = async () => ({ location: runtime.info.location, data: [] });
  runtime.api.provider.list = async () => ({
    location: runtime.info.location,
    data: [{ id: "test", name: "Test", activation: "enabled", package: "test" }],
  });
  let interrupts = 0;
  const origInterrupt = runtime.api.session.interrupt;
  runtime.api.session.interrupt = async (input, options) => {
    interrupts += 1;
    return origInterrupt(input, options);
  };
  runtime.prompt = async (input) => {
    runtime.prompts.push(input.text);
    runtime.startExecution();
  };
  const bridge = new OpenCodeBridge({
    paseoHome: path.join(root, "bridge"),
    logger: createTestLogger(),
  });
  await bridge.start();
  const opencodeClient = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    runtime: runtime.runtime,
    bridge,
  });
  // Disable mid-turn steering to model an ACP provider without steerActiveTurn.
  const originalCreateSession = opencodeClient.createSession.bind(opencodeClient);
  opencodeClient.createSession = async (config) => {
    const session = await originalCreateSession(config);
    session.steerActiveTurn = undefined;
    return session;
  };
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      ...createTestAgentClients(),
      opencode: opencodeClient,
    },
    paseoHomeRoot: path.join(root, "daemon"),
    workDir: path.join(root, "static"),
    cleanup: false,
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const recipient = await client.createAgent({
      provider: "opencode",
      cwd: root,
      title: "ACP-like",
    });
    const sender = await client.createAgent({ provider: "claude", cwd: root });
    await client.sendMessage(recipient.id, "Long initial turn");
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "running");

    // Default omitted behavior and explicit steer both fall back to queue without interrupting.
    const defaultSteer = await client.sendAgentMessage(recipient.id, "Default steer note", {
      sourceAgentId: sender.id,
    });
    expect(defaultSteer).toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    expect(interrupts).toBe(0);
    expect(runtime.prompts).toHaveLength(1);

    runtime.finishExecution();
    await expect.poll(() => runtime.prompts.length, { timeout: 10_000 }).toBe(2);
    expect(runtime.prompts[1]).toContain("Default steer note");
    await client.waitForAgentUpsert(recipient.id, (agent) => agent.status === "running");

    // Explicit interrupt still interrupts and starts a new turn.
    const interrupt = await client.sendAgentMessage(recipient.id, "Urgent stop", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "interrupt",
    });
    expect(interrupt).toMatchObject({
      disposition: "turn_started",
      activeTurnBehavior: "interrupt",
      guidance: "Interrupted the running turn and started a new turn with your message.",
    });
    expect(interrupt).not.toHaveProperty("deliveryStatus");
    expect(runtime.prompts).toHaveLength(3);
    expect(interrupts).toBeGreaterThanOrEqual(1);
    expect(runtime.prompts[2]).toContain("Urgent stop");
  } finally {
    await client.close();
    await daemon.close();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("agent steer refused mid-turn by a steering-capable provider returns queued refusal guidance over WebSocket", async () => {
  const { agent, client, releaseTurn, waitForTurn, close } = await createModeBoundaryRecipient({
    initialModeId: "default",
    title: "Refusing Steer Worker",
    initialPrompt: "Long initial turn",
    heldPrompts: [],
    steerActiveTurn: async () => ({ status: "unavailable" }),
  });
  try {
    const sender = await client.createAgent({ provider: "claude", cwd: agent.cwd });
    const refused = await client.sendAgentMessage(agent.id, "Do not push yet", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "steer",
    });
    expect(refused).toMatchObject({
      deliveryStatus: "queued",
      activeTurnBehavior: "queue",
    });
    expect(refused).not.toHaveProperty("disposition");
    expect(refused.guidance).toContain("could not be steered mid-turn");
    expect(refused.guidance).not.toContain("Steering the running turn");

    releaseTurn("Long initial turn");
    expect(await waitForTurn(1)).toMatchObject({
      prompt: expect.stringContaining("Do not push yet"),
    });
  } finally {
    await close();
  }
});
