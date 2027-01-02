import type { SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryFactory } from "./query.js";

const LIMIT = "You've hit your session limit · resets 5:20pm (Asia/Singapore)";

interface ScriptedTurn {
  // An API error reply as Claude Code writes it: a synthetic assistant message with `error`.
  errorReply?: string;
  // Assistant text the model wrote before or after it.
  before?: string;
  after?: string;
  rateLimitRejected?: boolean;
  isError: boolean;
  subtype?:
    | "error_max_turns"
    | "error_during_execution"
    | "error_max_budget_usd"
    | "error_max_structured_output_retries";
  resultOverrides?: Partial<SDKResultSuccess> & { errors?: string[]; terminal_reason?: string };
  usage?: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
  };
}

function buildScriptedResult(turn: ScriptedTurn, index: number) {
  return {
    type: "result",
    subtype: turn.subtype ?? "success",
    session_id: "error-session",
    duration_ms: 1,
    duration_api_ms: 0,
    is_error: turn.isError,
    ...(turn.subtype ? { errors: ["Reached maximum number of turns (1)"] } : {}),
    num_turns: 1,
    result: turn.isError ? (turn.errorReply ?? "") : (turn.after ?? turn.errorReply ?? ""),
    stop_reason: "stop_sequence",
    total_cost_usd: turn.usage?.totalCostUsd ?? 0,
    usage: {
      input_tokens: turn.usage?.inputTokens ?? 0,
      output_tokens: turn.usage?.outputTokens ?? 0,
      cache_read_input_tokens: turn.usage?.cachedInputTokens ?? 0,
    },
    modelUsage: {},
    permission_denials: [],
    uuid: `result-${index}`,
    ...turn.resultOverrides,
  };
}

// A query dependency that speaks Claude Code's stream interface, one scripted turn per prompt.
function scriptedQuery(turns: ScriptedTurn[]): ClaudeQueryFactory {
  return ({ prompt }) => {
    let index = 0;
    const assistant = (id: string, text: string, error?: string) => ({
      type: "assistant",
      session_id: "error-session",
      parent_tool_use_id: null,
      uuid: id,
      message: {
        id,
        role: "assistant",
        model: error ? "<synthetic>" : "claude-opus-5-5",
        content: [{ type: "text", text }],
        stop_reason: "stop_sequence",
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      ...(error ? { error } : {}),
    });
    const messages = (async function* () {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      for await (const _message of prompt) {
        const turn = turns[index];
        index += 1;
        yield {
          type: "system",
          subtype: "init",
          session_id: "error-session",
          permissionMode: "default",
          model: "claude-opus-5-5",
        };
        if (turn.before) yield assistant(`before-${index}`, turn.before);
        if (turn.errorReply) yield assistant(`error-${index}`, turn.errorReply, "rate_limit");
        if (turn.after) yield assistant(`after-${index}`, turn.after);
        if (turn.rateLimitRejected) {
          yield {
            type: "rate_limit_event",
            session_id: "error-session",
            uuid: `rate-limit-${index}`,
            rate_limit_info: { status: "rejected" },
          };
        }
        yield buildScriptedResult(turn, index);
      }
    })();
    return Object.assign(messages, {
      close: () => {
        void messages.return();
      },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async () => undefined,
      supportedModels: async () => [],
      supportedCommands: async () => [],
    }) as ReturnType<ClaudeQueryFactory>;
  };
}

async function runTurns(turns: ScriptedTurn[]) {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: scriptedQuery(turns),
    resolveBinary: async () => process.execPath,
  });
  const session = await client.createSession({
    provider: "claude",
    cwd: process.cwd(),
  });
  try {
    const results = [];
    for (const [index] of turns.entries()) {
      results.push(await collectSessionTurnEvents(session, `turn ${index + 1}`));
    }
    return results;
  } finally {
    await session.close();
  }
}

function assistantTexts(events: Awaited<ReturnType<typeof runTurns>>[number]): string[] {
  return events.flatMap((event) =>
    event.type === "timeline" && event.item.type === "assistant_message" ? [event.item.text] : [],
  );
}

