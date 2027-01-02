import { describe, expect, test } from "vitest";
import { ZodError } from "zod";
import { CodexNotificationSchema, parseCodexNotification } from "./codex-app-server-agent.js";

interface NotificationCase {
  label: string;
  method: string;
  params: unknown;
}

const VALID_NOTIFICATION_CASES: NotificationCase[] = [
  {
    label: "thread/started",
    method: "thread/started",
    params: { thread: { id: "thread-1", extra: true }, ignored: 123 },
  },
  {
    label: "turn/started with threadId",
    method: "turn/started",
    params: { threadId: "thread-1", turn: { id: "turn-1", status: "in_progress" } },
  },
  {
    label: "turn/started without threadId",
    method: "turn/started",
    params: { turn: { id: "turn-2" } },
  },
  {
    label: "turn/completed with error message",
    method: "turn/completed",
    params: {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "failed", error: { message: "boom", code: 500 } },
    },
  },
  {
    label: "turn/completed with null error",
    method: "turn/completed",
    params: { turn: { status: "completed", error: null } },
  },
  {
    label: "turn/completed with error object missing message",
    method: "turn/completed",
    params: { turn: { status: "failed", error: { code: 429 } } },
  },
  {
    label: "error with details",
    method: "error",
    params: {
      threadId: "thread-1",
      willRetry: true,
      error: { message: "rate limited", additionalDetails: "retry in 5s" },
    },
  },
  {
    label: "error with null details",
    method: "error",
    params: {
      willRetry: false,
      error: { message: "fatal", additionalDetails: null },
    },
  },
  {
    label: "warning with threadId",
    method: "warning",
    params: { threadId: "thread-1", message: "context nearly full" },
  },
  {
    label: "warning with null threadId",
    method: "warning",
    params: { threadId: null, message: "deprecated model" },
  },
  {
    label: "turn/plan/updated",
    method: "turn/plan/updated",
    params: {
      threadId: "thread-1",
      plan: [
        { step: "Inspect files", status: "completed", extra: 1 },
        { step: "Patch parser" },
        { status: "pending" },
        {},
      ],
    },
  },
  {
    label: "turn/diff/updated",
    method: "turn/diff/updated",
    params: { threadId: "thread-1", diff: "--- a/x\n+++ b/x\n" },
  },
  {
    label: "thread/tokenUsage/updated",
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "thread-1",
      tokenUsage: { total: { inputTokens: 100, outputTokens: 20 } },
    },
  },
  {
    label: "thread/tokenUsage/updated with undefined value",
    method: "thread/tokenUsage/updated",
    params: { tokenUsage: undefined },
  },
  {
    label: "thread/compacted",
    method: "thread/compacted",
    params: { threadId: "thread-1", turnId: "turn-9" },
  },
  {
    label: "thread/compacted without turnId",
    method: "thread/compacted",
    params: { threadId: "thread-1" },
  },
  {
    label: "item/agentMessage/delta",
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", itemId: "item-1", delta: "Hello" },
  },
  {
    label: "item/agentMessage/delta without threadId",
    method: "item/agentMessage/delta",
    params: { itemId: "item-1", delta: " world" },
  },
  {
    label: "item/reasoning/summaryTextDelta",
    method: "item/reasoning/summaryTextDelta",
    params: { threadId: "thread-1", itemId: "reason-1", delta: "Thinking..." },
  },
  {
    label: "item/completed",
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "item-1", type: "agentMessage", text: "Done", extra: { nested: true } },
    },
  },
  {
    label: "item/started",
    method: "item/started",
    params: {
      item: { type: "commandExecution", processId: "proc-1" },
    },
  },
  {
    label: "codex/event/item_started",
    method: "codex/event/item_started",
    params: {
      thread_id: "thread-snake",
      turn_id: "turn-snake",
      msg: {
        type: "item_started",
        item: { id: "item-2", type: "commandExecution", command: "ls" },
      },
    },
  },
  {
    label: "codex/event/item_completed with msg-level ids",
    method: "codex/event/item_completed",
    params: {
      msg: {
        threadId: "thread-msg",
        turnId: "turn-msg",
        type: "item_completed",
        item: { id: "item-2", type: "commandExecution", status: "completed" },
      },
    },
  },
  {
    label: "codex/event/exec_command_begin",
    method: "codex/event/exec_command_begin",
    params: {
      threadId: "thread-1",
      msg: {
        type: "exec_command_begin",
        call_id: "call-1",
        command: ["git", "status"],
        cwd: "/repo",
      },
    },
  },
  {
    label: "codex/event/exec_command_end snake_case",
    method: "codex/event/exec_command_end",
    params: {
      msg: {
        thread_id: "thread-1",
        type: "exec_command_end",
        call_id: "call-1",
        command: "ls",
        cwd: "/repo",
        aggregated_output: "out\n",
        exit_code: 0,
        success: true,
        stderr: "",
      },
    },
  },
  {
    label: "codex/event/exec_command_end camelCase fallbacks",
    method: "codex/event/exec_command_end",
    params: {
      msg: {
        type: "exec_command_end",
        aggregated_output: null,
        aggregatedOutput: "camel out",
        exit_code: null,
        exitCode: 2,
      },
    },
  },
  {
    label: "codex/event/exec_command_end formatted_output/stdout fallback",
    method: "codex/event/exec_command_end",
    params: {
      msg: {
        type: "exec_command_end",
        stdout: "raw stdout",
      },
    },
  },
  {
    label: "codex/event/exec_command_output_delta with chunk",
    method: "codex/event/exec_command_output_delta",
    params: {
      threadId: "thread-1",
      msg: {
        type: "exec_command_output_delta",
        call_id: "call-1",
        stream: "stdout",
        chunk: "line 1\n",
      },
    },
  },
  {
    label: "codex/event/exec_command_output_delta with delta fallback",
    method: "codex/event/exec_command_output_delta",
    params: {
      msg: {
        thread_id: "thread-2",
        type: "exec_command_output_delta",
        delta: "line 2\n",
      },
    },
  },
  {
    label: "codex/event/terminal_interaction numeric process_id",
    method: "codex/event/terminal_interaction",
    params: {
      threadId: "thread-1",
      msg: {
        type: "terminal_interaction",
        call_id: "call-1",
        process_id: 4242,
        stdin: "y\n",
      },
    },
  },
  {
    label: "codex/event/terminal_interaction string process_id",
    method: "codex/event/terminal_interaction",
    params: {
      msg: {
        type: "terminal_interaction",
        process_id: "proc-9",
      },
    },
  },
  {
    label: "item/commandExecution/terminalInteraction numeric processId",
    method: "item/commandExecution/terminalInteraction",
    params: {
      threadId: "thread-1",
      itemId: "item-9",
      processId: 9001,
      stdin: "exit\n",
    },
  },
  {
    label: "item/commandExecution/terminalInteraction string processId",
    method: "item/commandExecution/terminalInteraction",
    params: {
      itemId: "item-9",
      processId: "pty-1",
    },
  },
  {
    label: "codex/event/patch_apply_begin",
    method: "codex/event/patch_apply_begin",
    params: {
      threadId: "thread-1",
      msg: {
        type: "patch_apply_begin",
        call_id: "patch-1",
        changes: { "a.ts": { kind: "update" } },
      },
    },
  },
  {
    label: "codex/event/patch_apply_end",
    method: "codex/event/patch_apply_end",
    params: {
      msg: {
        threadId: "thread-1",
        type: "patch_apply_end",
        call_id: "patch-1",
        changes: { "a.ts": { kind: "update" } },
        stdout: "applied",
        stderr: "",
        success: true,
      },
    },
  },
  {
    label: "item/fileChange/outputDelta with delta",
    method: "item/fileChange/outputDelta",
    params: { threadId: "thread-1", itemId: "fc-1", delta: "+line" },
  },
  {
    label: "item/fileChange/outputDelta with chunk fallback",
    method: "item/fileChange/outputDelta",
    params: { itemId: "fc-2", chunk: "-line" },
  },
  {
    label: "codex/event/turn_diff with unified_diff",
    method: "codex/event/turn_diff",
    params: {
      threadId: "thread-1",
      msg: { type: "turn_diff", unified_diff: "@@ -1 +1 @@" },
    },
  },
  {
    label: "codex/event/turn_diff with diff fallback and empty fallback",
    method: "codex/event/turn_diff",
    params: {
      msg: { type: "turn_diff" },
    },
  },
  {
    label: "codex/event/turn_aborted",
    method: "codex/event/turn_aborted",
    params: {
      thread_id: "thread-1",
      msg: { type: "turn_aborted", reason: "user_cancelled" },
    },
  },
  {
    label: "codex/event/task_complete",
    method: "codex/event/task_complete",
    params: {
      msg: { thread_id: "thread-1", type: "task_complete" },
    },
  },
  {
    label: "codex/event/thread_rolled_back snake_case",
    method: "codex/event/thread_rolled_back",
    params: {
      threadId: "thread-1",
      msg: { type: "thread_rolled_back", num_turns: 3 },
    },
  },
  {
    label: "codex/event/thread_rolled_back camelCase and zero default",
    method: "codex/event/thread_rolled_back",
    params: {
      msg: { type: "thread_rolled_back", numTurns: 0 },
    },
  },
  {
    label: "account/rateLimits/updated",
    method: "account/rateLimits/updated",
    params: { rateLimits: { primary: { usedPercent: 25 } }, extra: "ok" },
  },
  {
    label: "unknown method",
    method: "custom/unknown/event",
    params: { arbitrary: [1, 2, 3] },
  },
];

