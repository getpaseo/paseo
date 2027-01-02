import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import {
  AgentTurnStartCanceledError,
  type AgentSession,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import { FakeClaude } from "./test-utils/fake-claude.js";
import { createAbortedResult } from "./test-utils/query-factory.js";
import { recordedTurns } from "./test-utils/recorded-turns.js";

const SESSION_ID = "turn-routing-session";

const init = {
  type: "system",
  subtype: "init",
  session_id: SESSION_ID,
  permissionMode: "default",
  model: "opus",
};
const idle = {
  type: "system",
  subtype: "session_state_changed",
  state: "idle",
  session_id: SESSION_ID,
};
const success = {
  type: "result",
  subtype: "success",
  usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
  total_cost_usd: 0,
  session_id: SESSION_ID,
};
const stoppedBeforePromptCheck = {
  ...success,
  subtype: "error_during_execution",
  is_error: true,
  errors: ["prompt_check: the turn was stopped before its prompt was checked"],
};

function says(text: string) {
  return { type: "assistant", message: { content: text }, session_id: SESSION_ID };
}

function completed(text: string) {
  return expect.objectContaining({ text, ends: ["turn_completed"] });
}

function permissionRequest(events: AgentStreamEvent[]) {
  const event = events.find((candidate) => candidate.type === "permission_requested");
  if (event?.type !== "permission_requested") throw new Error("Claude has not asked yet");
  return event;
}

const open: AgentSession[] = [];

async function connect(claude: Pick<FakeClaude, "queryFactory">) {
  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: claude.queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  }).createSession({ provider: "claude", cwd: process.cwd() });
  open.push(session);
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  return { session, events };
}

/** A session whose first prompt, ALPHA, is already answered. */
async function connectAfterAlpha() {
  const claude = new FakeClaude();
  const { session, events } = await connect(claude);
  await session.startTurn("ALPHA");
  await claude.received("ALPHA");
  claude.emit(
    claude.lifecycle("ALPHA", "queued"),
    claude.lifecycle("ALPHA", "started"),
    init,
    success,
    claude.lifecycle("ALPHA", "completed"),
    idle,
  );
  await claude.drained();
  events.length = 0;
  return { claude, session, events };
}

/** ALPHA is running and Claude has said something in it. */
async function connectDuringAlpha() {
  const claude = new FakeClaude();
  const { session, events } = await connect(claude);
  await session.startTurn("ALPHA");
  await claude.received("ALPHA");
  claude.emit(
    claude.lifecycle("ALPHA", "queued"),
    claude.lifecycle("ALPHA", "started"),
    init,
    says("WORKING"),
  );
  await claude.drained();
  return { claude, session, events };
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((session) => session.close()));
});

describe("a send that races Claude waking up on its own", () => {
  test("keeps the wake-up and the prompt in their own turns", async () => {
    const { claude, session, events } = await connectAfterAlpha();

    const { turnId } = await session.startTurn("BETA");
    await claude.received("BETA");
    claude.emit(claude.lifecycle("BETA", "queued"), init, says("WAKE"), success);
    await claude.drained();
    claude.emit(
      claude.lifecycle("BETA", "started"),
      init,
      says("ANSWER"),
      success,
      claude.lifecycle("BETA", "completed"),
      idle,
    );
    await claude.drained();
    expect(recordedTurns(events).get(turnId)).toEqual(completed("ANSWER"));
    expect([...recordedTurns(events).values()]).toContainEqual(completed("WAKE"));
  });

  test("lets the wake-up ask for permission while the prompt waits behind it", async () => {
    const { claude, session, events } = await connectAfterAlpha();

    const { turnId } = await session.startTurn("BETA");
    await claude.received("BETA");
    claude.emit(claude.lifecycle("BETA", "queued"), init, says("WAKE"));
    await claude.drained();
    const decision = claude.askPermission("Bash", { toolUseID: "toolu_deploy" });
    const asked = permissionRequest(events);
    const [wakeUpId] = [...recordedTurns(events)].find(([, turn]) => turn.text === "WAKE") ?? [];
    expect(wakeUpId).toBeDefined();
    expect(asked.turnId).toBe(wakeUpId);
    await session.respondToPermission(asked.request.id, { behavior: "allow" });
    expect((await decision)?.behavior).toBe("allow");

    claude.emit(success, claude.lifecycle("BETA", "started"), init, says("ANSWER"), success);
    await claude.drained();
    expect(recordedTurns(events).get(turnId)).toEqual(completed("ANSWER"));
  });

  test("gives the prompt's turn everything after Claude reads it mid-wake-up", async () => {
    const { claude, session, events } = await connectAfterAlpha();

    const { turnId } = await session.startTurn("BETA");
    await claude.received("BETA");
    claude.emit(
      claude.lifecycle("BETA", "queued"),
      init,
      says("WAKE"),
      claude.lifecycle("BETA", "started"),
      says("ANSWER"),
      // Claude finishes a prompt it merged into a running turn before that turn's one result.
      claude.lifecycle("BETA", "completed"),
      success,
      idle,
    );
    await claude.drained();
    expect(recordedTurns(events).get(turnId)).toEqual(completed("ANSWER"));
    expect([...recordedTurns(events).values()]).toContainEqual(completed("WAKE"));
  });
});

