import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";

import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { gate } from "../test-utils/gate.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** The queued messages on disk, which are what survives a crash. */
function savedMessages(paseoHome: string): string {
  const database = new DatabaseSync(join(paseoHome, "paseo.db"), {
    readOnly: true,
  });
  try {
    return JSON.stringify(database.prepare("SELECT * FROM agent_message_queue_items").all());
  } finally {
    database.close();
  }
}

function restartFixture(root: string, release: () => void) {
  return async (options: Parameters<typeof createTestAgentClients>[0]) => {
    const daemon = await createTestPaseoDaemon({
      agentClients: createTestAgentClients(options),
      paseoHomeRoot: root,
      cleanup: false,
    });
    let closed = false;
    let disconnect: (() => Promise<void>) | undefined;
    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        await disconnect?.();
      } finally {
        await daemon.close();
      }
    };
    cleanups.push(async () => {
      release();
      await close();
    });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
    });
    disconnect = async () => {
      await client.close();
    };
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    return { client, close, paseoHome: daemon.paseoHome, port: daemon.port };
  };
}

/** A restarted daemon with one stored chat. Loading that chat stops at `load`. */
async function restartWithStoredChat() {
  const root = await createTempDir("paseo-send-before-load-", {
    cleanup: "manual",
  });
  cleanups.push(() => removeTempDir(root));
  const load = gate();
  const prompts: unknown[] = [];
  let failLoad = false;
  const start = restartFixture(root, () => {
    load.release();
  });

  const first = await start({});
  const agent = await first.client.createAgent({
    provider: "claude",
    cwd: root,
  });
  await first.client.sendMessage(agent.id, "First question");
  await first.client.waitForFinish(agent.id, 10_000);
  await first.close();

  const second = await start({
    beforeResumeSession: async () => {
      await load.pass();
      if (failLoad) throw new Error("history is broken");
    },
    onStartTurn: (prompt) => prompts.push(prompt),
  });

  return {
    client: second.client,
    paseoHome: second.paseoHome,
    agentId: agent.id,
    load,
    prompts,
    breakHistory: () => {
      failLoad = true;
    },
  };
}

test.each([
  { behavior: "steer", messageId: "second" },
  { behavior: "interrupt", messageId: "second" },
  { behavior: "queue", messageId: "second" },
  { behavior: "steer", messageId: undefined },
] as const)(
  "a $behavior sent to a chat that is not loaded is saved before its history loads (id: $messageId)",
  async ({ behavior, messageId }) => {
    const { client, paseoHome, agentId, load, prompts } = await restartWithStoredChat();

    const sent = client.sendAgentMessage(agentId, "Second question", {
      activeTurnBehavior: behavior,
      ...(messageId ? { messageId } : {}),
    });
    await load.entered;
    expect(savedMessages(paseoHome)).toContain("Second question");
    expect(prompts).toEqual([]);

    load.release();
    await sent;
    await expect.poll(() => prompts, { timeout: 10_000 }).toEqual(["Second question"]);
    await expect
      .poll(async () => (await client.listAgentQueue(agentId)).items, {
        timeout: 10_000,
      })
      .toEqual([]);

    if (messageId) {
      await client.sendAgentMessage(agentId, "Second question", {
        activeTurnBehavior: behavior,
        messageId,
      });
      expect(prompts).toEqual(["Second question"]);
    }
  },
);