const MALFORMED_NOTIFICATION_CASES: NotificationCase[] = [
  { label: "thread/started null params", method: "thread/started", params: null },
  { label: "thread/started array params", method: "thread/started", params: [] },
  { label: "thread/started numeric id", method: "thread/started", params: { thread: { id: 1 } } },
  { label: "turn/started missing turn", method: "turn/started", params: { threadId: "t1" } },
  {
    label: "turn/completed invalid error",
    method: "turn/completed",
    params: { turn: { status: "failed", error: { message: 123 } } },
  },
  {
    label: "error non-boolean willRetry",
    method: "error",
    params: { willRetry: "yes", error: { message: "err" } },
  },
  { label: "warning numeric message", method: "warning", params: { message: 42 } },
  {
    label: "turn/plan/updated invalid plan entry",
    method: "turn/plan/updated",
    params: { plan: [{ step: 123 }] },
  },
  { label: "turn/diff/updated missing diff", method: "turn/diff/updated", params: {} },
  {
    label: "thread/tokenUsage/updated missing tokenUsage key",
    method: "thread/tokenUsage/updated",
    params: { threadId: "t1" },
  },
  { label: "thread/compacted missing threadId", method: "thread/compacted", params: {} },
  {
    label: "item/agentMessage/delta non-string delta",
    method: "item/agentMessage/delta",
    params: { itemId: "i1", delta: 123 },
  },
  {
    label: "item/reasoning/summaryTextDelta bad threadId",
    method: "item/reasoning/summaryTextDelta",
    params: { itemId: "i1", delta: "ok", threadId: 5 },
  },
  {
    label: "item/completed non-object item",
    method: "item/completed",
    params: { item: "nope" },
  },
  {
    label: "item/started numeric item.id",
    method: "item/started",
    params: { item: { id: 99 } },
  },
  {
    label: "codex/event/item_started wrong msg.type",
    method: "codex/event/item_started",
    params: { msg: { type: "other", item: {} } },
  },
  {
    label: "codex/event/item_completed invalid item",
    method: "codex/event/item_completed",
    params: { msg: { type: "item_completed", item: null } },
  },
  {
    label: "codex/event/exec_command_begin wrong msg.type",
    method: "codex/event/exec_command_begin",
    params: { msg: { type: "exec_command_end" } },
  },
  {
    label: "codex/event/exec_command_end NaN exit_code",
    method: "codex/event/exec_command_end",
    params: { msg: { type: "exec_command_end", exit_code: Number.NaN } },
  },
  {
    label: "codex/event/exec_command_end Infinity exitCode",
    method: "codex/event/exec_command_end",
    params: { msg: { type: "exec_command_end", exitCode: Number.POSITIVE_INFINITY } },
  },
  {
    label: "codex/event/exec_command_output_delta bad chunk",
    method: "codex/event/exec_command_output_delta",
    params: { msg: { type: "exec_command_output_delta", chunk: 123 } },
  },
  {
    label: "codex/event/terminal_interaction NaN process_id",
    method: "codex/event/terminal_interaction",
    params: { msg: { type: "terminal_interaction", process_id: Number.NaN } },
  },
  {
    label: "item/commandExecution/terminalInteraction boolean processId",
    method: "item/commandExecution/terminalInteraction",
    params: { processId: true },
  },
  {
    label: "codex/event/patch_apply_begin numeric call_id",
    method: "codex/event/patch_apply_begin",
    params: { msg: { type: "patch_apply_begin", call_id: 1 } },
  },
  {
    label: "codex/event/patch_apply_end non-boolean success",
    method: "codex/event/patch_apply_end",
    params: { msg: { type: "patch_apply_end", success: "true" } },
  },
  {
    label: "item/fileChange/outputDelta missing itemId",
    method: "item/fileChange/outputDelta",
    params: { delta: "x" },
  },
  {
    label: "codex/event/turn_diff numeric diff",
    method: "codex/event/turn_diff",
    params: { msg: { type: "turn_diff", diff: 7 } },
  },
  {
    label: "codex/event/turn_aborted numeric reason",
    method: "codex/event/turn_aborted",
    params: { msg: { type: "turn_aborted", reason: 7 } },
  },
  {
    label: "codex/event/task_complete bad threadId",
    method: "codex/event/task_complete",
    params: { threadId: 7, msg: { type: "task_complete" } },
  },
  {
    label: "codex/event/thread_rolled_back negative num_turns",
    method: "codex/event/thread_rolled_back",
    params: { msg: { type: "thread_rolled_back", num_turns: -1 } },
  },
  {
    label: "codex/event/thread_rolled_back float numTurns",
    method: "codex/event/thread_rolled_back",
    params: { msg: { type: "thread_rolled_back", numTurns: 1.5 } },
  },
  {
    label: "account/rateLimits/updated missing rateLimits key",
    method: "account/rateLimits/updated",
    params: {},
  },
];

describe("parseCodexNotification", () => {
  test.each(VALID_NOTIFICATION_CASES)(
    "matches CodexNotificationSchema.parse for valid $label",
    ({ method, params }) => {
      const expected = CodexNotificationSchema.parse({ method, params });
      const actual = parseCodexNotification(method, params);
      expect(actual).toEqual(expected);
    },
  );

  test.each(MALFORMED_NOTIFICATION_CASES)(
    "matches CodexNotificationSchema.parse for malformed $label",
    ({ method, params }) => {
      const expected = CodexNotificationSchema.parse({ method, params });
      const actual = parseCodexNotification(method, params);
      expect(actual).toEqual(expected);
      expect(actual.kind).toBe("invalid_payload");
    },
  );

  test("throws ZodError for non-string method identically to CodexNotificationSchema.parse", () => {
    expect(() => parseCodexNotification(123 as unknown as string, {})).toThrow(ZodError);
  });
});