test("a prompt an older Claude Code merges into a wake-up still ends", async () => {
  const claude = new FakeClaude();
  const { session, events } = await connect(claude);
  await session.startTurn("ALPHA");
  await claude.received("ALPHA");
  claude.emit(init, success, idle, init, says("WAKE"));
  await claude.drained();

  const { turnId } = await session.startTurn("BETA");
  await claude.received("BETA");
  claude.emit(says("ANSWER"), success, idle);
  await claude.drained();
  expect(recordedTurns(events).get(turnId)).toEqual(completed("ANSWER"));
});

test("a steer an older Claude Code has read no longer counts as pending", async () => {
  const claude = new FakeClaude();
  const { session } = await connect(claude);
  const { turnId } = await session.startTurn("ALPHA");
  await claude.received("ALPHA");
  claude.emit(init);
  await claude.drained();
  await session.steerActiveTurn!("STEER", { expectedTurnId: turnId });
  expect(session.hasPendingWakeup!()).toBe(true);

  claude.emit(says("ANSWER"), success, idle);
  await claude.drained();
  expect(session.hasPendingWakeup!()).toBe(false);
});

describe("Stop", () => {
  test("a rejected interrupt keeps the active prompt visible and allows Stop to retry", async () => {
    const { claude, session, events } = await connectDuringAlpha();
    claude.interrupt.mockImplementationOnce(async () => {
      claude.emit(says("DURING STOP"));
      await claude.drained();
      throw new Error("stop refused");
    });
    const stopResults = await Promise.allSettled([session.interrupt(), session.interrupt()]);
    expect(stopResults).toEqual([
      { status: "rejected", reason: new Error("stop refused") },
      { status: "rejected", reason: new Error("stop refused") },
    ]);
    expect(claude.interrupt).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === "turn_canceled")).toBe(false);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({ type: "assistant_message", text: "DURING STOP" }),
      }),
    );
    claude.emit(says("STILL WORKING"));
    await claude.drained();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({ type: "assistant_message", text: "STILL WORKING" }),
      }),
    );
    const retry = session.interrupt();
    await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalledTimes(2));
    claude.emit(createAbortedResult());
    await retry;
    expect(events.filter((event) => event.type === "turn_canceled")).toHaveLength(1);
  });

  test.each([
    { errors: ["Request was aborted."], outcome: "turn_canceled" },
    { errors: stoppedBeforePromptCheck.errors, outcome: "turn_canceled" },
    { errors: ["Provider failed"], outcome: "turn_failed" },
  ])("routes a terminal $outcome before the interrupt reply", async ({ errors, outcome }) => {
    const { claude, session, events } = await connectDuringAlpha();
    claude.interrupt.mockImplementationOnce(async () => {
      claude.emit(createAbortedResult({ errors }));
      await claude.drained();
    });
    await session.interrupt();
    expect(
      events
        .filter((event) => event.type === "turn_canceled" || event.type === "turn_failed")
        .map((event) => event.type),
    ).toEqual([outcome]);
  });

  test.each([
    { reply: "pending", outcome: "turn_canceled" },
    { reply: "accepted", outcome: "turn_canceled" },
    { reply: "refused", outcome: "turn_failed" },
  ])(
    "routes an abort after local timeout with the interrupt $reply",
    async ({ reply, outcome }) => {
      const { claude, session, events } = await connectDuringAlpha();
      let accept!: () => void;
      let refuse!: (error: Error) => void;
      claude.interrupt.mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            accept = resolve;
            refuse = reject;
          }),
      );
      vi.useFakeTimers();
      const timeout = expect(session.interrupt()).rejects.toThrow("Timed out");
      await vi.advanceTimersByTimeAsync(3_000);
      await timeout;
      if (reply === "refused") refuse(new Error("Stop refused"));
      if (reply === "accepted") accept();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      claude.emit(createAbortedResult());
      await claude.drained();
      accept();
      expect(
        events
          .filter((event) => event.type === "turn_canceled" || event.type === "turn_failed")
          .map((event) => event.type),
      ).toEqual([outcome]);
    },
  );

  test("waits until Claude has finished the stopped turn", async () => {
    const { claude, session } = await connectDuringAlpha();

    const order: string[] = [];
    const stopping = session.interrupt().then(() => order.push("stopped"));
    await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalledTimes(1));
    expect(claude.cancelAsyncMessage).not.toHaveBeenCalled();

    order.push("Claude finished");
    claude.emit(createAbortedResult());
    await stopping;
    expect(order).toEqual(["Claude finished", "stopped"]);
  });

  test("rejects when Claude does not finish in time, and its late output reaches no turn", async () => {
    const { claude, session, events } = await connectDuringAlpha();

    vi.useFakeTimers();
    const outcome = session.interrupt().then(
      () => "resolved",
      () => "rejected",
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await outcome).toBe("rejected");
    vi.useRealTimers();
    events.length = 0;

    const { turnId } = await session.startTurn("BETA");
    await claude.received("BETA");
    claude.emit(
      claude.lifecycle("BETA", "queued"),
      says("LATE"),
      success,
      claude.lifecycle("ALPHA", "cancelled"),
      claude.lifecycle("BETA", "started"),
      init,
      says("ANSWER"),
      success,
    );
    await claude.drained();
    expect([...recordedTurns(events)]).toEqual([[turnId, completed("ANSWER")]]);
  });

  test("refuses what the stopped turn still asks for, and keeps a live helper's request", async () => {
    const { claude, session, events } = await connectDuringAlpha();
    vi.useFakeTimers();
    const stopping = session.interrupt().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(3_000);
    await stopping;
    vi.useRealTimers();
    await session.startTurn("BETA");
    await claude.received("BETA");
    events.length = 0;

    const refused = await claude.askPermission("Bash", { toolUseID: "toolu_alpha" });
    expect(refused?.behavior).toBe("deny");
    expect(events).toEqual([]);

    const decision = claude.askPermission("Bash", { toolUseID: "toolu_helper", agentID: "helper" });
    await session.respondToPermission(permissionRequest(events).request.id, { behavior: "allow" });
    expect((await decision)?.behavior).toBe("allow");
  });

  test("swallows a stopped prompt that Claude only announces afterwards", async () => {
    const claude = new FakeClaude();
    const { session, events } = await connect(claude);
    const alpha = await session.startTurn("ALPHA");
    await claude.received("ALPHA");
    claude.emit(claude.lifecycle("ALPHA", "queued"), claude.lifecycle("ALPHA", "started"));
    const stopping = session.interrupt();
    claude.emit(init, stoppedBeforePromptCheck, claude.lifecycle("ALPHA", "cancelled"));
    await stopping;

    const beta = await session.startTurn("BETA");
    await claude.received("BETA");
    claude.emit(
      claude.lifecycle("BETA", "queued"),
      claude.lifecycle("BETA", "started"),
      init,
      says("ANSWER"),
      success,
    );
    await claude.drained();
    expect([...recordedTurns(events)]).toEqual([
      [alpha.turnId, expect.objectContaining({ text: "", ends: ["turn_canceled"] })],
      [beta.turnId, completed("ANSWER")],
    ]);
  });

  test("a late Stop acknowledgement settles a legacy run reporting only idle", async () => {
    const claude = new FakeClaude();
    const { session, events } = await connect(claude);
    const alpha = await session.startTurn("ALPHA");
    await claude.received("ALPHA");
    claude.emit(init, says("WORKING"));
    await claude.drained();
    let accept!: () => void;
    claude.interrupt.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          accept = resolve;
        }),
    );
    vi.useFakeTimers();
    const timeout = expect(session.interrupt()).rejects.toThrow("Timed out");
    await vi.advanceTimersByTimeAsync(3_000);
    await timeout;
    accept();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    claude.emit(idle);
    await claude.drained();
    expect(recordedTurns(events).get(alpha.turnId)?.ends).toEqual(["turn_canceled"]);
    const { turnId } = await session.startTurn("BETA");
    await claude.received("BETA");
    claude.emit(init, says("ANSWER"), success, idle);
    await claude.drained();
    expect(recordedTurns(events).get(turnId)).toEqual(completed("ANSWER"));
  });

  test("settles on idle when an older Claude Code reports nothing else for the prompt", async () => {
    const claude = new FakeClaude();
    const { session, events } = await connect(claude);
    await session.startTurn("ALPHA");
    await claude.received("ALPHA");
    const stopping = session.interrupt();
    await vi.waitFor(() => expect(claude.interrupt).toHaveBeenCalledTimes(1));
    claude.emit(idle);
    await stopping;

    const { turnId } = await session.startTurn("BETA");
    await claude.received("BETA");
    claude.emit(init, says("ANSWER"), success, idle);
    await claude.drained();
    expect(recordedTurns(events).get(turnId)).toEqual(completed("ANSWER"));
  });
});

