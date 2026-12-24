import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import { streamSession } from "../test-utils/session-stream-adapter.js";
import type { AgentSession, AgentStreamEvent } from "../../agent-sdk-types.js";
import { AgentManager } from "../../agent-manager.js";
import { startAgentRun, type StartAgentRunOptions } from "../../agent-prompt.js";

interface QueryMock {
  next: ReturnType<typeof vi.fn>;
  interrupt: ReturnType<typeof vi.fn>;
  return: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  supportedModels: ReturnType<typeof vi.fn>;
  supportedCommands: ReturnType<typeof vi.fn>;
  rewindFiles: ReturnType<typeof vi.fn>;
  cancelAsyncMessage: ReturnType<typeof vi.fn>;
  [Symbol.asyncIterator]: () => AsyncIterator<Record<string, unknown>, void>;
}

interface PromptRecord {
  text: string;
  uuid: string | null;
}

interface AsyncQueue<T> {
  push: (value: T) => void;
  next: () => Promise<IteratorResult<T, void>>;
  end: () => void;
}

type ScriptedQuery = QueryMock & {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  prompts: PromptRecord[];
};

type PromptHandler = (input: {
  prompt: Record<string, unknown>;
  promptRecord: PromptRecord;
  query: ScriptedQuery;
}) => void | Promise<void>;

const queryFactory = vi.fn();

function createAsyncQueue<T>(): AsyncQueue<T> {
  const items: T[] = [];
  const resolvers: Array<(value: IteratorResult<T, void>) => void> = [];
  let ended = false;

  return {
    push(value) {
      if (ended) {
        return;
      }
      const resolve = resolvers.shift();
      if (resolve) {
        resolve({ value, done: false });
        return;
      }
      items.push(value);
    },
    async next() {
      const value = items.shift();
      if (value !== undefined) {
        return { value, done: false };
      }
      if (ended) {
        return { value: undefined, done: true };
      }
      return await new Promise<IteratorResult<T, void>>((resolve) => {
        resolvers.push(resolve);
      });
    },
    end() {
      ended = true;
      while (resolvers.length > 0) {
        const resolve = resolvers.shift();
        resolve?.({ value: undefined, done: true });
      }
    },
  };
}

function buildUsage() {
  return {
    input_tokens: 1,
    cache_read_input_tokens: 0,
    output_tokens: 1,
  };
}

/** Claude opening a turn of its own. Every main-session turn starts with one. */
function buildTurnInit(sessionId: string) {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    permissionMode: "default",
    model: "opus",
  };
}

function buildSuccessResult(sessionId: string) {
  return {
    type: "result",
    subtype: "success",
    usage: buildUsage(),
    total_cost_usd: 0,
    session_id: sessionId,
  };
}

function extractPromptText(message: Record<string, unknown>): string {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      if (!block || typeof block !== "object") {
        return [];
      }
      const text = (block as { text?: unknown }).text;
      return typeof text === "string" ? [text] : [];
    })
    .join("");
}

function createScriptedQuery(params: {
  prompt: AsyncIterable<unknown>;
  sessionId: string;
  handlePrompt?: PromptHandler;
}): ScriptedQuery {
  const output = createAsyncQueue<Record<string, unknown>>();
  const prompts: PromptRecord[] = [];

  const scriptedQuery = {
    next: vi.fn(() => output.next()),
    interrupt: vi.fn(async () => undefined),
    return: vi.fn(async () => {
      output.end();
    }),
    close: vi.fn(() => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => [{ value: "opus", displayName: "Opus" }]),
    supportedCommands: vi.fn(async () => []),
    rewindFiles: vi.fn(async () => ({ canRewind: true })),
    cancelAsyncMessage: vi.fn(async () => true),
    emit: (message: Record<string, unknown>) => {
      output.push(message);
    },
    end: () => {
      output.end();
    },
    prompts,
    [Symbol.asyncIterator]() {
      return this;
    },
  } satisfies ScriptedQuery;

  scriptedQuery.emit(buildTurnInit(params.sessionId));

  void (async () => {
    for await (const prompt of params.prompt) {
      const promptMessage = prompt as Record<string, unknown>;
      const promptRecord = {
        text: extractPromptText(promptMessage),
        uuid: typeof promptMessage.uuid === "string" ? promptMessage.uuid : null,
      };
      prompts.push(promptRecord);
      await params.handlePrompt?.({
        prompt: promptMessage,
        promptRecord,
        query: scriptedQuery,
      });
    }
  })();

  return scriptedQuery;
}

async function collectUntilTerminal(
  stream: AsyncGenerator<AgentStreamEvent>,
): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    ) {
      break;
    }
  }
  return events;
}

/** Pulls the stream forward without closing it, so the caller can keep reading afterwards. */
async function consumeUntil(
  stream: AsyncGenerator<AgentStreamEvent>,
  matches: (event: AgentStreamEvent) => boolean,
): Promise<void> {
  while (true) {
    const next = await stream.next();
    if (next.done) throw new Error("Stream ended before the expected event");
    if (matches(next.value)) return;
  }
}

function collectAssistantText(events: AgentStreamEvent[]): string {
  return events
    .flatMap((event) => {
      if (event.type !== "timeline" || event.item.type !== "assistant_message") {
        return [];
      }
      return [event.item.text];
    })
    .join("");
}