function terminal(events: Awaited<ReturnType<typeof runTurns>>[number]) {
  return events.find(
    (event) =>
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled",
  );
}

const ORDINARY_REPLY = "ORDINARY_FINAL_ASSISTANT_REPLY";
const UNCHECKED_WARNING =
  "Auto mode could not check some actions Claude tried, so they did not run: Bash. " +
  "To run them, try again or use another permission mode. [auto_mode_unchecked]";
const NOBODY_TO_ASK_WARNING =
  "Some actions needed approval and nobody could be asked, so they did not run: Bash. " +
  "To run them, use auto mode or add a specific allow rule. [auto_mode_unchecked]";
const uncheckedTurn = {
  after: ORDINARY_REPLY,
  isError: true,
  resultOverrides: {
    api_error_status: null,
    stop_reason: "end_turn",
    terminal_reason: "completed",
    num_turns: 2,
    result: ORDINARY_REPLY,
    errors: [UNCHECKED_WARNING],
    permission_denials: [
      {
        tool_name: "Bash",
        tool_use_id: "toolu_01",
        tool_input: { command: "pwd", description: "Print working directory" },
        auto_mode_unchecked: "no_verdict",
      },
    ],
  },
} satisfies ScriptedTurn;

test.each([
  {
    label: "auto mode classifier outage (no_verdict)",
    autoModeUnchecked: "no_verdict" as const,
    errors: [UNCHECKED_WARNING],
    expectedNotifications: [{ type: "notification", level: "warning", message: UNCHECKED_WARNING }],
  },
  {
    label: "headless approval refusal (nobody_to_ask)",
    autoModeUnchecked: "nobody_to_ask" as const,
    errors: [NOBODY_TO_ASK_WARNING],
    expectedNotifications: [
      { type: "notification", level: "warning", message: NOBODY_TO_ASK_WARNING },
    ],
  },
  {
    label: "unchecked denial without runtime errors array",
    autoModeUnchecked: "no_check_in_session" as const,
    errors: undefined,
    expectedNotifications: [],
  },
])(
  "an unchecked-only auto mode result ($label) completes with one copy of the assistant reply",
  async ({ autoModeUnchecked, errors, expectedNotifications }) => {
    const [events] = await runTurns([
      {
        ...uncheckedTurn,
        resultOverrides: {
          ...uncheckedTurn.resultOverrides,
          errors,
          permission_denials: [
            {
              ...uncheckedTurn.resultOverrides.permission_denials[0],
              auto_mode_unchecked: autoModeUnchecked,
            },
          ],
        },
      },
    ]);

    expect(terminal(events)).toMatchObject({ type: "turn_completed" });
    expect(events.filter((event) => event.type === "turn_failed")).toEqual([]);
    expect(assistantTexts(events)).toEqual([ORDINARY_REPLY]);
    expect(
      events.flatMap((event) =>
        event.type === "timeline" && event.item.type === "notification" ? [event.item] : [],
      ),
    ).toEqual(expectedNotifications);
  },
);

test.each([
  { reason: "an API error status", resultOverrides: { api_error_status: 429 } },
  {
    reason: "an unrelated error alongside the unchecked warning",
    resultOverrides: { errors: [UNCHECKED_WARNING, "API Error: 401 Unauthorized"] },
  },
  {
    reason: "a bare tag-only error string",
    resultOverrides: { errors: ["[auto_mode_unchecked]"] },
  },
  { reason: "no unchecked denial", resultOverrides: { permission_denials: [] } },
] satisfies { reason: string; resultOverrides: ScriptedTurn["resultOverrides"] }[])(
  "an error result with $reason still fails",
  async ({ resultOverrides }) => {
    const [events] = await runTurns([
      {
        ...uncheckedTurn,
        resultOverrides: { ...uncheckedTurn.resultOverrides, ...resultOverrides },
      },
    ]);

    expect(terminal(events)).toMatchObject({ type: "turn_failed" });
  },
);

