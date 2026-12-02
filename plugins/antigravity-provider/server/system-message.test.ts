import { describe, expect, it } from "vitest";
import { sanitizeAntigravityAssistantMessage } from "./system-message.js";

function streamMonotonically(chunks: readonly string[]): string[] {
  let raw = "";
  let emitted = "";
  const updates: string[] = [];
  for (const chunk of chunks) {
    raw += chunk;
    const next = sanitizeAntigravityAssistantMessage(raw, { streaming: true });
    expect(next.startsWith(emitted)).toBe(true);
    if (next !== emitted) {
      emitted = next;
      updates.push(emitted);
    }
  }
  const final = sanitizeAntigravityAssistantMessage(raw, { streaming: false });
  expect(final.startsWith(emitted)).toBe(true);
  if (final !== emitted) {
    updates.push(final);
  }
  return updates;
}

describe("sanitizeAntigravityAssistantMessage", () => {
  it("strips synthetic user + preamble + SYSTEM_MESSAGE tail while keeping the preceding status line", () => {
    const lead = "Syncing 8 verified products and triggering immediate delivery.";
    const leaked = [
      lead,
      "user",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "",
      "<SYSTEM_MESSAGE>",
      '[Message] timestamp=2026-11-25T00:25:15Z sender=session-1/task-624 priority=MESSAGE_PRIORITY_HIGH content=Task id "session-1/task-624" finished with result:',
      '{"stage": "negotiating", "id": "item-1"}',
      "",
      "Log: file:///tmp/session-1/tasks/task-624.log",
      "</SYSTEM_MESSAGE>",
    ].join("\n");

    expect(sanitizeAntigravityAssistantMessage(leaked)).toBe(lead);
  });

  it("strips space-indented user + SYSTEM_MESSAGE + hallucinated post-task commentary", () => {
    const lead = "Waiting for CI deployment to complete.";
    const leaked = [
      lead,
      " user",
      "<SYSTEM_MESSAGE>",
      '[Message] timestamp=2026-11-17T06:47:28Z sender=session-2/task-597 priority=MESSAGE_PRIORITY_HIGH content=Task id "session-2/task-597" finished with result:',
      "Command exited with code 0.",
      "</SYSTEM_MESSAGE>",
      "Awesome!! `task-597` finished with exit code 0! Let's check the next step.",
    ].join("\n");

    expect(sanitizeAntigravityAssistantMessage(leaked)).toBe(lead);
  });

  it("strips punctuation-abutted user boundary and unclosed truncated tails", () => {
    const leaked =
      "等待诊断查询返回。user\n" +
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n" +
      "<SYSTEM_MESSAGE>\n" +
      '[Message] timestamp=2026-11-21T08:33:16Z sender=session-3/task-817 priority=MESSAGE_PRIORITY_HIGH content={"rows": [';

    expect(sanitizeAntigravityAssistantMessage(leaked)).toBe("等待诊断查询返回。");
  });

  it("strips bare preamble envelopes, stray EOF closing braces, and whole-message leaks", () => {
    const withPrefix = [
      "Waiting for audit tasks to finish.",
      "",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-11-09T00:34:14Z sender=session-4/task-74 priority=MESSAGE_PRIORITY_HIGH content=ok",
      "</SYSTEM_MESSAGE>}",
    ].join("\n");
    expect(sanitizeAntigravityAssistantMessage(withPrefix)).toBe(
      "Waiting for audit tasks to finish.",
    );

    const wholeMessageLeak = [
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-10-27T15:58:24Z sender=session-5/task-861 priority=MESSAGE_PRIORITY_HIGH content=partial truncated output",
    ].join("\n");
    expect(sanitizeAntigravityAssistantMessage(wholeMessageLeak)).toBe("");
  });

  it("strips multiple consecutive bare SYSTEM_MESSAGE blocks while keeping surrounding prose", () => {
    const input = [
      "First verified conclusion.",
      "",
      "<SYSTEM_MESSAGE>",
      "Reminder: work efficiently. Issue independent searches in parallel.",
      "</SYSTEM_MESSAGE>",
      "",
      "<SYSTEM_MESSAGE>",
      "Stop hook blocked termination: verify tests first.",
      "</SYSTEM_MESSAGE>",
      "",
      "Second verified conclusion.",
    ].join("\n");

    expect(sanitizeAntigravityAssistantMessage(input)).toBe(
      "First verified conclusion.\n\nSecond verified conclusion.",
    );
  });

  it("preserves inline mentions, standalone preamble quotes, blockquotes, and fenced code blocks", () => {
    const inlineProse =
      "Root cause: the model emitted a leaked `<SYSTEM_MESSAGE>` block (`</SYSTEM_MESSAGE>`) inside PLANNER_RESPONSE. Normal replies mentioning <SYSTEM_MESSAGE> stay intact.";
    expect(sanitizeAntigravityAssistantMessage(inlineProse)).toBe(inlineProse);

    const standaloneQuote =
      "The marker starts with:\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\nEnd of quote.";
    expect(sanitizeAntigravityAssistantMessage(standaloneQuote)).toBe(standaloneQuote);

    const blockquote = [
      "Captured example:",
      "> user",
      "> The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "> <SYSTEM_MESSAGE>",
      "> [Message] timestamp=2026-11-25T00:25:15Z sender=abc/task-1 priority=MESSAGE_PRIORITY_HIGH content=ok",
      "> </SYSTEM_MESSAGE>",
    ].join("\n");
    expect(sanitizeAntigravityAssistantMessage(blockquote)).toBe(blockquote);

    const fenced = [
      "Captured raw wire format:",
      "```xml",
      "user",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-11-25T00:25:15Z sender=abc/task-1 priority=MESSAGE_PRIORITY_HIGH content=ok",
      "</SYSTEM_MESSAGE>",
      "```",
      "End of report.",
    ].join("\n");
    expect(sanitizeAntigravityAssistantMessage(fenced)).toBe(fenced);
  });

  it("maintains monotonic prefixes across arbitrary streaming chunks without leaking boundary prefixes", () => {
    const updates = streamMonotonically([
      "Checking status.",
      "\nus",
      "er\n",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      " It is provided by the system as important information to pay attention to.\n\n",
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T00:25:15Z sender=s/t priority=HIGH content=raw\n</SYSTEM_MESSAGE>",
    ]);
    expect(updates).toEqual(["Checking status."]);

    // False alarm: `user\n` followed by ordinary text releases cleanly when disconfirmed.
    const normalUpdates = streamMonotonically(["Hello.\n", "user\n", "Please check the logs."]);
    expect(normalUpdates).toEqual(["Hello.", "Hello.\nuser\nPlease check the logs."]);

    // False alarm ending right at stream end flushes when streaming finishes.
    const endFlushUpdates = streamMonotonically(["Checking ", "user"]);
    expect(endFlushUpdates).toEqual(["Checking", "Checking user"]);

    // Whole-message leak never emits even a partial prefix.
    const emptyUpdates = streamMonotonically([
      "The following is a ",
      "<SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n",
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T00:25:15Z sender=s/t priority=HIGH content=secret",
    ]);
    expect(emptyUpdates).toEqual([]);
  });

  it("streams middle bare envelope cleanly and reveals subsequent legitimate prose", () => {
    const updates = streamMonotonically([
      "First.\n\n",
      "<SYSTEM_MESSAGE>\n",
      "Reminder: work efficiently.\n",
      "</SYSTEM_MESSAGE>\n\n",
      "Second.",
    ]);
    expect(updates).toEqual(["First.", "First.\n\nSecond."]);
  });

  it("holds split [Message] headers across chunks without freezing subsequent legitimate prose", () => {
    const updates = streamMonotonically([
      "Lead.\n",
      "<SYSTEM_MESSAGE>\n[",
      "Mess",
      "age] time",
      "stamp=2026-11-25T00:25:15Z sen",
      "der=s/t pri",
      "ority=HIGH content=raw\n</SYSTEM_MESSAGE>\n\n",
      "Follow-up.",
    ]);
    expect(updates).toEqual(["Lead.", "Lead.\n\nFollow-up."]);

    const userHeaderUpdates = streamMonotonically([
      "Lead.\nuser\n",
      "<SYSTEM_MESSAGE>\n[",
      "Message] timestamp=2026-11-25T00:25:15Z sender=s/t priority=HIGH content=raw\n</SYSTEM_MESSAGE>",
    ]);
    expect(userHeaderUpdates).toEqual(["Lead."]);
  });

  it("strips bare envelopes that precede a trailing synthetic user boundary", () => {
    const input = [
      "First.",
      "",
      "<SYSTEM_MESSAGE>",
      "Reminder: work efficiently.",
      "</SYSTEM_MESSAGE>",
      "",
      "Second.",
      "user",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
      "",
      "<SYSTEM_MESSAGE>",
      "[Message] timestamp=2026-11-25T00:25:15Z sender=s/t priority=HIGH content=raw",
      "</SYSTEM_MESSAGE>",
    ].join("\n");

    expect(sanitizeAntigravityAssistantMessage(input)).toBe("First.\n\nSecond.");

    const streamed = streamMonotonically([
      "First.\n\n",
      "<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>\n\n",
      "Second.\n",
      "user\n",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n",
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T00:25:15Z sender=s/t priority=HIGH content=raw\n</SYSTEM_MESSAGE>",
    ]);
    expect(streamed).toEqual(["First.", "First.\n\nSecond."]);
  });
});