function subscribeToEvents(session: {
  subscribe: (callback: (event: AgentStreamEvent) => void) => () => void;
}) {
  const queue = createAsyncQueue<AgentStreamEvent>();
  const unsubscribe = session.subscribe((event) => {
    queue.push(event);
  });

  return {
    next: () => queue.next(),
    close: () => {
      unsubscribe();
      queue.end();
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  options?: { timeoutMs?: number; intervalMs?: number },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 2_000;
  const intervalMs = options?.intervalMs ?? 5;
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Paseo interrupts Claude only while a main-session turn is in flight, which it learns from the
 * init. The pump asks for its next frame only after routing the last one, so a second next() call
 * proves the init was read.
 */
async function waitForInitRouted(
  query: () => { next: ReturnType<typeof vi.fn> } | null | undefined,
) {
  await waitFor(() => (query()?.next.mock.calls.length ?? 0) >= 2);
}

function buildCommandLifecycle(commandUuid: string | null | undefined, state: string) {
  return { type: "command_lifecycle", command_uuid: commandUuid, state };
}

afterEach(() => {
  queryFactory.mockReset();
});

test("interrupt only calls query.interrupt and leaves the query open", async () => {
  const logger = createTestLogger();
  const queries: ScriptedQuery[] = [];

  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const scriptedQuery = createScriptedQuery({
      prompt,
      sessionId: "interrupt-keep-query-session",
    });
    queries.push(scriptedQuery);
    return scriptedQuery;
  });

  const client = new ClaudeAgentClient({
    logger,
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
  });

  const firstTurn = streamSession(session, "first prompt");
  await firstTurn.next();
  await waitFor(() => queries[0]?.prompts.length === 1);
  await waitForInitRouted(() => queries[0]);

  await session.interrupt();
  await waitFor(() => queries[0]?.interrupt.mock.calls.length === 1);

  expect(queryFactory).toHaveBeenCalledTimes(1);
  expect(queries[0]?.return).not.toHaveBeenCalled();

  const firstTurnEvents = await collectUntilTerminal(firstTurn);
  expect(firstTurnEvents.find((event) => event.type === "turn_canceled")).toMatchObject({
    type: "turn_canceled",
    provider: "claude",
    reason: "Interrupted",
  });

  await session.close();
});

async function startSteeredTurn(sessionId: string): Promise<{
  session: AgentSession;
  query: () => ScriptedQuery | null;
  turn: AsyncGenerator<AgentStreamEvent>;
}> {
  let query: ScriptedQuery | null = null;
  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    query = createScriptedQuery({ prompt, sessionId });
    return query;
  });

  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  }).createSession({ provider: "claude", cwd: process.cwd() });

  const turn = streamSession(session, "original running prompt");
  const start = await turn.next();
  if (!start.value || start.value.type !== "turn_started" || !start.value.turnId) {
    throw new Error("Expected the original Claude turn to start");
  }
  await waitFor(() => query?.prompts.length === 1);
  await waitForInitRouted(() => query);

  const steered = await session.steerActiveTurn!("queued steer", {
    expectedTurnId: start.value.turnId,
    clientMessageId: "steer-client",
  });
  await waitFor(() => query?.prompts.length === 2);
  expect(steered).toEqual({
    status: "accepted",
    providerMessageId: query?.prompts[1]?.uuid,
  });

  return { session, query: () => query, turn };
}

test("interrupt discards a queued steer so it cannot resume the stopped turn", async () => {
  const { session, query, turn } = await startSteeredTurn("queued-steer-discard-session");

  await session.interrupt();
  await waitFor(() => query()?.interrupt.mock.calls.length === 1);

  expect(query()?.cancelAsyncMessage).toHaveBeenCalledWith(query()?.prompts[1]?.uuid);
  expect(await collectUntilTerminal(turn)).toContainEqual(
    expect.objectContaining({ type: "turn_canceled" }),
  );

  // Nothing is queued any more, so a second interrupt has no steer left to discard.
  query()?.cancelAsyncMessage.mockClear();
  await session.interrupt();
  await waitFor(() => query()?.interrupt.mock.calls.length === 2);
  expect(query()?.cancelAsyncMessage).not.toHaveBeenCalled();

  await session.close();
});

test("interrupt still stops the turn when Claude has already dequeued the steer", async () => {
  const { session, query, turn } = await startSteeredTurn("queued-steer-declined-session");
  query()?.cancelAsyncMessage.mockResolvedValue(false);

  await session.interrupt();
  await waitFor(() => query()?.interrupt.mock.calls.length === 1);

  expect(query()?.cancelAsyncMessage).toHaveBeenCalledWith(query()?.prompts[1]?.uuid);
  expect(await collectUntilTerminal(turn)).toContainEqual(
    expect.objectContaining({ type: "turn_canceled" }),
  );

  await session.close();
});

test("a steer Claude has already read is no longer discardable on interrupt", async () => {
  const { session, query, turn } = await startSteeredTurn("queued-steer-completed-session");

  query()?.emit(buildCommandLifecycle(query()?.prompts[0]?.uuid, "started"));
  query()?.emit(buildCommandLifecycle(query()?.prompts[1]?.uuid, "completed"));
  // Frames are translated in order, so the marker landing proves the lifecycle frame was read.
  query()?.emit({ type: "assistant", message: { content: "STEER_READ" } });
  await consumeUntil(turn, (event) => collectAssistantText([event]).includes("STEER_READ"));

  await session.interrupt();
  await waitFor(() => query()?.interrupt.mock.calls.length === 1);

  expect(query()?.cancelAsyncMessage).not.toHaveBeenCalled();
  await collectUntilTerminal(turn);
  await session.close();
});

test("a steer Claude cancelled is no longer withdrawn on interrupt", async () => {
  const { session, query, turn } = await startSteeredTurn("queued-steer-cancelled-session");

  query()?.emit(buildCommandLifecycle(query()?.prompts[0]?.uuid, "started"));
  // "cancelled" is terminal: API errors, interrupts and "now" pre-emption all end a message.
  query()?.emit(buildCommandLifecycle(query()?.prompts[1]?.uuid, "cancelled"));
  query()?.emit({ type: "assistant", message: { content: "STEER_CANCELLED" } });
  await consumeUntil(turn, (event) => collectAssistantText([event]).includes("STEER_CANCELLED"));

  await session.interrupt();
  await waitFor(() => query()?.interrupt.mock.calls.length === 1);

  expect(query()?.cancelAsyncMessage).not.toHaveBeenCalled();
  await collectUntilTerminal(turn);
  await session.close();
});