test("a terminal rate-limit reply still fails alongside an unchecked denial", async () => {
  const [events] = await runTurns([
    {
      ...uncheckedTurn,
      after: undefined,
      errorReply: LIMIT,
      resultOverrides: { ...uncheckedTurn.resultOverrides, result: LIMIT },
    },
  ]);

  expect(terminal(events)).toMatchObject({ type: "turn_failed", error: LIMIT });
  expect(assistantTexts(events)).toEqual([]);
});

test("a rejected rate-limit event still fails alongside an unchecked denial", async () => {
  const [events] = await runTurns([
    {
      ...uncheckedTurn,
      rateLimitRejected: true,
    },
  ]);

  expect(terminal(events)).toMatchObject({ type: "turn_failed", code: "rate_limit" });
});

test("a turn Claude Code ends on an API error fails with the error, shown once", async () => {
  const [limited, overloaded, next] = await runTurns([
    { errorReply: LIMIT, isError: true },
    {
      before: "Checking the deploy doc.",
      errorReply: "API Error: 529 Overloaded",
      isError: true,
    },
    { after: "Done.", isError: false },
  ]);

  expect(terminal(limited)).toMatchObject({
    type: "turn_failed",
    error: LIMIT,
  });
  expect(assistantTexts(limited)).toEqual([]);

  expect(terminal(overloaded)).toMatchObject({
    type: "turn_failed",
    error: "API Error: 529 Overloaded",
  });
  expect(assistantTexts(overloaded)).toEqual(["Checking the deploy doc."]);

  // The session keeps working after a failed turn.
  expect(terminal(next)).toMatchObject({ type: "turn_completed" });
  expect(assistantTexts(next)).toEqual(["Done."]);
});

test("a failed turn retains its final token counts and cost", async () => {
  const usage = {
    inputTokens: 120,
    cachedInputTokens: 80,
    outputTokens: 30,
    totalCostUsd: 0.012,
  };
  const [failed] = await runTurns([
    { before: "Checking the deploy doc.", errorReply: LIMIT, isError: true, usage },
  ]);

  expect(failed).toContainEqual(
    expect.objectContaining({ type: "usage_updated", usage: expect.objectContaining(usage) }),
  );
  expect(terminal(failed)).toMatchObject({ type: "turn_failed", error: LIMIT });
  expect(assistantTexts(failed)).toEqual(["Checking the deploy doc."]);
});

test("an error reply the turn moves past is still shown", async () => {
  const [recovered, completed] = await runTurns([
    {
      errorReply: "API Error: 529 Overloaded",
      after: "Recovered.",
      isError: false,
    },
    { errorReply: LIMIT, isError: false },
  ]);

  expect(terminal(recovered)).toMatchObject({ type: "turn_completed" });
  expect(assistantTexts(recovered)).toEqual(["API Error: 529 Overloaded", "Recovered."]);

  expect(terminal(completed)).toMatchObject({ type: "turn_completed" });
  expect(assistantTexts(completed)).toEqual([LIMIT]);
});

test.each([
  "error_max_turns",
  "error_during_execution",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
] as const)("a %s result publishes final usage before failure", async (subtype) => {
  const usage = {
    inputTokens: 2,
    cachedInputTokens: 12577,
    outputTokens: 110,
    totalCostUsd: 0.00365537,
  };
  const [failed, next] = await runTurns([
    { before: "Running the command.", isError: true, subtype, usage },
    { after: "Done.", isError: false },
  ]);

  // Collection ends at the terminal event, so this also checks ordering.
  expect(failed).toContainEqual(
    expect.objectContaining({ type: "usage_updated", usage: expect.objectContaining(usage) }),
  );
  expect(terminal(failed)).toMatchObject({
    type: "turn_failed",
    error: "Reached maximum number of turns (1)",
  });
  expect(assistantTexts(failed)).toEqual(["Running the command."]);
  expect(terminal(next)).toMatchObject({ type: "turn_completed" });
  expect(assistantTexts(next)).toEqual(["Done."]);
});
