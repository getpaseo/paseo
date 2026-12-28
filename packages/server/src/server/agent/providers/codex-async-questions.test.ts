import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  waitForNextEvent,
  waitForTimelineToolCall,
} from "./codex/test-utils/fake-app-server.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { RewindNotAppliedError, type AgentStreamEvent } from "../agent-sdk-types.js";
import { respondToAgentPermission } from "../permission-response.js";
import { AgentManager } from "../agent-manager.js";

const questionItem = {
  type: "agentMessage",
  id: "async-question-1",
  text: "Which color?\n- Blue\n- Green",
  phase: "final_answer",
  delivery: "async",
  questions: [{ title: "Which color?", options: ["Blue", "Green"] }],
};

async function setup(metadata?: Record<string, unknown>, rejectSteer = false, planMode = false) {
  const appServer = createFakeCodexAppServer({
    "turn/interrupt": () => ({}),
    "turn/steer": () => {
      if (rejectSteer) return { __jsonRpcError: { code: -32000, message: "Delivery failed" } };
      return { turnId: "native-turn" };
    },
    "thread/read": () => ({ thread: { id: "thread-1", turns: [] } }),
  });
  const session = new CodexAppServerAgentSession(
    {
      provider: "codex",
      cwd: tmpdir(),
      model: "gpt-5.4",
      modeId: "full-access",
      providerOptions: { plan_mode: planMode },
    },
    metadata ? { sessionId: "thread-1", metadata } : null,
    createTestLogger(),
    async () => appServer.child,
  );
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.startTurn("Help me choose a color while you inspect the project.");
  const started = waitForNextEvent(session, "turn_started");
  appServer.startsTurn({ threadId: "thread-1", turnId: "native-turn" });
  await started;
  async function ask() {
    const shown = waitForTimelineToolCall(session, questionItem.id);
    appServer.child.stdout.write(
      JSON.stringify({
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "native-turn", item: questionItem },
      }) + "\n",
    );
    await shown;
  }
  async function say(text: string) {
    const shown = waitForNextEvent(
      session,
      "timeline",
      (event) => event.item.type === "assistant_message" && event.item.text.includes(text),
    );
    appServer.says({ threadId: "thread-1", text });
    await shown;
  }
  async function finish(status: "completed" | "interrupted" = "completed") {
    const finished = waitForNextEvent(
      session,
      status === "completed" ? "turn_completed" : "turn_canceled",
    );
    appServer.completeTurn({ status });
    await finished;
  }
  function allowAnswers() {
    rejectSteer = false;
  }
  return { session, appServer, events, ask, say, finish, allowAnswers };
}

const answer = { behavior: "allow" as const, updatedInput: { answers: { "Question 1": "Green" } } };

test.each(["interrupt", "close"] as const)(
  "settles the suspended proposal on %s before start",
  async (action) => {
    const { session, appServer, ask, finish, events } = await setup(undefined, false, true);
    try {
      await ask();
      appServer.child.stdout.write(
        JSON.stringify({
          method: "turn/plan/updated",
          params: { threadId: "thread-1", plan: [{ step: "Paint", status: "pending" }] },
        }) + "\n",
      );
      await finish();
      const proposal = session.getPendingPermissions().find((request) => request.kind === "plan")!;
      await session.respondToPermission("permission-async-question-1", answer);
      const rows = () =>
        events.flatMap((e) =>
          e.type === "timeline" && e.item.type === "tool_call" && e.item.callId === proposal.id
            ? [e.item.status]
            : [],
        );
      expect(rows().at(-1)).toBe("running");
      await session[action]();
      expect(rows().at(-1)).toBe("completed");
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      await session.close();
    }
  },
);