function buildStoppedTaskNotification(sessionId: string) {
  return {
    type: "system",
    subtype: "task_notification",
    uuid: "task-notification-1",
    task_id: "task-slow",
    status: "stopped",
    summary: "Sleep 5 seconds",
    session_id: sessionId,
  };
}

function buildAbortedResult(sessionId: string) {
  return {
    type: "result",
    subtype: "error_during_execution",
    errors: ["Request was aborted."],
    session_id: sessionId,
  };
}

function buildRejectedToolResult(sessionId: string) {
  return {
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_slow",
          is_error: true,
          content: "The user doesn't want to proceed with this tool use.",
        },
      ],
    },
    uuid: "rejected-tool-result-1",
    session_id: sessionId,
  };
}

async function startInterruptedToolTurn(sessionId: string): Promise<{
  session: AgentSession;
  query: () => ScriptedQuery | null;
  observed: AgentStreamEvent[];
  canceledIndex: number;
  unsubscribe: () => void;
}> {
  let query: ScriptedQuery | null = null;
  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    query = createScriptedQuery({
      prompt,
      sessionId,
      async handlePrompt({ promptRecord, query: scripted }) {
        if (promptRecord.text !== "run the slow tool") {
          return;
        }
        scripted.emit({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "toolu_slow", name: "Bash", input: { command: "sleep 5" } },
            ],
          },
          session_id: sessionId,
        });
      },
    });
    return query;
  });

  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  }).createSession({ provider: "claude", cwd: process.cwd() });

  const observed: AgentStreamEvent[] = [];
  const unsubscribe = session.subscribe((event) => {
    observed.push(event);
  });

  const turn = streamSession(session, "run the slow tool");
  await turn.next();
  await waitFor(() => query?.prompts.length === 1);
  await waitForInitRouted(() => query);

  await session.interrupt();
  await collectUntilTerminal(turn);

  const canceledIndex = observed.findIndex((event) => event.type === "turn_canceled");
  expect(canceledIndex).toBeGreaterThanOrEqual(0);

  return { session, query: () => query, observed, canceledIndex, unsubscribe };
}

/**
 * Claude keeps reporting on the request it was told to kill: the notification for the tool it just
 * stopped, the aborted result, then the tool rejection. None of that is new work, so none of it may
 * put the agent back into a running turn.
 */
test("trailing output from an interrupted request does not start a turn", async () => {
  const sessionId = "interrupt-window-session";
  const { session, query, observed, canceledIndex, unsubscribe } =
    await startInterruptedToolTurn(sessionId);

  query()?.emit(buildStoppedTaskNotification(sessionId));
  query()?.emit(buildAbortedResult(sessionId));
  query()?.emit(buildRejectedToolResult(sessionId));

  // Frames are translated in order, so the rejection landing proves the two before it were read.
  await waitFor(() =>
    observed.some(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.callId === "toolu_slow" &&
        event.item.status === "failed",
    ),
  );
  unsubscribe();

  expect(
    observed.slice(canceledIndex + 1).filter((event) => event.type === "turn_started"),
  ).toEqual([]);

  await session.close();
});

test("Claude can still wake into an autonomous turn once the interrupted request has settled", async () => {
  const sessionId = "interrupt-window-then-wake-session";
  const { session, query, observed, canceledIndex, unsubscribe } =
    await startInterruptedToolTurn(sessionId);

  query()?.emit(buildStoppedTaskNotification(sessionId));
  query()?.emit(buildAbortedResult(sessionId));
  query()?.emit(buildTurnInit(sessionId));
  query()?.emit({
    type: "assistant",
    message: { content: "AUTONOMOUS_WAKE_RESPONSE" },
    session_id: sessionId,
  });
  query()?.emit(buildSuccessResult(sessionId));

  await waitFor(() =>
    observed.slice(canceledIndex + 1).some((event) => event.type === "turn_completed"),
  );
  unsubscribe();

  const afterCancel = observed.slice(canceledIndex + 1);
  expect(afterCancel.filter((event) => event.type === "turn_started")).toHaveLength(1);
  expect(collectAssistantText(afterCancel)).toContain("AUTONOMOUS_WAKE_RESPONSE");

  await session.close();
});

/**
 * Claude reports a turn stopped before its prompt check as a `result` with
 * subtype `error_during_execution` and `num_turns: 0`. When the stop lands
 * after Claude dequeued the prompt but before it announced the turn, the
 * late `system/init` for that prompt opens an autonomous turn, and the
 * result must settle it as canceled — the user asked it to stop and nothing
 * failed — instead of failing it and leaving the agent in `error`.
 */
function buildPromptCheckStoppedResult(sessionId: string, numTurns = 0) {
  return {
    type: "result",
    subtype: "error_during_execution",
    errors: ["prompt_check: the turn was stopped before its prompt was checked"],
    num_turns: numTurns,
    is_error: true,
    usage: buildUsage(),
    total_cost_usd: 0,
    session_id: sessionId,
  };
}

function buildGenuineExecutionErrorResult(sessionId: string) {
  return {
    type: "result",
    subtype: "error_during_execution",
    errors: ["Something broke while the turn was running."],
    num_turns: 0,
    is_error: true,
    usage: buildUsage(),
    total_cost_usd: 0,
    session_id: sessionId,
  };
}