test.each(["alone", "slow archive", "same chat", "other chat"])(
  "failed archived load preserves acknowledged messages (%s)",
  async (scenario) => {
    const root = await createTempDir("paseo-send-before-load-archived-", {
      cleanup: "manual",
    });
    cleanups.push(() => removeTempDir(root));
    const load = gate();
    const archive = gate();
    const turn = gate();
    const start = restartFixture(root, () => {
      archive.release();
      turn.release();
      load.release();
    });

    const first = await start({});
    const agent = await first.client.createAgent({
      provider: "claude",
      cwd: root,
    });
    await first.client.sendMessage(agent.id, "First question");
    await first.client.waitForFinish(agent.id, 10_000);
    await first.client.archiveAgent(agent.id);
    await first.close();

    const second = await start({
      archiveNativeSession: async () => {
        if (scenario === "slow archive") await archive.pass();
      },
      onStartTurn: async () => {
        await turn.pass();
      },
      beforeResumeSession: async () => {
        await load.pass();
        throw new Error("archived history is broken");
      },
    });

    const sent = second.client.sendAgentMessage(agent.id, "Wake up", {
      activeTurnBehavior: "steer",
      messageId: "wake-1",
    });
    const refused = expect(sent).rejects.toThrow("archived history is broken");
    await load.entered;
    expect(savedMessages(second.paseoHome)).toContain("Wake up");
    if (scenario === "slow archive") {
      load.release();
      await archive.entered;
      // Keep native archive work in flight past the five-second queued reply deadline.
      await new Promise((resolve) => setTimeout(resolve, 5500));
      archive.release();
    } else if (scenario !== "alone") {
      const sender = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws` });
      cleanups.push(async () => {
        turn.release();
        load.release();
        await sender.close();
      });
      await sender.connect();
      const other = scenario === "other chat";
      const id = other
        ? (await second.client.createAgent({ provider: "claude", cwd: root })).id
        : agent.id;
      if (other) {
        await second.client.sendMessage(id, "Hold turn");
        await turn.entered;
      }
      await sender.sendAgentMessage(id, "Keep me", {
        activeTurnBehavior: "queue",
        messageId: other ? "wake-1" : "wake-2",
      });
      const visible = (await second.client.listAgentQueue(id)).items;
      load.release();
      await refused;
      expect(visible).toMatchObject([{ text: "Keep me" }]);
      expect(savedMessages(second.paseoHome)).toContain("Keep me");
      return;
    }
    load.release();

    await refused;
    expect(savedMessages(second.paseoHome)).toBe("[]");
    const { entries } = await second.client.fetchAgents();
    expect(entries.find((entry) => entry.agent.id === agent.id)).toBeUndefined();
  },
);

test("an unloaded chat with held rows saves a direct send first, runs it ahead of held rows, then reopens them", async () => {
  const root = await createTempDir("paseo-send-before-load-held-", {
    cleanup: "manual",
  });
  cleanups.push(() => removeTempDir(root));
  const turn = gate();
  const load = gate();
  const prompts: unknown[] = [];
  const start = restartFixture(root, () => {
    turn.release();
    load.release();
  });

  const first = await start({
    onStartTurn: async (prompt) => {
      if (prompt === "Hold turn") await turn.pass();
    },
  });
  const agent = await first.client.createAgent({
    provider: "claude",
    cwd: root,
  });
  await first.client.sendMessage(agent.id, "First question");
  await first.client.waitForFinish(agent.id, 10_000);
  await first.client.sendMessage(agent.id, "Hold turn");
  await turn.entered;
  await first.client.sendAgentMessage(agent.id, "Held queued message", {
    activeTurnBehavior: "queue",
    messageId: "held-1",
  });
  await first.client.cancelAgent(agent.id);
  turn.release();
  await first.client.waitForFinish(agent.id, 10_000);
  await first.close();

  const second = await start({
    beforeResumeSession: async () => {
      await load.pass();
    },
    onStartTurn: (prompt) => prompts.push(prompt),
  });

  const sent = second.client.sendAgentMessage(agent.id, "Direct after stop", {
    activeTurnBehavior: "steer",
    messageId: "direct-1",
  });
  await load.entered;
  expect(savedMessages(second.paseoHome)).toContain("Direct after stop");
  load.release();
  await sent;

  await expect
    .poll(() => prompts, { timeout: 10_000 })
    .toEqual(["Direct after stop", "Held queued message"]);
});

test("a chat that cannot load refuses the message and keeps no copy", async () => {
  const { client, agentId, load, prompts, breakHistory } = await restartWithStoredChat();
  breakHistory();

  const sent = client.sendAgentMessage(agentId, "Second question", {
    activeTurnBehavior: "steer",
    messageId: "second",
  });
  const refused = expect(sent).rejects.toThrow("history is broken");
  await load.entered;
  load.release();

  await refused;
  expect((await client.listAgentQueue(agentId)).items).toEqual([]);
  expect(prompts).toEqual([]);
});

test("a chat that fails to load after the reply keeps the message in its queue", async () => {
  const { client, agentId, load, prompts, breakHistory } = await restartWithStoredChat();
  breakHistory();

  // The daemon answers after five seconds, while the chat is still loading.
  const reply = await client.sendAgentMessage(agentId, "Second question", {
    activeTurnBehavior: "steer",
    messageId: "second",
  });
  expect(reply).toMatchObject({ deliveryStatus: "queued" });
  load.release();

  await expect
    .poll(() => client.listAgentQueue(agentId), { timeout: 10_000 })
    .toMatchObject({ held: true, items: [{ text: "Second question" }] });
  expect(prompts).toEqual([]);
}, 30_000);