describe("a send while Claude is starting", () => {
  test("rejects a failed launch and lets the same session retry", async () => {
    const claude = new FakeClaude();
    let first = true;
    const { session, events } = await connect({
      queryFactory: (options) => {
        if (first) {
          first = false;
          throw new Error("Claude failed to launch");
        }
        return claude.queryFactory(options);
      },
    });

    await expect(session.startTurn("ALPHA")).rejects.toThrow("Claude failed to launch");
    expect(events.at(-1)).toMatchObject({ type: "turn_failed", error: "Claude failed to launch" });

    await session.startTurn("ALPHA");
    await claude.received("ALPHA");
    expect(claude.prompts.map((prompt) => prompt.text)).toEqual(["ALPHA"]);
  });

  test("is accepted once Claude can take it", async () => {
    const claude = new FakeClaude({ slowBoot: true });
    const { session } = await connect(claude);

    const order: string[] = [];
    const starting = session.startTurn("ALPHA").then(() => order.push("accepted"));
    await vi.waitFor(() => expect(claude.isLaunched).toBe(true));
    expect(claude.prompts).toEqual([]);

    order.push("booted");
    claude.finishBoot();
    await starting;
    expect(order).toEqual(["booted", "accepted"]);
    await claude.received("ALPHA");
  });

  test("is refused, not dropped, when it is stopped first", async () => {
    const claude = new FakeClaude({ slowBoot: true });
    const { session, events } = await connect(claude);

    const starting = session.startTurn("ALPHA");
    await vi.waitFor(() => expect(claude.isLaunched).toBe(true));
    await session.interrupt();

    await expect(starting).rejects.toBeInstanceOf(AgentTurnStartCanceledError);
    expect(events.at(-1)?.type).toBe("turn_canceled");

    claude.finishBoot();
    await session.startTurn("BETA");
    await claude.received("BETA");
    expect(claude.prompts.map((prompt) => prompt.text)).toEqual(["BETA"]);
  });
});

test("a queued prompt Claude cancels ends its turn", async () => {
  const { claude, session, events } = await connectAfterAlpha();

  const { turnId } = await session.startTurn("BETA");
  await claude.received("BETA");
  claude.emit(claude.lifecycle("BETA", "queued"), claude.lifecycle("BETA", "cancelled"));
  await claude.drained();
  expect(recordedTurns(events).get(turnId)?.ends).toEqual(["turn_canceled"]);
});