async function startPromptCheckStopTurn(sessionId: string): Promise<{
  session: AgentSession;
  query: () => ScriptedQuery | null;
  observed: AgentStreamEvent[];
  canceledIndex: number;
  unsubscribe: () => void;
}> {
  let query: ScriptedQuery | null = null;
  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    query = createScriptedQuery({
      prompt,
      sessionId,
      async handlePrompt({ promptRecord, query: scripted }) {
        if (promptRecord.text === "first prompt") {
          // Claude dequeued the prompt for its next turn but has not announced
          // the turn yet: no init, no assistant output. (In this harness the
          // session-start init already set mainTurnInFlight, so the interrupt
          // flag does not depend on this frame; it mirrors the dequeue so
          // the prompt can no longer be withdrawn.)
          scripted.emit(buildCommandLifecycle(promptRecord.uuid, "started"));
          return;
        }
        if (promptRecord.text === "follow-up") {
          scripted.emit({
            type: "assistant",
            message: { content: "FOLLOW_UP_RESPONSE" },
            session_id: sessionId,
          });
          scripted.emit(buildSuccessResult(sessionId));
        }
      },
    });
    return query;
  });

  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  }).createSession({ provider: "claude", cwd: process.cwd() });

  const observed: AgentStreamEvent[] = [];
  const unsubscribe = session.subscribe((event) => {
    observed.push(event);
  });

  const turn = streamSession(session, "first prompt");
  await turn.next();
  await waitFor(() => query?.prompts.length === 1);
  await waitForInitRouted(() => query);

  await session.interrupt();
  await collectUntilTerminal(turn);

  const canceledIndex = observed.findIndex((event) => event.type === "turn_canceled");
  expect(canceledIndex).toBeGreaterThanOrEqual(0);

  return { session, query: () => query, observed, canceledIndex, unsubscribe };
}

test("a prompt-check stop after interrupt settles as canceled, not failed", async () => {
  const sessionId = "prompt-check-stop-session";
  const { session, query, observed, canceledIndex, unsubscribe } =
    await startPromptCheckStopTurn(sessionId);

  query()?.emit(buildTurnInit(sessionId));
  query()?.emit(buildPromptCheckStoppedResult(sessionId));

  await waitFor(() =>
    observed
      .slice(canceledIndex + 1)
      .some((event) => event.type === "turn_failed" || event.type === "turn_canceled"),
  );
  unsubscribe();

  const afterCancel = observed.slice(canceledIndex + 1);
  // The late init opens one autonomous turn for the stopped prompt; its
  // prompt-check result cancels that turn instead of failing it.
  expect(afterCancel.filter((event) => event.type === "turn_started")).toHaveLength(1);
  expect(afterCancel.filter((event) => event.type === "turn_failed")).toEqual([]);
  expect(afterCancel.filter((event) => event.type === "turn_canceled")).toHaveLength(1);

  // The agent is idle again: the next prompt completes normally.
  const followUp = await collectUntilTerminal(streamSession(session, "follow-up"));
  expect(followUp).toContainEqual(expect.objectContaining({ type: "turn_completed" }));
  expect(collectAssistantText(followUp)).toContain("FOLLOW_UP_RESPONSE");

  await session.close();
});

test("a genuine autonomous turn failure after interrupt still fails", async () => {
  const sessionId = "prompt-check-stop-control-session";
  const { session, query, observed, canceledIndex, unsubscribe } =
    await startPromptCheckStopTurn(sessionId);

  query()?.emit(buildTurnInit(sessionId));
  query()?.emit(buildGenuineExecutionErrorResult(sessionId));

  await waitFor(() =>
    observed
      .slice(canceledIndex + 1)
      .some((event) => event.type === "turn_failed" || event.type === "turn_canceled"),
  );
  unsubscribe();

  const afterCancel = observed.slice(canceledIndex + 1);
  expect(afterCancel.filter((event) => event.type === "turn_started")).toHaveLength(1);
  expect(afterCancel.filter((event) => event.type === "turn_failed")).toHaveLength(1);
  expect(afterCancel.filter((event) => event.type === "turn_canceled")).toEqual([]);

  await session.close();
});

test("the prompt-check remap keys on the error text, not num_turns", async () => {
  const sessionId = "prompt-check-stop-num-turns-session";
  const { session, query, observed, canceledIndex, unsubscribe } =
    await startPromptCheckStopTurn(sessionId);

  query()?.emit(buildTurnInit(sessionId));
  query()?.emit(buildPromptCheckStoppedResult(sessionId, 2));

  await waitFor(() =>
    observed
      .slice(canceledIndex + 1)
      .some((event) => event.type === "turn_failed" || event.type === "turn_canceled"),
  );
  unsubscribe();

  const afterCancel = observed.slice(canceledIndex + 1);
  expect(afterCancel.filter((event) => event.type === "turn_started")).toHaveLength(1);
  expect(afterCancel.filter((event) => event.type === "turn_failed")).toEqual([]);
  expect(afterCancel.filter((event) => event.type === "turn_canceled")).toHaveLength(1);

  await session.close();
});

