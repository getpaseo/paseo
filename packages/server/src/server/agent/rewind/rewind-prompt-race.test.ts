import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../agent-manager.js";
import { startAgentRun, type StartAgentRunOptions } from "../agent-prompt.js";
import type { AgentClient } from "../agent-sdk-types.js";
import { AgentTimeline } from "../timeline/index.js";
import { DeferredTimelineBackend } from "../timeline/testing.js";
import { FakeRewindSession, REWIND_TEST_CAPABILITIES } from "./test-rewind-session.js";

/** Far below how long the tests hold a rewind open, so a send that gives up waiting shows. */
const RESCUE_MS = 10;
const HOLD_MS = 80;

const SENDS = {
  steer: { replaceRunning: true, activeTurnBehavior: "steer" },
  interrupt: { replaceRunning: true, activeTurnBehavior: "interrupt" },
  queued: { idleOnly: true },
} satisfies Record<string, StartAgentRunOptions>;
type Send = keyof typeof SENDS;
const EVERY_SEND: Send[] = ["steer", "interrupt", "queued"];

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** A chat holding A and B whose provider takes a while to rewind. */
async function createSlowRewind() {
  const order: string[] = [];
  class SlowRewindSession extends FakeRewindSession {
    override async revertConversation(input: { messageId: string }) {
      order.push("rewind begins");
      await pause(HOLD_MS);
      const cut = await super.revertConversation(input);
      order.push("rewind ends");
      return cut;
    }
    override async startTurn(...args: Parameters<FakeRewindSession["startTurn"]>) {
      order.push(`turn ${String(args[0])}`);
      return super.startTurn(...args);
    }
  }
  const session = new SlowRewindSession();
  session.holdTurns = false;
  session.history = [];
  const client: AgentClient = {
    provider: "claude",
    capabilities: REWIND_TEST_CAPABILITIES,
    createSession: async () => session,
    resumeSession: async () => session,
    fetchCatalog: async () => ({ models: [], modes: [] }),
    isAvailable: async () => true,
  };
  const manager = new AgentManager({
    clients: { claude: client },
    logger: createTestLogger(),
    timeline: new AgentTimeline(new DeferredTimelineBackend()),
    rescueTimeouts: { interruptSessionMs: RESCUE_MS },
  });
  const { id: agentId } = await manager.createAgent(
    { provider: "claude", cwd: process.cwd() },
    undefined,
    { workspaceId: undefined },
  );
  async function send(text: string, how: Send) {
    const sent = await startAgentRun(manager, agentId, text, createTestLogger(), {
      ...SENDS[how],
      runOptions: { clientMessageId: text },
    });
    if (sent.disposition === "turn_started") await sent.started;
    return sent.disposition;
  }
  async function settle() {
    while (manager.hasInFlightRun(agentId)) await pause(1);
    await manager.flush();
  }
  async function shown() {
    await settle();
    const page = await manager.fetchTimeline(agentId, { limit: 0 });
    return page.rows.flatMap(({ item }) => (item.type === "user_message" ? [item.text] : []));
  }
  /** What the provider still has, which is what the agent remembers. */
  const remembered = () =>
    session.history.flatMap((item) => (item.type === "user_message" ? [item.text] : []));
  /** Starts a turn that keeps running until something stops it. */
  async function startLongTurn(text: string) {
    session.holdTurns = true;
    await manager.streamAgent(agentId, text, { clientMessageId: text }).next();
    session.holdTurns = false;
  }

  for (const text of ["A", "B"]) {
    await send(text, "interrupt");
    await settle();
  }
  order.length = 0;
  return { manager, agentId, session, order, send, shown, remembered, startLongTurn };
}

describe("a prompt sent while a rewind is underway", () => {
  test.each(EVERY_SEND)("on an idle agent, a %s waits and joins the rewound chat", async (how) => {
    const chat = await createSlowRewind();

    const rewind = chat.manager.rewind(chat.agentId, "B", "conversation");
    const sent = chat.send("C", how);
    await Promise.all([rewind, sent]);

    expect(chat.order).toEqual(["rewind begins", "rewind ends", "turn C"]);
    expect(await chat.shown()).toEqual(["A", "C"]);
    expect(chat.remembered()).toEqual(["A", "C"]);
  });

  test.each(EVERY_SEND)(
    "when the rewind stops a turn, a %s waits instead of joining that turn",
    async (how) => {
      const chat = await createSlowRewind();
      await chat.startLongTurn("long");
      const steered: unknown[] = [];
      Object.assign(chat.session, {
        steerActiveTurn: async (prompt: unknown) => {
          steered.push(prompt);
          return { status: "accepted", providerMessageId: "steer-id" };
        },
      });
      chat.order.length = 0;

      const rewind = chat.manager.rewind(chat.agentId, "B", "conversation");
      const sent = chat.send("C", how);
      await Promise.all([rewind, sent]);

      expect(steered).toEqual([]);
      expect(chat.order).toEqual(["rewind begins", "rewind ends", "turn C"]);
      expect(await chat.shown()).toEqual(["A", "C"]);
      expect(chat.remembered()).toEqual(["A", "C"]);
    },
  );

  test("Stop does not let a prompt start before the rewind ends", async () => {
    const chat = await createSlowRewind();

    const rewind = chat.manager.rewind(chat.agentId, "B", "conversation");
    await pause(1);
    await chat.manager.cancelAgentRun(chat.agentId);
    await Promise.all([rewind, chat.send("C", "interrupt")]);

    expect(chat.order).toEqual(["rewind begins", "rewind ends", "turn C"]);
    expect(await chat.shown()).toEqual(["A", "C"]);
  });

  test("a second rewind waits for the first", async () => {
    const chat = await createSlowRewind();

    const first = chat.manager.rewind(chat.agentId, "B", "conversation");
    const second = chat.manager.rewind(chat.agentId, "A", "conversation");
    await Promise.all([first, second]);

    expect(chat.order).toEqual(["rewind begins", "rewind ends", "rewind begins", "rewind ends"]);
    expect(await chat.shown()).toEqual([]);
  });

  test("a rewind that fails still lets the prompt through", async () => {
    const chat = await createSlowRewind();
    chat.session.nextRewind = { kind: "not_applied", message: "thread is archived" };

    const rewind = chat.manager.rewind(chat.agentId, "B", "conversation");
    const sent = chat.send("C", "interrupt");

    await expect(rewind).rejects.toThrow("thread is archived");
    await sent;
    expect(await chat.shown()).toEqual(["A", "B", "C"]);
  });

  test("a rewind refused before it stops the turn lets a steer reach that turn", async () => {
    const chat = await createSlowRewind();
    await chat.startLongTurn("long");
    Object.assign(chat.session, {
      steerActiveTurn: async () => ({ status: "accepted", providerMessageId: "steer-id" }),
    });

    const rewind = chat.manager.rewind(chat.agentId, "missing", "conversation");
    const sent = chat.send("C", "steer");

    await expect(rewind).rejects.toThrow();
    expect(await sent).toBe("steered");
    expect(chat.session.aborted).toBe(false);
    await chat.session.interrupt();
  });
});