test.each(["unchanged", "revised", "interrupted"] as const)(
  "answering an async question suspends plan approval without rejecting it (%s)",
  async (outcome) => {
    const { session, appServer, events, ask, finish } = await setup(undefined, false, true);
    const { manager, agent } = await manage(session);
    function propose(step: string) {
      appServer.child.stdout.write(
        JSON.stringify({
          method: "turn/plan/updated",
          params: { threadId: "thread-1", plan: [{ step, status: "pending" }] },
        }) + "\n",
      );
    }
    try {
      await ask();
      propose("Paint the wall");
      await finish();
      const plan = session.getPendingPermissions().find((request) => request.kind === "plan");
      expect(plan?.input).toEqual({ plan: "- Paint the wall" });
      await manager.flush();
      await respondToAgentPermission({
        agentManager: manager,
        agentId: agent.id,
        requestId: "permission-async-question-1",
        response: answer,
        logger: createTestLogger(),
      });
      await manager.flush();
      expect(manager.getAgent(agent.id)?.pendingPermissions.size).toBe(0);
      const planRows = () =>
        events.flatMap((event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === plan!.id
            ? [event.item]
            : [],
        );
      expect(planRows().at(-1)).toMatchObject({ name: "plan", status: "running" });
      expect(session.getPendingPermissions()).toEqual([]);
      await expect(session.respondToPermission(plan!.id, { behavior: "allow" })).rejects.toThrow(
        /No pending/,
      );
      const started = waitForNextEvent(session, "turn_started");
      appServer.startsTurn({ threadId: "thread-1", turnId: "answer-turn" });
      await started;
      if (outcome === "revised") propose("Paint the wall green");
      await finish(outcome === "interrupted" ? "interrupted" : "completed");
      expect(events).not.toContainEqual(
        expect.objectContaining({
          type: "timeline",
          item: expect.objectContaining({
            callId: plan!.id,
            metadata: expect.objectContaining({ approved: false }),
          }),
        }),
      );
      await manager.flush();
      expect(planRows().at(-1)).toMatchObject(
        outcome === "unchanged"
          ? { name: "plan_approval", status: "running" }
          : { name: "plan", status: "completed" },
      );
      const pending = Array.from(manager.getAgent(agent.id)!.pendingPermissions.values());
      if (outcome === "interrupted") {
        expect(pending).toEqual([]);
      } else {
        expect(pending).toMatchObject([
          {
            kind: "plan",
            input: { plan: outcome === "revised" ? "- Paint the wall green" : "- Paint the wall" },
          },
        ]);
        // Even for an unchanged proposal, a stale approval must not authorize
        // implementation or suppress a new notification to a watching agent.
        expect(pending[0]!.id).not.toBe(plan!.id);
        await expect(session.respondToPermission(plan!.id, { behavior: "allow" })).rejects.toThrow(
          /No pending/,
        );
        const implementation = await session.respondToPermission(pending[0]!.id, {
          behavior: "allow",
        });
        if (outcome === "unchanged") {
          expect(planRows().at(-1)).toMatchObject({ name: "plan_approval", status: "completed" });
        }
        expect(implementation?.followUpPrompt).toContain(
          outcome === "revised" ? "Paint the wall green" : "Paint the wall",
        );
      }
    } finally {
      await manager.closeAgent(agent.id);
    }
  },
);

async function setupRewind(fail = false) {
  const records = [
    { item: { ...questionItem, id: "earlier-pending" } },
    { item: { ...questionItem, id: "earlier-answered" }, resolution: ["Blue"] },
    { item: { ...questionItem, id: "removed-pending" } },
    { item: { ...questionItem, id: "removed-answered" }, resolution: ["Green"] },
  ];
  function userMessage(id: string) {
    return { type: "userMessage", id, content: [{ type: "text", text: id }] };
  }
  const turns = [
    {
      id: "earlier-turn",
      items: [userMessage("earlier"), ...records.slice(0, 2).map((r) => r.item)],
    },
    {
      id: "removed-turn",
      items: [userMessage("rewind-here"), ...records.slice(2).map((r) => r.item)],
    },
  ];
  const appServer = createFakeCodexAppServer({
    "thread/read": (params) => {
      const { threadId } = params as { threadId: string };
      return {
        thread: { id: threadId, turns: threadId === "thread-1" ? turns : turns.slice(0, 1) },
      };
    },
    ...(fail
      ? {
          "thread/rollback": () => ({ __jsonRpcError: { code: -32000, message: "Rewind failed" } }),
        }
      : {}),
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: tmpdir(), model: "gpt-5.4", modeId: "full-access" },
    { sessionId: "thread-1", metadata: { asyncQuestions: records } },
    createTestLogger(),
    async () => appServer.child,
  );
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.connect();
  return { session, events, records };
}

test("rewind removes only questions outside the remaining history, including after resume", async () => {
  const { session, events, records } = await setupRewind();
  let metadata: Record<string, unknown> | undefined;
  try {
    await session.revertConversation({ messageId: "rewind-here" });
    expect(session.getPendingPermissions().map((p) => p.id)).toEqual([
      "permission-earlier-pending",
    ]);
    metadata = session.describePersistence()!.metadata;
    expect(metadata.asyncQuestions).toEqual(
      records.slice(0, 2).map((record) => ({
        resolution: record.resolution,
        item: {
          type: "agentMessage",
          id: record.item.id,
          delivery: "async",
          questions: questionItem.questions,
        },
      })),
    );
    expect(events.filter((e) => e.type === "permission_resolved")).toEqual([
      expect.objectContaining({ requestId: "permission-removed-pending" }),
    ]);
    const history = [];
    for await (const event of session.streamHistory()) history.push(event);
    expect(
      history.some(
        (e) =>
          e.type === "timeline" &&
          e.item.type === "tool_call" &&
          e.item.callId === "removed-pending",
      ),
    ).toBe(false);
  } finally {
    await session.close();
  }
  const resumed = await setup(metadata);
  try {
    expect(resumed.session.getPendingPermissions().map((p) => p.id)).toEqual([
      "permission-earlier-pending",
    ]);
  } finally {
    await resumed.session.close();
  }
});

test("failed rewind preserves question state", async () => {
  const { session, events } = await setupRewind(true);
  try {
    const before = session.describePersistence();
    const rewind = session.revertConversation({ messageId: "rewind-here" });
    await expect(rewind).rejects.toThrow("Rewind failed");
    // The fork was never adopted, so the conversation is known to be unchanged.
    await expect(rewind).rejects.toBeInstanceOf(RewindNotAppliedError);
    expect(session.describePersistence()).toEqual(before);
    expect(session.getPendingPermissions().map((p) => p.id)).toEqual([
      "permission-earlier-pending",
      "permission-removed-pending",
    ]);
    expect(events.some((e) => e.type === "permission_resolved")).toBe(false);
  } finally {
    await session.close();
  }
});

function managerFor(session: CodexAppServerAgentSession): AgentManager {
  return new AgentManager({
    clients: {
      codex: {
        provider: "codex",
        capabilities: session.capabilities,
        createSession: async () => session,
        resumeSession: async () => session,
        isAvailable: async () => true,
        fetchCatalog: async () => ({ models: [], modes: [] }),
      },
    },
    logger: createTestLogger(),
  });
}

async function manage(session: CodexAppServerAgentSession) {
  const manager = managerFor(session);
  const agent = await manager.createAgent(
    { provider: "codex", cwd: tmpdir(), model: "gpt-5.4" },
    undefined,
    { workspaceId: undefined },
  );
  return { manager, agent };
}

test("manager publishes and saves the provider state after rewind", async () => {
  const { session } = await setupRewind();
  const manager = managerFor(session);
  // A resumed agent imports the provider history it can rewind.
  const agent = await manager.resumeAgentFromPersistence(session.describePersistence(), {
    cwd: tmpdir(),
    model: "gpt-5.4",
  });
  try {
    await manager.rewind(agent.id, "rewind-here", "conversation");
    expect(session.describePersistence().sessionId).toBe("forked-thread");
    expect(
      (await manager.fetchTimeline(agent.id, { limit: 0 })).rows.flatMap((row) =>
        row.item.type === "user_message" ? [row.item.text] : [],
      ),
    ).toEqual(["earlier"]);
    const snapshot = manager.getAgent(agent.id)!;
    expect(Array.from(snapshot.pendingPermissions.keys())).toEqual(["permission-earlier-pending"]);
    expect(snapshot.persistence).toEqual(session.describePersistence());
    expect(snapshot.persistence?.sessionId).toBe("forked-thread");
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("manager snapshots capture pending and answered question state before the turn ends", async () => {
  const { session, ask } = await setup();
  const { manager, agent } = await manage(session);
  try {
    await ask();
    await manager.flush();
    const [permission] = session.getPendingPermissions();
    expect(manager.getAgent(agent.id)?.persistence?.metadata?.asyncQuestions).toEqual([
      {
        item: {
          type: "agentMessage",
          id: questionItem.id,
          delivery: "async",
          questions: questionItem.questions,
        },
      },
    ]);
    await manager.respondToPermission(agent.id, permission.id, answer);
    expect(manager.getAgent(agent.id)?.persistence?.metadata?.asyncQuestions).toEqual([
      {
        item: {
          type: "agentMessage",
          id: questionItem.id,
          delivery: "async",
          questions: questionItem.questions,
        },
        resolution: ["Green"],
      },
    ]);
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("concurrent answers deliver only one response to the active Codex turn", async () => {
  const { session, appServer, ask } = await setup();
  const { manager, agent } = await manage(session);
  try {
    await ask();
    await manager.flush();
    const [permission] = session.getPendingPermissions();
    const results = await Promise.allSettled([
      manager.respondToPermission(agent.id, permission.id, answer),
      manager.respondToPermission(agent.id, permission.id, answer),
    ]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(appServer.requests().filter((request) => request.method === "turn/steer")).toHaveLength(
      1,
    );
    expect(session.getPendingPermissions()).toEqual([]);
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("a failed submission releases the request so the user can retry", async () => {
  const { session, ask, allowAnswers } = await setup(undefined, true);
  const { manager, agent } = await manage(session);
  try {
    await ask();
    await manager.flush();
    const [permission] = session.getPendingPermissions();
    await expect(manager.respondToPermission(agent.id, permission.id, answer)).rejects.toThrow(
      "Delivery failed",
    );
    expect(session.getPendingPermissions().map((request) => request.id)).toEqual([permission.id]);
    allowAnswers();
    await manager.respondToPermission(agent.id, permission.id, answer);
    expect(session.getPendingPermissions()).toEqual([]);
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test.each(["0", "Question 1"])(
  "steers an async answer keyed by %s without interrupting",
  async (key) => {
    const { session, appServer, events, ask, say } = await setup();
    try {
      await ask();
      const [permission] = session.getPendingPermissions();
      expect(permission).toMatchObject({
        kind: "question",
        input: {
          questions: [
            {
              id: "0",
              header: "Question 1",
              question: "Which color?",
              isOther: true,
              options: [{ label: "Blue" }, { label: "Green" }],
            },
          ],
        },
      });
      await say("I am still inspecting the project.");
      expect(
        events.some(
          (event) =>
            event.type === "timeline" &&
            event.item.type === "assistant_message" &&
            event.item.text.includes("still inspecting"),
        ),
      ).toBe(true);
      await session.respondToPermission(permission.id, {
        behavior: "allow",
        updatedInput: { answers: { [key]: "Green" } },
      });
      expect(session.getPendingPermissions()).toEqual([]);
      expect(
        appServer.requests().filter((request) => request.method === "turn/steer"),
      ).toMatchObject([
        {
          params: {
            expectedTurnId: "native-turn",
            clientUserMessageId: expect.any(String),
            input: [{ type: "text", text: expect.stringContaining("Which color?\nGreen") }],
          },
        },
      ]);
      expect(appServer.requests().filter((request) => request.method === "turn/interrupt")).toEqual(
        [],
      );
      expect(
        events.some(
          (event) => event.type === "permission_resolved" && event.requestId === permission.id,
        ),
      ).toBe(true);
    } finally {
      await session.close();
    }
  },
);

test("keeps a failed answer pending for retry", async () => {
  const { session, ask } = await setup(undefined, true);
  try {
    await ask();
    const [permission] = session.getPendingPermissions();
    expect(permission).toBeDefined();
    await expect(session.respondToPermission(permission.id, answer)).rejects.toThrow();
    expect(session.getPendingPermissions()).toHaveLength(1);
  } finally {
    await session.close();
  }
});

test("Stop dismisses async questions before cancellation and keeps them dismissed after resume", async () => {
  const first = await setup();
  let metadata: Record<string, unknown> | undefined;
  try {
    await first.ask();
    expect(first.session.getPendingPermissions()).toHaveLength(1);
    first.session.subscribe((event) => {
      if (event.type === "turn_canceled") {
        metadata = first.session.describePersistence()!.metadata;
      }
    });
    const interrupted = first.session.interrupt();
    await first.appServer.waitForRequest("turn/interrupt");
    await first.finish("interrupted");
    await interrupted;
    expect(first.session.getPendingPermissions()).toEqual([]);
    expect(metadata?.asyncQuestions).toEqual([
      expect.objectContaining({ resolution: "dismissed" }),
    ]);
    expect(first.events).toContainEqual(
      expect.objectContaining({
        type: "permission_resolved",
        requestId: "permission-async-question-1",
        resolution: { behavior: "deny", message: "Interrupted" },
      }),
    );
  } finally {
    await first.session.close();
  }
  const resumed = await setup(metadata);
  try {
    await resumed.ask();
    expect(resumed.session.getPendingPermissions()).toEqual([]);
  } finally {
    await resumed.session.close();
  }
});

test("late answers use the existing follow-up prompt and dismissal does not interrupt", async () => {
  const { session, appServer, ask, finish } = await setup();
  try {
    await ask();
    const [permission] = session.getPendingPermissions();
    expect(permission).toBeDefined();
    await finish();
    expect(session.getPendingPermissions()).toHaveLength(1);
    expect(await session.respondToPermission(permission.id, answer)).toEqual({
      followUpPrompt: "Answers to your questions:\n\nWhich color?\nGreen",
    });
    expect(appServer.requests().some((request) => request.method === "turn/interrupt")).toBe(false);
  } finally {
    await session.close();
  }
});

test("restores unanswered questions and does not reopen answered questions on duplicate events", async () => {
  const first = await setup();
  let metadata: Record<string, unknown> | undefined;
  try {
    await first.ask();
    expect(first.session.getPendingPermissions()).toHaveLength(1);
    metadata = first.session.describePersistence()!.metadata;
  } finally {
    await first.session.close();
  }
  const resumed = await setup(metadata);
  try {
    const [permission] = resumed.session.getPendingPermissions();
    expect(permission).toBeDefined();
    await resumed.session.respondToPermission(permission.id, { behavior: "deny" });
    await resumed.ask();
    expect(resumed.session.getPendingPermissions()).toEqual([]);
    expect(
      resumed.appServer.requests().some((request) => request.method === "turn/interrupt"),
    ).toBe(false);
  } finally {
    await resumed.session.close();
  }
});

test("steers an async answer containing an enabled Codex skill token without failing", async () => {
  const appServer = createFakeCodexAppServer({
    "skills/list": () => ({
      data: [
        {
          cwd: tmpdir(),
          skills: [
            {
              name: "marker-skill",
              description: "Marker skill.",
              path: "/workspace/skills/marker-skill/SKILL.md",
            },
          ],
          errors: [],
        },
      ],
    }),
    "turn/steer": () => ({ turnId: "native-turn" }),
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: tmpdir(), model: "gpt-5.4", modeId: "full-access" },
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  try {
    await session.startTurn("Ask me a question.");
    const started = waitForNextEvent(session, "turn_started");
    appServer.startsTurn({ threadId: "thread-1", turnId: "native-turn" });
    await started;
    const shown = waitForTimelineToolCall(session, questionItem.id);
    appServer.child.stdout.write(
      JSON.stringify({
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "native-turn", item: questionItem },
      }) + "\n",
    );
    await shown;
    const [permission] = session.getPendingPermissions();
    expect(permission).toBeDefined();

    await session.respondToPermission(permission!.id, {
      behavior: "allow",
      updatedInput: { answers: { "0": "Use /marker-skill" } },
    });

    expect(session.getPendingPermissions()).toEqual([]);
    expect(appServer.requests().filter((request) => request.method === "turn/steer")).toMatchObject(
      [
        {
          params: {
            expectedTurnId: "native-turn",
            input: [{ type: "text", text: expect.stringContaining("Use /marker-skill") }],
          },
        },
      ],
    );
    appServer.assertNoErrors();
  } finally {
    await session.close();
  }
});

test("keeps a late async answer containing an enabled Codex skill token literal on the follow-up turn", async () => {
  const appServer = createFakeCodexAppServer({
    "skills/list": () => ({
      data: [
        {
          cwd: tmpdir(),
          skills: [
            {
              name: "marker-skill",
              description: "Marker skill.",
              path: "/workspace/skills/marker-skill/SKILL.md",
            },
          ],
          errors: [],
        },
      ],
    }),
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: tmpdir(), model: "gpt-5.4", modeId: "full-access" },
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  try {
    await session.startTurn("Ask me a question.");
    const started = waitForNextEvent(session, "turn_started");
    appServer.startsTurn({ threadId: "thread-1", turnId: "native-turn" });
    await started;
    const shown = waitForTimelineToolCall(session, questionItem.id);
    appServer.child.stdout.write(
      JSON.stringify({
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "native-turn", item: questionItem },
      }) + "\n",
    );
    await shown;
    const completed = waitForNextEvent(session, "turn_completed");
    appServer.completeTurn({ threadId: "thread-1" });
    await completed;

    const [permission] = session.getPendingPermissions();
    expect(permission).toBeDefined();
    const result = await session.respondToPermission(permission!.id, {
      behavior: "allow",
      updatedInput: { answers: { "0": "Show /marker-skill in the example." } },
    });
    expect(result?.followUpPrompt).toBe(
      "Answers to your questions:\n\nWhich color?\nShow /marker-skill in the example.",
    );

    await session.startTurn(result!.followUpPrompt!);

    const turnStarts = appServer.requests().filter((request) => request.method === "turn/start");
    expect(turnStarts[turnStarts.length - 1]?.params).toEqual(
      expect.objectContaining({
        input: [
          {
            type: "text",
            text: "Answers to your questions:\n\nWhich color?\nShow /marker-skill in the example.",
            text_elements: [],
          },
        ],
      }),
    );
    appServer.assertNoErrors();
  } finally {
    await session.close();
  }
});

test("an autonomous proposal retains one timeline key through an answer", async () => {
  const { session, appServer, ask, finish, events } = await setup(undefined, false, true);
  try {
    await finish();
    const started = waitForNextEvent(session, "turn_started");
    appServer.startsTurn({ threadId: "thread-1", turnId: "native-turn" });
    const start = await started;
    expect(start.turnId).toMatch(/^autonomous-/);
    await ask();
    appServer.child.stdout.write(
      JSON.stringify({
        method: "turn/plan/updated",
        params: { threadId: "thread-1", plan: [{ step: "Paint", status: "pending" }] },
      }) + "\n",
    );
    await finish();
    const proposal = session.getPendingPermissions().find((request) => request.kind === "plan")!;
    await session.respondToPermission("permission-async-question-1", answer);
    await session.startTurn("Green");
    const next = waitForNextEvent(session, "turn_started");
    appServer.startsTurn({ threadId: "thread-1", turnId: "answer-turn" });
    await next;
    await finish();
    const keys = events.flatMap((e) =>
      e.type === "timeline" && e.item.type === "tool_call" && e.item.callId === proposal.id
        ? [e.turnId]
        : [],
    );
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBe(start.turnId);
    expect(new Set(keys).size).toBe(1);
  } finally {
    await session.close();
  }
});