test("reuses the existing query after interrupt before starting the next prompt", async () => {
  const logger = createTestLogger();
  const queries: ScriptedQuery[] = [];

  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const scriptedQuery = createScriptedQuery({
      prompt,
      sessionId: "interrupt-reuse-query-session",
      async handlePrompt({ promptRecord, query }) {
        if (promptRecord.text !== "second prompt") {
          return;
        }
        query.emit({
          type: "assistant",
          message: { content: "SECOND_PROMPT_RESPONSE" },
          session_id: "interrupt-reuse-query-session",
        });
        query.emit(buildSuccessResult("interrupt-reuse-query-session"));
      },
    });
    queries.push(scriptedQuery);
    return scriptedQuery;
  });

  const client = new ClaudeAgentClient({
    logger,
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
  });

  const firstTurn = streamSession(session, "first prompt");
  await firstTurn.next();
  await waitFor(() => queries[0]?.prompts.length === 1);
  await waitForInitRouted(() => queries[0]);

  await session.interrupt();
  await collectUntilTerminal(firstTurn);

  const secondTurnEvents = await collectUntilTerminal(streamSession(session, "second prompt"));

  expect(queryFactory).toHaveBeenCalledTimes(1);
  expect(queries[0]?.prompts.map((prompt) => prompt.text)).toEqual([
    "first prompt",
    "second prompt",
  ]);
  expect(queries[0]?.interrupt).toHaveBeenCalledTimes(1);
  expect(queries[0]?.return).not.toHaveBeenCalled();
  expect(collectAssistantText(secondTurnEvents)).toContain("SECOND_PROMPT_RESPONSE");

  await session.close();
});

test("emits an assistant system notice when Claude changes session id mid-turn", async () => {
  const logger = createTestLogger();
  let queryRef: ScriptedQuery | null = null;

  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    queryRef = createScriptedQuery({
      prompt,
      sessionId: "claude-original-session",
      async handlePrompt({ promptRecord, query }) {
        if (promptRecord.text !== "trigger session switch") {
          return;
        }
        query.emit({
          type: "assistant",
          message: { content: "Claude kept working." },
          session_id: "claude-provider-switched-session",
        });
        query.emit(buildSuccessResult("claude-provider-switched-session"));
      },
    });
    return queryRef;
  });

  const client = new ClaudeAgentClient({
    logger,
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
  });

  const events = await collectUntilTerminal(streamSession(session, "trigger session switch"));
  const assistantMessages = events.flatMap((event) => {
    if (event.type !== "timeline" || event.item.type !== "assistant_message") {
      return [];
    }
    return [event.item.text];
  });

  expect(session.id).toBe("claude-provider-switched-session");
  expect(assistantMessages).toContain("Claude kept working.");
  expect(assistantMessages).toContain(
    "Claude switched to a new session: claude-original-session -> claude-provider-switched-session",
  );

  await session.close();
});

test("recovers when the query pump sees a single interrupt abort before the next prompt", async () => {
  const logger = createTestLogger();
  const output = createAsyncQueue<Record<string, unknown>>();
  const prompts: PromptRecord[] = [];
  let throwAbortOnNext = false;
  let queryRef: Pick<ScriptedQuery, "next"> | null = null;

  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const scriptedQuery = {
      next: vi.fn(async () => {
        if (throwAbortOnNext) {
          throwAbortOnNext = false;
          throw new Error("Request was aborted.");
        }
        return output.next();
      }),
      interrupt: vi.fn(async () => {
        throwAbortOnNext = true;
      }),
      return: vi.fn(async () => {
        output.end();
      }),
      setPermissionMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      supportedModels: vi.fn(async () => [{ value: "opus", displayName: "Opus" }]),
      supportedCommands: vi.fn(async () => []),
      rewindFiles: vi.fn(async () => ({ canRewind: true })),
      emit: (message: Record<string, unknown>) => {
        output.push(message);
      },
      end: () => {
        output.end();
      },
      prompts,
      [Symbol.asyncIterator]() {
        return this;
      },
    } satisfies ScriptedQuery;

    queryRef = scriptedQuery;
    scriptedQuery.emit(buildTurnInit("interrupt-abort-recovery-session"));

    void (async () => {
      for await (const promptMessage of prompt) {
        const record = promptMessage as Record<string, unknown>;
        const promptRecord = {
          text: extractPromptText(record),
          uuid: typeof record.uuid === "string" ? record.uuid : null,
        };
        prompts.push(promptRecord);

        if (promptRecord.text !== "second prompt") {
          continue;
        }

        output.push({
          type: "assistant",
          message: { content: "SECOND_PROMPT_RESPONSE" },
          session_id: "interrupt-abort-recovery-session",
        });
        output.push(buildSuccessResult("interrupt-abort-recovery-session"));
      }
    })();

    return scriptedQuery;
  });

  const client = new ClaudeAgentClient({
    logger,
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
  });

  const firstTurn = streamSession(session, "first prompt");
  await firstTurn.next();
  await waitForInitRouted(() => queryRef);
  await session.interrupt();
  await collectUntilTerminal(firstTurn);

  const secondTurnEvents = await collectUntilTerminal(streamSession(session, "second prompt"));

  expect(queryFactory).toHaveBeenCalledTimes(1);
  expect(prompts.map((prompt) => prompt.text)).toEqual(["first prompt", "second prompt"]);
  expect(collectAssistantText(secondTurnEvents)).toContain("SECOND_PROMPT_RESPONSE");
  expect(secondTurnEvents.some((event) => event.type === "turn_completed")).toBe(true);

  await session.close();
});

