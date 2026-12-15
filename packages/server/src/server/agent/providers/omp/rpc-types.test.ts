import { describe, expect, test } from "vitest";

import {
  OmpLatePromptRejectionSchema,
  OmpRuntimeEventSchema,
  parseOmpRuntimeEvent,
  type OmpRuntimeEvent,
} from "./rpc-types.js";

function parseOmpRuntimeEventZodReference(message: unknown): OmpRuntimeEvent | null {
  const rejection = OmpLatePromptRejectionSchema.safeParse(message);
  if (rejection.success) {
    return {
      type: "prompt_result",
      id: rejection.data.id,
      agentInvoked: false,
      status: "error",
      error: { message: rejection.data.error },
    };
  }
  const event = OmpRuntimeEventSchema.safeParse(message);
  return event.success ? event.data : null;
}

const VALID_RUNTIME_EVENTS: ReadonlyArray<{ label: string; frame: unknown }> = [
  { label: "agent_start", frame: { type: "agent_start", extra: 1 } },
  { label: "turn_start", frame: { type: "turn_start", turnIndex: 2 } },
  {
    label: "message_start (user string)",
    frame: { type: "message_start", message: { role: "user", content: "hello", ts: 1 } },
  },
  {
    label: "message_start (user array text+image)",
    frame: {
      type: "message_start",
      message: {
        role: "user",
        content: [
          { type: "text", text: "see image", extra: true },
          { type: "image", data: "YWJj", mimeType: "image/png", width: 10 },
        ],
      },
    },
  },
  {
    label: "message_start (developer)",
    frame: { type: "message_start", message: { role: "developer", content: "rule reminder" } },
  },
  {
    label: "message_start (custom)",
    frame: { type: "message_start", message: { role: "custom", content: "custom note" } },
  },
  {
    label: "message_end (assistant full)",
    frame: {
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hmm", sig: "abc" },
          { type: "text", text: "answer" },
          {
            type: "toolCall",
            id: "tc-1",
            name: "read",
            arguments: { path: "a.ts" },
            intent: "Read file",
          },
        ],
        provider: "anthropic",
        model: "claude",
        responseId: "resp-1",
        responseModel: "claude-4",
        errorMessage: null,
        stopReason: "toolUse",
        usage: { input: 10 },
      },
    },
  },
  {
    label: "message_end (toolResult)",
    frame: {
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "read",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        details: { lines: 12 },
      },
    },
  },
  {
    label: "message_end (bashExecution)",
    frame: {
      type: "message_end",
      message: {
        role: "bashExecution",
        command: "ls",
        output: "a.ts\n",
        exitCode: 0,
        cancelled: false,
        timestamp: 1700000000,
      },
    },
  },
  {
    label: "message_end (bashExecution null exitCode)",
    frame: {
      type: "message_end",
      message: {
        role: "bashExecution",
        command: "sleep 10",
        exitCode: null,
        timestamp: 1700000001,
      },
    },
  },
  {
    label: "message_end (pythonExecution)",
    frame: { type: "message_end", message: { role: "pythonExecution", code: "1+1" } },
  },
  {
    label: "message_end (hookMessage)",
    frame: { type: "message_end", message: { role: "hookMessage", name: "pre" } },
  },
  {
    label: "message_end (branchSummary)",
    frame: { type: "message_end", message: { role: "branchSummary", summary: "s" } },
  },
  {
    label: "message_end (compactionSummary)",
    frame: { type: "message_end", message: { role: "compactionSummary", summary: "c" } },
  },
  {
    label: "message_end (fileMention)",
    frame: { type: "message_end", message: { role: "fileMention", path: "README.md" } },
  },
  {
    label: "message_update (text_delta)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello", seq: 1 },
    },
  },
  {
    label: "message_update (thinking_delta)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan" },
    },
  },
  {
    label: "message_update (toolcall_delta)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"a":1}' },
      message: { role: "assistant", content: [] },
    },
  },
  {
    label: "message_update (start/done/error/boundaries)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "start" },
    },
  },
  {
    label: "message_update (text_start)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    },
  },
  {
    label: "message_update (text_end)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "text_end", contentIndex: 0 },
    },
  },
  {
    label: "message_update (thinking_start)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    },
  },
  {
    label: "message_update (thinking_end)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", contentIndex: 0 },
    },
  },
  {
    label: "message_update (toolcall_start)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_start", contentIndex: 1 },
    },
  },
  {
    label: "message_update (toolcall_end)",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_end", contentIndex: 1 },
    },
  },
  {
    label: "message_update (done)",
    frame: { type: "message_update", assistantMessageEvent: { type: "done", reason: "stop" } },
  },
  {
    label: "message_update (error)",
    frame: { type: "message_update", assistantMessageEvent: { type: "error", reason: "aborted" } },
  },
  {
    label: "tool_execution_start",
    frame: {
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "echo hi" },
      intent: "Run echo",
    },
  },
  {
    label: "tool_execution_update",
    frame: {
      type: "tool_execution_update",
      toolCallId: "tc-1",
      toolName: "bash",
      partialResult: { stdout: "hi\n" },
    },
  },
  {
    label: "tool_execution_end",
    frame: {
      type: "tool_execution_end",
      toolCallId: "tc-1",
      toolName: "bash",
      result: { stdout: "hi\n", exitCode: 0 },
      isError: false,
    },
  },
  { label: "compaction_start", frame: { type: "compaction_start", reason: "manual" } },
  {
    label: "compaction_end",
    frame: { type: "compaction_end", reason: "manual", aborted: false },
  },
  {
    label: "agent_end",
    frame: {
      type: "agent_end",
      messages: [{ role: "user", content: "hi" }],
      isTerminal: true,
      awaitingAsyncWork: false,
    },
  },
  {
    label: "extension_ui_request",
    frame: {
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "Pick one",
      message: "Choose",
      options: ["a", "b"],
      optionDetails: [{ id: "a" }],
      statusKey: "k",
      statusText: "v",
      placeholder: "p",
      url: "https://example.com",
      launchUrl: "https://example.com/launch",
      instructions: "click",
      html: "<form></form>",
      targetId: "ui-0",
    },
  },
  { label: "command_output", frame: { type: "command_output", text: "out" } },
  {
    label: "prompt_result",
    frame: {
      type: "prompt_result",
      id: "req-1",
      agentInvoked: true,
      status: "ok",
      error: { message: "warn", code: 1 },
    },
  },
  {
    label: "process_exit",
    frame: { type: "process_exit", error: "exited 1", stopTimedOut: true },
  },
  {
    label: "subagent_lifecycle",
    frame: {
      type: "subagent_lifecycle",
      payload: {
        id: "sa-1",
        agent: "explore",
        agentSource: "builtin",
        description: "desc",
        status: "started",
        sessionFile: "/tmp/s.jsonl",
        parentToolCallId: "tc-0",
        index: 0,
        detached: false,
      },
    },
  },
  {
    label: "subagent_progress",
    frame: {
      type: "subagent_progress",
      payload: {
        index: 1,
        agent: "explore",
        task: "find files",
        progress: {
          id: "sa-1",
          status: "running",
          description: "searching",
          currentTool: { name: "grep" },
          recentTools: ["read"],
          recentOutput: ["line1"],
          resolvedModel: "claude",
        },
        detached: true,
      },
    },
  },
  {
    label: "subagent_event",
    frame: {
      type: "subagent_event",
      payload: {
        id: "sa-1",
        event: {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "sub" },
        },
      },
    },
  },
  {
    label: "todo_reminder",
    frame: {
      type: "todo_reminder",
      todos: [
        { content: "task 1", status: "in_progress" },
        { content: "task 2", status: "blocked", blocker: "waiting" },
      ],
    },
  },
  {
    label: "notice",
    frame: { type: "notice", level: "warning", message: "low quota", source: "anthropic" },
  },
  {
    label: "goal_updated (with goal + state)",
    frame: {
      type: "goal_updated",
      goal: {
        id: "g-1",
        objective: "Ship",
        status: "active",
        tokenBudget: 1000,
        tokensUsed: 100,
        timeUsedSeconds: 5.5,
        createdAt: "2026-01-01",
        updatedAt: "2026-01-02",
      },
      state: { enabled: true, mode: "active", reason: "user", goal: { id: "g-1" } },
    },
  },
  { label: "goal_updated (null goal)", frame: { type: "goal_updated", goal: null } },
  {
    label: "auto_retry_start",
    frame: {
      type: "auto_retry_start",
      attempt: 0,
      maxAttempts: 3,
      delayMs: 500,
      errorMessage: "429",
      errorId: 42,
    },
  },
  {
    label: "auto_retry_end",
    frame: {
      type: "auto_retry_end",
      success: true,
      attempt: 1,
      finalError: "none",
      recoveredErrors: ["429"],
    },
  },
  {
    label: "retry_fallback_applied",
    frame: { type: "retry_fallback_applied", from: "m1", to: "m2", role: "primary" },
  },
  {
    label: "retry_fallback_succeeded",
    frame: { type: "retry_fallback_succeeded", model: "m2", role: "primary" },
  },
  {
    label: "auto_compaction_start",
    frame: { type: "auto_compaction_start", reason: "threshold", action: "compact" },
  },
  {
    label: "auto_compaction_end",
    frame: {
      type: "auto_compaction_end",
      action: "compact",
      result: { tokensBefore: 5000 },
      aborted: false,
      willRetry: false,
      errorMessage: "none",
      skipped: false,
    },
  },
  {
    label: "available_commands_update",
    frame: {
      type: "available_commands_update",
      commands: [
        { name: "plan", description: "Plan work", source: "builtin", input: { hint: "<topic>" } },
        { name: "clear", input: null },
      ],
    },
  },
  {
    label: "host_tool_call",
    frame: {
      type: "host_tool_call",
      id: "ht-1",
      toolCallId: "tc-1",
      toolName: "custom_tool",
      arguments: { x: 1 },
    },
  },
  {
    label: "host_tool_cancel",
    frame: { type: "host_tool_cancel", id: "ht-2", targetId: "ht-1" },
  },
  {
    label: "host_tool_update",
    frame: {
      type: "host_tool_update",
      id: "ht-1",
      partialResult: { content: [{ type: "text", text: "working" }], isError: false },
    },
  },
  { label: "model_changed", frame: { type: "model_changed", model: "gpt-5" } },
  {
    label: "thinking_level_changed",
    frame: { type: "thinking_level_changed", thinkingLevel: "high", configured: "auto" },
  },
  {
    label: "late prompt rejection response",
    frame: {
      type: "response",
      command: "prompt",
      id: "req-9",
      success: false,
      error: "No API key",
    },
  },
];

