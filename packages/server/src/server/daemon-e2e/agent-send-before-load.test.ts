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
  const database = new DatabaseSync(join(paseoHome, "paseo.db"), { readOnly: true });
  try {
    return JSON.stringify(database.prepare("SELECT * FROM agent_message_queue_items").all());
  } finally {
    database.close();
  }
}

/** A restarted daemon with one stored chat. Loading that chat stops at `load`. */
async function restartWithStoredChat() {
  const root = await createTempDir("paseo-send-before-load-", { cleanup: "manual" });
  cleanups.push(() => removeTempDir(root));
  const load = gate();
  const prompts: unknown[] = [];
  let failLoad = false;
  const start = async (options: Parameters<typeof createTestAgentClients>[0]) => {
    const daemon = await createTestPaseoDaemon({
      agentClients: createTestAgentClients(options),
      paseoHomeRoot: root,
      cleanup: false,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const close = async () => {
      await client.close();
      await daemon.close();
    };
    return { client, close, paseoHome: daemon.paseoHome };
  };

  const first = await start({});
  const agent = await first.client.createAgent({ provider: "claude", cwd: root });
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
  cleanups.push(async () => {
    load.release();
    await second.close();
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
      .poll(async () => (await client.listAgentQueue(agentId)).items, { timeout: 10_000 })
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

test("an archived unloaded chat saves before load, and a fast load failure re-archives it", async () => {
  const root = await createTempDir("paseo-send-before-load-archived-", { cleanup: "manual" });
  cleanups.push(() => removeTempDir(root));
  const load = gate();
  const start = async (options: Parameters<typeof createTestAgentClients>[0]) => {
    const daemon = await createTestPaseoDaemon({
      agentClients: createTestAgentClients(options),
      paseoHomeRoot: root,
      cleanup: false,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    return {
      client,
      paseoHome: daemon.paseoHome,
      close: async () => {
        await client.close();
        await daemon.close();
      },
    };
  };

  const first = await start({});
  const agent = await first.client.createAgent({ provider: "claude", cwd: root });
  await first.client.sendMessage(agent.id, "First question");
  await first.client.waitForFinish(agent.id, 10_000);
  await first.client.archiveAgent(agent.id);
  await first.close();

  const second = await start({
    beforeResumeSession: async () => {
      await load.pass();
      throw new Error("archived history is broken");
    },
  });
  cleanups.push(async () => {
    load.release();
    await second.close();
  });

  const sent = second.client.sendAgentMessage(agent.id, "Wake up", {
    activeTurnBehavior: "steer",
    messageId: "wake-1",
  });
  const refused = expect(sent).rejects.toThrow("archived history is broken");
  await load.entered;
  expect(savedMessages(second.paseoHome)).toContain("Wake up");
  load.release();

  await refused;
  expect(savedMessages(second.paseoHome)).toBe("[]");
  const { entries } = await second.client.fetchAgents();
  expect(entries.find((entry) => entry.agent.id === agent.id)).toBeUndefined();
});

test("an unloaded chat with held rows saves a direct send first, runs it ahead of held rows, then reopens them", async () => {
  const root = await createTempDir("paseo-send-before-load-held-", { cleanup: "manual" });
  cleanups.push(() => removeTempDir(root));
  const turn = gate();
  const load = gate();
  const prompts: unknown[] = [];
  const start = async (options: Parameters<typeof createTestAgentClients>[0]) => {
    const daemon = await createTestPaseoDaemon({
      agentClients: createTestAgentClients(options),
      paseoHomeRoot: root,
      cleanup: false,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    return {
      client,
      paseoHome: daemon.paseoHome,
      close: async () => {
        await client.close();
        await daemon.close();
      },
    };
  };

  const first = await start({
    onStartTurn: async (prompt) => {
      if (prompt === "Hold turn") await turn.pass();
    },
  });
  const agent = await first.client.createAgent({ provider: "claude", cwd: root });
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
  cleanups.push(async () => {
    load.release();
    await second.close();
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