test("stale abort result after replacement start does not poison the new foreground turn", async () => {
  const logger = createTestLogger();
  let queryRef: ScriptedQuery | null = null;

  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    queryRef = createScriptedQuery({
      prompt,
      sessionId: "interrupt-stale-result-session",
    });
    return queryRef;
  });

  const client = new ClaudeAgentClient({
    logger,
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
  });

  const firstTurn = streamSession(session, "first prompt");
  const firstStarted = await firstTurn.next();
  await waitFor(() => queryRef?.prompts.length === 1);
  await waitForInitRouted(() => queryRef);

  await session.interrupt();
  const firstTurnEvents = [firstStarted.value!, ...(await collectUntilTerminal(firstTurn))];
  expect(firstTurnEvents.some((event) => event.type === "turn_canceled")).toBe(true);

  const observedSecondTurnEvents: AgentStreamEvent[] = [];
  const unsubscribe = session.subscribe((event) => {
    observedSecondTurnEvents.push(event);
  });

  const secondTurn = streamSession(session, "second prompt");
  const secondStarted = await secondTurn.next();
  await waitFor(() => queryRef?.prompts.length === 2);

  queryRef?.emit({
    type: "result",
    subtype: "error_during_execution",
    errors: ["Request was aborted."],
    session_id: "interrupt-stale-result-session",
  });
  queryRef?.emit({
    type: "assistant",
    message: { content: "SECOND_PROMPT_RESPONSE" },
    session_id: "interrupt-stale-result-session",
  });
  queryRef?.emit(buildSuccessResult("interrupt-stale-result-session"));

  const secondTurnEvents = [secondStarted.value!, ...(await collectUntilTerminal(secondTurn))];
  unsubscribe();

  expect(secondTurnEvents.some((event) => event.type === "turn_failed")).toBe(false);
  expect(secondTurnEvents.some((event) => event.type === "turn_canceled")).toBe(false);
  expect(secondTurnEvents.some((event) => event.type === "turn_completed")).toBe(true);
  expect(collectAssistantText(secondTurnEvents)).toContain("SECOND_PROMPT_RESPONSE");
  expect(observedSecondTurnEvents.filter((event) => event.type === "turn_started").length).toBe(1);
  expect(
    observedSecondTurnEvents.some(
      (event) => event.type === "turn_failed" || event.type === "turn_canceled",
    ),
  ).toBe(false);

  await session.close();
});

test("creates an autonomous live turn when Claude starts a turn without a foreground run", async () => {
  const logger = createTestLogger();
  let queryRef: ScriptedQuery | null = null;

  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    queryRef = createScriptedQuery({
      prompt,
      sessionId: "autonomous-live-session",
      async handlePrompt({ promptRecord, query }) {
        if (promptRecord.text !== "seed prompt") {
          return;
        }
        query.emit({
          type: "assistant",
          message: { content: "SEED_RESPONSE" },
          session_id: "autonomous-live-session",
        });
        query.emit(buildSuccessResult("autonomous-live-session"));
      },
    });
    return queryRef;
  });

  const client = new ClaudeAgentClient({
    logger,
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
  });

  await collectUntilTerminal(streamSession(session, "seed prompt"));

  const subscribedEvents = subscribeToEvents(session);
  queryRef?.emit(buildTurnInit("autonomous-live-session"));
  queryRef?.emit({
    type: "assistant",
    message: { content: "AUTONOMOUS_WAKE_RESPONSE" },
    session_id: "autonomous-live-session",
  });
  queryRef?.emit(buildSuccessResult("autonomous-live-session"));

  const started = await subscribedEvents.next();
  const timeline = await subscribedEvents.next();
  const completed = await subscribedEvents.next();

  expect(started.value).toMatchObject({ type: "turn_started", provider: "claude" });
  expect(timeline.value).toMatchObject({
    type: "timeline",
    provider: "claude",
    item: {
      type: "assistant_message",
      text: "AUTONOMOUS_WAKE_RESPONSE",
    },
  });
  expect(completed.value).toMatchObject({
    type: "turn_completed",
    provider: "claude",
  });

  subscribedEvents.close();
  await session.close();
});

test("steers an autonomous turn through its existing query without restarting it", async () => {
  const logger = createTestLogger();
  let queryRef: ScriptedQuery | null = null;

  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    queryRef = createScriptedQuery({
      prompt,
      sessionId: "autonomous-steer-session",
      async handlePrompt({ promptRecord, query }) {
        if (promptRecord.text === "seed prompt") {
          query.emit({
            type: "assistant",
            message: { content: "SEED_RESPONSE" },
            session_id: "autonomous-steer-session",
          });
          query.emit(buildSuccessResult("autonomous-steer-session"));
          return;
        }
        if (promptRecord.text === "steer prompt") {
          query.emit({
            type: "assistant",
            message: { content: "STEERED_RESPONSE" },
            session_id: "autonomous-steer-session",
          });
          query.emit(buildSuccessResult("autonomous-steer-session"));
        }
      },
    });
    return queryRef;
  });

  const session = await new ClaudeAgentClient({
    logger,
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  }).createSession({ provider: "claude", cwd: process.cwd() });

  await collectUntilTerminal(streamSession(session, "seed prompt"));
  const autonomousEvents = subscribeToEvents(session);
  queryRef?.emit(buildTurnInit("autonomous-steer-session"));
  queryRef?.emit({
    type: "assistant",
    message: { content: "AUTONOMOUS_RESPONSE" },
    session_id: "autonomous-steer-session",
  });
  const autonomousStart = await autonomousEvents.next();
  const autonomousTimeline = await autonomousEvents.next();
  const autonomousTurnId = autonomousStart.value?.turnId;
  expect(autonomousTurnId).toBeTruthy();

  const steer = await session.steerActiveTurn!("steer prompt", {
    expectedTurnId: autonomousTurnId!,
    clientMessageId: "steer-client",
  });
  const steeredTimeline = await autonomousEvents.next();
  const completion = await autonomousEvents.next();

  expect(steer).toEqual({
    status: "accepted",
    providerMessageId: queryRef?.prompts[1]?.uuid,
  });
  expect(queryFactory).toHaveBeenCalledTimes(1);
  expect(queryRef?.interrupt).not.toHaveBeenCalled();
  expect(queryRef?.prompts.map((prompt) => prompt.text)).toEqual(["seed prompt", "steer prompt"]);
  expect(autonomousTimeline.value).toMatchObject({ turnId: autonomousTurnId });
  expect(steeredTimeline.value).toMatchObject({
    type: "timeline",
    turnId: autonomousTurnId,
    item: { type: "assistant_message", text: "STEERED_RESPONSE" },
  });
  expect(completion.value).toMatchObject({ type: "turn_completed", turnId: autonomousTurnId });
  expect(
    [autonomousStart.value, autonomousTimeline.value, steeredTimeline.value, completion.value].map(
      (event) => event?.turnId,
    ),
  ).toEqual([autonomousTurnId, autonomousTurnId, autonomousTurnId, autonomousTurnId]);

  autonomousEvents.close();
  await session.close();
});