const MALFORMED_FRAMES: ReadonlyArray<{ label: string; frame: unknown }> = [
  { label: "null", frame: null },
  { label: "undefined", frame: undefined },
  { label: "primitive string", frame: "message_update" },
  { label: "array", frame: [{ type: "agent_start" }] },
  { label: "missing type", frame: {} },
  { label: "non-string type", frame: { type: 123 } },
  { label: "unknown type", frame: { type: "not_a_real_event" } },
  {
    label: "response success=true",
    frame: { type: "response", command: "prompt", id: "req-1", success: true },
  },
  {
    label: "response wrong command",
    frame: { type: "response", command: "get_state", id: "req-1", success: false, error: "fail" },
  },
  {
    label: "response missing error",
    frame: { type: "response", command: "prompt", id: "req-1", success: false },
  },
  {
    label: "message_update missing assistantMessageEvent",
    frame: { type: "message_update" },
  },
  {
    label: "message_update invalid delta type",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: 42 },
    },
  },
  {
    label: "message_update NaN contentIndex",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: Number.NaN, delta: "a" },
    },
  },
  {
    label: "message_update Infinity contentIndex",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: Number.POSITIVE_INFINITY },
    },
  },
  {
    label: "message_update bad nested message",
    frame: {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "a" },
      message: { role: "unknown" },
    },
  },
  {
    label: "message_start bad user content",
    frame: {
      type: "message_start",
      message: { role: "user", content: [{ type: "image", data: "x" }] },
    },
  },
  {
    label: "message_end bad assistant content",
    frame: {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "toolCall", id: "1" }] },
    },
  },
  {
    label: "message_end bashExecution NaN timestamp",
    frame: {
      type: "message_end",
      message: { role: "bashExecution", command: "ls", timestamp: Number.NaN },
    },
  },
  {
    label: "tool_execution_start missing toolCallId",
    frame: { type: "tool_execution_start", toolName: "bash" },
  },
  {
    label: "tool_execution_update non-string toolName",
    frame: { type: "tool_execution_update", toolCallId: "1", toolName: null },
  },
  {
    label: "tool_execution_end bad isError",
    frame: { type: "tool_execution_end", toolCallId: "1", toolName: "bash", isError: "yes" },
  },
  {
    label: "agent_end non-array messages",
    frame: { type: "agent_end", messages: "bad" },
  },
  {
    label: "extension_ui_request non-string option",
    frame: { type: "extension_ui_request", id: "1", method: "select", options: ["ok", 2] },
  },
  {
    label: "prompt_result bad error",
    frame: { type: "prompt_result", error: { message: 123 } },
  },
  {
    label: "process_exit missing error",
    frame: { type: "process_exit", stopTimedOut: false },
  },
  {
    label: "subagent_lifecycle negative index",
    frame: {
      type: "subagent_lifecycle",
      payload: { id: "1", agent: "a", status: "started", index: -1 },
    },
  },
  {
    label: "subagent_lifecycle float index",
    frame: {
      type: "subagent_lifecycle",
      payload: { id: "1", agent: "a", status: "started", index: 1.5 },
    },
  },
  {
    label: "subagent_progress bad status",
    frame: {
      type: "subagent_progress",
      payload: { index: 0, agent: "a", task: "t", progress: { id: "1", status: "stuck" } },
    },
  },
  {
    label: "subagent_event non-session event",
    frame: {
      type: "subagent_event",
      payload: { id: "1", event: { type: "notice", level: "info", message: "nope" } },
    },
  },
  {
    label: "todo_reminder bad status",
    frame: { type: "todo_reminder", todos: [{ content: "x", status: "done" }] },
  },
  {
    label: "notice invalid level",
    frame: { type: "notice", level: "fatal", message: "boom" },
  },
  {
    label: "goal_updated non-finite tokenBudget",
    frame: { type: "goal_updated", goal: { tokenBudget: Number.POSITIVE_INFINITY } },
  },
  {
    label: "auto_retry_start zero maxAttempts",
    frame: {
      type: "auto_retry_start",
      attempt: 0,
      maxAttempts: 0,
      delayMs: 100,
      errorMessage: "err",
    },
  },
  {
    label: "auto_retry_start float errorId",
    frame: {
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 100,
      errorMessage: "err",
      errorId: 1.2,
    },
  },
  {
    label: "auto_retry_end negative attempt",
    frame: { type: "auto_retry_end", success: true, attempt: -1 },
  },
  {
    label: "retry_fallback_applied missing role",
    frame: { type: "retry_fallback_applied", from: "a", to: "b" },
  },
  {
    label: "retry_fallback_succeeded missing model",
    frame: { type: "retry_fallback_succeeded", role: "primary" },
  },
  {
    label: "auto_compaction_start missing action",
    frame: { type: "auto_compaction_start", reason: "threshold" },
  },
  {
    label: "auto_compaction_end missing willRetry",
    frame: { type: "auto_compaction_end", aborted: false },
  },
  {
    label: "available_commands_update bad input hint",
    frame: {
      type: "available_commands_update",
      commands: [{ name: "a", input: { hint: 123 } }],
    },
  },
  {
    label: "host_tool_call array arguments",
    frame: {
      type: "host_tool_call",
      id: "1",
      toolCallId: "2",
      toolName: "t",
      arguments: [],
    },
  },
  {
    label: "host_tool_cancel missing targetId",
    frame: { type: "host_tool_cancel", id: "1" },
  },
  {
    label: "host_tool_update bad content item",
    frame: {
      type: "host_tool_update",
      id: "1",
      partialResult: { content: [{ type: 1 }] },
    },
  },
  {
    label: "thinking_level_changed non-string configured",
    frame: { type: "thinking_level_changed", configured: 1 },
  },
];

describe("parseOmpRuntimeEvent parity with OmpRuntimeEventSchema", () => {
  test.each(VALID_RUNTIME_EVENTS)("valid frame: $label", ({ frame }) => {
    const fast = parseOmpRuntimeEvent(frame);
    const zod = parseOmpRuntimeEventZodReference(frame);
    expect(fast).not.toBeNull();
    expect(fast).toEqual(zod);
  });

  test.each(MALFORMED_FRAMES)("malformed frame: $label", ({ frame }) => {
    const fast = parseOmpRuntimeEvent(frame);
    const zod = parseOmpRuntimeEventZodReference(frame);
    expect(zod).toBeNull();
    expect(fast).toBeNull();
  });
});