test("auto-completes an open autonomous turn when a foreground prompt starts", async () => {
  const logger = createTestLogger();
  let queryRef: ScriptedQuery | null = null;

  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    queryRef = createScriptedQuery({
      prompt,
      sessionId: "autonomous-handoff-session",
      async handlePrompt({ promptRecord, query }) {
        if (promptRecord.text === "seed prompt") {
          query.emit({
            type: "assistant",
            message: { content: "SEED_RESPONSE" },
            session_id: "autonomous-handoff-session",
          });
          query.emit(buildSuccessResult("autonomous-handoff-session"));
          return;
        }

        if (promptRecord.text === "foreground prompt") {
          query.emit({
            type: "assistant",
            message: { content: "FOREGROUND_RESPONSE" },
            session_id: "autonomous-handoff-session",
          });
          query.emit(buildSuccessResult("autonomous-handoff-session"));
        }
      },
    });
    return queryRef;
  });

  const client = new ClaudeAgentClient({
    logger,
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
  });

  await collectUntilTerminal(streamSession(session, "seed prompt"));

  const subscribedEvents = subscribeToEvents(session);
  queryRef?.emit(buildTurnInit("autonomous-handoff-session"));
  queryRef?.emit({
    type: "assistant",
    message: { content: "BACKGROUND_ONLY_RESPONSE" },
    session_id: "autonomous-handoff-session",
  });

  const autonomousStart = await subscribedEvents.next();
  const autonomousTimeline = await subscribedEvents.next();
  const foregroundEvents = await collectUntilTerminal(streamSession(session, "foreground prompt"));
  const autonomousComplete = await subscribedEvents.next();

  expect(autonomousStart.value).toMatchObject({
    type: "turn_started",
    provider: "claude",
  });
  expect(autonomousTimeline.value).toMatchObject({
    type: "timeline",
    provider: "claude",
    item: {
      type: "assistant_message",
      text: "BACKGROUND_ONLY_RESPONSE",
    },
  });
  expect(autonomousComplete.value).toMatchObject({
    type: "turn_completed",
    provider: "claude",
  });
  expect(foregroundEvents.some((event) => event.type === "turn_completed")).toBe(true);
  expect(collectAssistantText(foregroundEvents)).toContain("FOREGROUND_RESPONSE");
  expect(
    [autonomousStart.value, autonomousTimeline.value, autonomousComplete.value].some(
      (event) => event?.type === "turn_canceled",
    ),
  ).toBe(false);
  expect(queryFactory).toHaveBeenCalledTimes(1);
  expect(queryRef?.prompts.map((prompt) => prompt.text)).toEqual([
    "seed prompt",
    "foreground prompt",
  ]);

  subscribedEvents.close();
  await session.close();
});

test.each([
  [
    { type: "assistant", error: "authentication_failed", message: { content: "Denied" } },
    "authentication_failed",
  ],
  [{ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }, "rate_limit"],
  [{ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning" } }, undefined],
  [
    {
      type: "assistant",
      error: "rate_limit",
      parent_tool_use_id: "tool-1",
      message: { content: "Denied" },
    },
    undefined,
  ],
] as const)("scopes SDK error codes to the failed parent turn (%#)", async (frame, code) => {
  const id = "error-code-session";
  const { session, query, turn } = await startSteeredTurn(id);
  try {
    query()?.emit({ ...frame, session_id: id });
    query()?.emit(buildGenuineExecutionErrorResult(id));
    const terminal = (await collectUntilTerminal(turn)).at(-1);
    expect(terminal?.type).toBe("turn_failed");
    if (terminal?.type === "turn_failed") expect(terminal.code).toBe(code);
  } finally {
    await session.close();
  }
});

/**
 * A Claude Code process that is still booting. It accepts messages on stdin and takes none into the
 * conversation until `boot()`, and it drops one withdrawn before that.
 */
function createBootingClaudeCode(prompt: AsyncIterable<unknown>) {
  const sessionId = "booting-session";
  const output = createAsyncQueue<Record<string, unknown>>();
  const queued: PromptRecord[] = [];
  const conversation: string[] = [];
  let booted = false;
  let running: string | null = null;
  let finishBoot!: () => void;
  const initialized = new Promise<void>((resolve) => {
    finishBoot = resolve;
  });

  const takeNext = () => {
    if (!booted || running) return;
    const next = queued.shift();
    if (!next) return;
    running = next.uuid;
    conversation.push(next.text);
    output.push(buildCommandLifecycle(next.uuid, "started"));
    output.push(buildTurnInit(sessionId));
  };
  const endTurn = (result: Record<string, unknown>, state: string) => {
    if (!running) return;
    output.push(result);
    output.push(buildCommandLifecycle(running, state));
    running = null;
    takeNext();
  };

  void (async () => {
    for await (const message of prompt) {
      const record = message as Record<string, unknown>;
      queued.push({ text: extractPromptText(record), uuid: record.uuid as string });
      takeNext();
    }
  })();

  return {
    next: () => output.next(),
    initializationResult: async () => {
      await initialized;
      return {};
    },
    interrupt: async () => endTurn(buildAbortedResult(sessionId), "cancelled"),
    // The real CLI answers false here and still cancels the message.
    cancelAsyncMessage: async (uuid: string) => {
      const index = queued.findIndex((message) => message.uuid === uuid);
      if (index >= 0) queued.splice(index, 1);
      return false;
    },
    return: async () => output.end(),
    close: () => output.end(),
    setPermissionMode: async () => undefined,
    setModel: async () => undefined,
    supportedModels: async () => [{ value: "opus", displayName: "Opus" }],
    supportedCommands: async () => [],
    [Symbol.asyncIterator]() {
      return this;
    },
    conversation,
    boot() {
      booted = true;
      finishBoot();
      takeNext();
    },
    completeTurn: () => endTurn(buildSuccessResult(sessionId), "completed"),
    dropPrompt() {
      const next = queued.shift();
      if (next) output.push(buildCommandLifecycle(next.uuid, "cancelled"));
    },
  };
}

type BootingClaudeCode = ReturnType<typeof createBootingClaudeCode>;

/**
 * Paseo waits for Claude Code to initialize only when external MCP servers are configured.
 * Without them the prompt is written to stdin while Claude Code is still booting.
 */
const startups = {
  "prompt written to a booting Claude Code": {},
  "Paseo waiting for Claude Code to initialize": {
    mcpServers: { external: { type: "stdio" as const, command: "external-mcp" } },
  },
};

async function startBootingAgent(startup: keyof typeof startups) {
  let claude: BootingClaudeCode | null = null;
  queryFactory.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    claude = createBootingClaudeCode(prompt);
    return claude;
  });
  const logger = createTestLogger();
  const manager = new AgentManager({
    clients: {
      claude: new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      }),
    },
    logger,
    // Shorter than the boot below, as two seconds is shorter than a slow real one.
    rescueTimeouts: { interruptSessionMs: 10 },
  });
  const { id } = await manager.createAgent(
    { provider: "claude", cwd: process.cwd(), ...startups[startup] },
    undefined,
    { workspaceId: undefined },
  );

  const send = (text: string, activeTurnBehavior?: StartAgentRunOptions["activeTurnBehavior"]) =>
    startAgentRun(manager, id, text, logger, {
      replaceRunning: true,
      activeTurnBehavior,
      runOptions: { clientMessageId: `client-${text}` },
    });

  /** Lets every send get as far as it can without Claude Code. */
  const settleSends = async () => {
    await waitFor(() => claude !== null);
    await new Promise((resolve) => setTimeout(resolve, 100));
  };

  return {
    manager,
    id,
    send,
    claude: () => claude,
    settleSends,
    async boot() {
      await settleSends();
      claude?.boot();
    },
    async deliveredPrompts() {
      const { rows } = await manager.fetchTimeline(id, { limit: 0 });
      return rows.flatMap((row) => (row.item.type === "user_message" ? [row.item.text] : []));
    },
    close: () => manager.closeAgent(id),
  };
}

describe.each(Object.keys(startups) as Array<keyof typeof startups>)("%s", (startup) => {
  test.each([
    { followUp: "/compact", behavior: "steer" as const },
    { followUp: "BRAVO", behavior: "interrupt" as const },
  ])("$followUp sent with $behavior keeps the first prompt", async ({ followUp, behavior }) => {
    const agent = await startBootingAgent(startup);
    await agent.send("ALPHA", "steer");

    const second = agent.send(followUp, behavior);
    await agent.boot();
    await second;

    await waitFor(() => agent.claude()?.conversation.length === 2);
    expect(agent.claude()?.conversation).toEqual(["ALPHA", followUp]);
    expect(await agent.deliveredPrompts()).toEqual(["ALPHA", followUp]);
    await agent.close();
  });

  test("sends made during startup reach Claude in the order they were sent", async () => {
    const agent = await startBootingAgent(startup);
    await agent.send("ALPHA", "steer");

    const second = agent.send("/compact", "steer");
    const third = agent.send("CHARLIE", "steer");
    await agent.boot();
    await Promise.all([second, third]);

    // The steer joins the /compact turn, so Claude reads it once that turn ends.
    await waitFor(() => agent.claude()?.conversation.length === 2);
    agent.claude()?.completeTurn();
    await waitFor(() => agent.claude()?.conversation.length === 3);
    expect(agent.claude()?.conversation).toEqual(["ALPHA", "/compact", "CHARLIE"]);
    await agent.close();
  });

  test("Stop during startup discards the prompt", async () => {
    const agent = await startBootingAgent(startup);
    await agent.send("ALPHA", "steer");
    await waitFor(() => agent.claude() !== null);

    await agent.manager.cancelAgentRun(agent.id);
    await agent.boot();

    await waitFor(() => agent.manager.getAgent(agent.id)?.lifecycle === "idle");
    expect(agent.claude()?.conversation).toEqual([]);
    await agent.close();
  });

  test("Stop releases a send waiting on startup and still discards the first prompt", async () => {
    const agent = await startBootingAgent(startup);
    await agent.send("ALPHA", "steer");
    const second = agent.send("BRAVO", "interrupt");
    await agent.settleSends();

    await agent.manager.cancelAgentRun(agent.id);
    await agent.boot();
    await second;

    await waitFor(() => agent.claude()?.conversation.length === 1);
    expect(agent.claude()?.conversation).toEqual(["BRAVO"]);
    await agent.close();
  });
});

test("a prompt Claude drops without opening a turn does not hold later sends", async () => {
  const agent = await startBootingAgent("prompt written to a booting Claude Code");
  await agent.send("ALPHA", "steer");

  const second = agent.send("BRAVO", "interrupt");
  await agent.settleSends();
  agent.claude()?.dropPrompt();
  await second;
  await agent.boot();

  await waitFor(() => agent.claude()?.conversation.length === 1);
  expect(agent.claude()?.conversation).toEqual(["BRAVO"]);
  await agent.close();
});
