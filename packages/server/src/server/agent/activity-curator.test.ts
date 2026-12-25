import { describe, expect, it } from "vitest";
import { buildAgentForkContextAttachment, curateAgentActivity } from "./activity-curator.js";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import { formatAgentMessage, projectAgentMessages } from "./agent-messages/index.js";
import { AgentTimeline } from "./timeline/index.js";
import { createProviderImageMessageId } from "./providers/provider-image-output.js";

function toolCallItem(params: {
  callId: string;
  name: string;
  status?: "running" | "completed" | "failed" | "canceled";
  input?: unknown;
  output?: unknown;
  error?: unknown;
  metadata?: Record<string, unknown>;
  detail?: Extract<AgentTimelineItem, { type: "tool_call" }>["detail"];
}): Extract<AgentTimelineItem, { type: "tool_call" }> {
  const status = params.status ?? "completed";
  const detail = params.detail ?? {
    type: "unknown" as const,
    input: params.input ?? null,
    output: params.output ?? null,
  };
  return {
    type: "tool_call",
    callId: params.callId,
    name: params.name,
    status,
    detail,
    error: status === "failed" ? (params.error ?? { message: "failed" }) : null,
    metadata: params.metadata,
  };
}

function row(seq: number, item: AgentTimelineItem): AgentTimelineRow {
  return {
    seq,
    timestamp: `2026-06-28T00:00:${String(seq).padStart(2, "0")}.000Z`,
    item,
  };
}

/** Rows as the daemon hands them to a fork: projected by the timeline store. */
async function storeTimeline(items: readonly AgentTimelineItem[]) {
  const store = new AgentTimeline();
  const scope = { agentId: "agent-1" };
  await store.create(scope);
  await store.append(
    scope,
    items.map((item) => ({ item })),
  );
  return await store.fetch(scope, { limit: 0 });
}

function backgroundTaskItem(input: { status: "running" | "completed"; log: string }) {
  return toolCallItem({
    callId: "background-task",
    name: "Task",
    status: input.status,
    detail: {
      type: "sub_agent",
      subAgentType: "Explore",
      description: "Audit the migrations",
      log: input.log,
    },
  });
}

describe("curateAgentActivity", () => {
  it("omits error notifications unless requested", () => {
    const items: AgentTimelineItem[] = [
      { type: "notification", level: "error", message: "Retry." },
    ];
    expect(curateAgentActivity(items)).toBe("No activity to display.");
    expect(curateAgentActivity(items, { includeErrorNotifications: true })).toBe("[Error] Retry.");
  });

  it("keeps reasoning before the assistant text that followed it", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "reasoning", text: "Check the commands first." },
      { type: "assistant_message", text: "I will list the commands." },
      toolCallItem({
        callId: "shell-order",
        name: "Bash",
        detail: {
          type: "shell",
          command: "ls packages/cli/src/commands/agent/",
          output: "",
          exitCode: 0,
        },
      }),
    ];

    expect(curateAgentActivity(timeline)).toBe(
      "[Thought] Check the commands first.\nI will list the commands.\n[Shell] ls packages/cli/src/commands/agent/",
    );
  });

  it("preserves alternating text kinds, labels, and fragment concatenation", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "assistant_message", text: "First message." },
      { type: "reasoning", text: "First " },
      { type: "reasoning", text: "thought." },
      { type: "assistant_message", text: "Second " },
      { type: "assistant_message", text: "message." },
      { type: "reasoning", text: "Second thought." },
    ];

    expect(curateAgentActivity(timeline, { labelAssistantMessages: true })).toBe(
      "[Assistant] First message.\n[Thought] First thought.\n[Assistant] Second message.\n[Thought] Second thought.",
    );
    expect(curateAgentActivity(timeline, { maxItems: 2 })).toBe(
      "Second message.\n[Thought] Second thought.",
    );
  });

  it("renders delivered agent messages with their event, sender, and body", () => {
    const delivered = (source: Parameters<typeof formatAgentMessage>[0]["source"], text: string) =>
      projectAgentMessages({
        type: "user_message",
        text: formatAgentMessage({ id: `msg-${text.length}`, source, text }),
      })[0]!;
    const timeline: AgentTimelineItem[] = [
      delivered(
        { kind: "agent-message", agentId: "agt_lead", title: "CI lead" },
        "Take ownership.\nRead the handoff.",
      ),
      delivered(
        { kind: "agent-notification", agentId: "agt_child", event: "finished" },
        "Child is done.",
      ),
      delivered(
        {
          kind: "agent-notification",
          agentId: "agt_child",
          title: "Child",
          event: "permission-required",
        },
        "Child needs approval.",
      ),
      // A row an older daemon persisted with notification metadata.
      {
        type: "tool_call",
        callId: "legacy",
        name: "agent_message",
        status: "completed",
        error: null,
        agentMessage: { event: "errored", sender: { id: "agt_old" }, text: "Old failure." },
        detail: { type: "plain_text", text: "Old failure.", icon: "bot" },
      },
    ];

    expect(curateAgentActivity(timeline)).toBe(
      [
        "[Message received] CI lead",
        "Take ownership.\nRead the handoff.",
        "[Agent finished] agt_child",
        "Child is done.",
        "[Agent needs permission] Child",
        "Child needs approval.",
        "[Agent errored] agt_old",
        "Old failure.",
      ].join("\n"),
    );
  });

  it("renders user/assistant/reasoning entries", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "Hello" },
      { type: "assistant_message", text: "Hi" },
      { type: "reasoning", text: "Thinking" },
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain("[User] Hello");
    expect(result).toContain("Hi");
    expect(result).toContain("[Thought] Thinking");
  });

  it("uses detail enrichment for tool summaries", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "read-1",
        name: "read_file",
        detail: {
          type: "read",
          filePath: "src/index.ts",
          content: "console.log('hi')",
        },
      }),
      toolCallItem({
        callId: "shell-1",
        name: "shell",
        detail: {
          type: "shell",
          command: "npm test",
          output: "ok",
          exitCode: 0,
        },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain("[Read] src/index.ts");
    expect(result).toContain("[Shell] npm test");
  });

  it("renders terminal tool calls as one-line command summaries", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "terminal-1",
        name: "terminal",
        detail: {
          type: "plain_text",
          label: `skills/paseo-chat/bin/chat.sh post --room storage-revamp --body $'first line

second line'`,
          icon: "square_terminal",
        },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain(
      "[Terminal] skills/paseo-chat/bin/chat.sh post --room storage-revamp --body $'first line second line'",
    );
    expect(result).not.toContain("[Interacted with terminal]");
  });

  it("does not infer summary from raw input when detail is missing", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "shell-no-detail",
        name: "exec_command",
        status: "running",
        input: { command: "npm run lint" },
      }),
      toolCallItem({
        callId: "read-no-detail",
        name: "read_file",
        status: "running",
        input: { path: "src/index.ts" },
      }),
      toolCallItem({
        callId: "search-no-detail",
        name: "web_search",
        status: "running",
        input: { query: "zod union" },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain("[Exec command]");
    expect(result).toContain("[Read file]");
    expect(result).toContain("[Web search]");
    expect(result).not.toContain("npm run lint");
    expect(result).not.toContain("src/index.ts");
    expect(result).not.toContain("zod union");
  });

  it("names an MCP call by its server and tool, whatever the provider calls it", () => {
    const result = curateAgentActivity([
      {
        ...toolCallItem({
          callId: "mcp-1",
          name: "mcp_test_mcp_echo_ping",
          input: { message: "hello" },
        }),
        mcp: { server: "test_mcp", tool: "echo_ping" },
      },
    ]);

    expect(result).toBe('[test_mcp.echo_ping] {"message":"hello"}');
  });

  it("falls back to input json for likely external tools", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "mcp-1",
        name: "paseo__create_agent",
        input: { cwd: "/tmp/repo", initialPrompt: "do the thing" },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toBe('[paseo__create_agent] {"cwd":"/tmp/repo","initialPrompt":"do the thing"}');
  });

  it("summarizes a typed row by its detail when its name looks external", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "hermes-terminal",
        name: 'terminal: echo "whoami: $(whoami)" + 1 command',
        detail: { type: "shell", command: 'echo "whoami: $(whoami)" && uname -s' },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toBe('[Shell] echo "whoami: $(whoami)" && uname -s');
  });

  it("collapses repeated tool updates by callId", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "task-1",
        name: "Task",
        status: "running",
        detail: {
          type: "sub_agent",
          subAgentType: "Explore",
          description: "Investigate repository",
          log: "[Read] README.md",
        },
      }),
      toolCallItem({
        callId: "task-1",
        name: "Task",
        status: "running",
        detail: {
          type: "sub_agent",
          subAgentType: "Explore",
          description: "Investigate repository",
          log: "[Read] README.md\n[Bash] ls",
        },
      }),
    ];

    const result = curateAgentActivity(timeline);
    const lines = result.split("\n");

    expect(lines.filter((line) => line.startsWith("[Explore]"))).toEqual([
      "[Explore] Investigate repository",
    ]);
  });

  it("lists each sub-agent as its launch marker", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "assistant_message", text: "Before first child." },
      toolCallItem({
        callId: "child-1",
        name: "Sub-agent",
        detail: {
          type: "sub_agent",
          subAgentType: "Child one",
          description: "First investigation",
          log: "",
        },
      }),
      { type: "assistant_message", text: "Between children." },
      toolCallItem({
        callId: "child-2",
        name: "Sub-agent",
        detail: {
          type: "sub_agent",
          subAgentType: "Child two",
          description: "Second investigation",
          log: "",
        },
      }),
      { type: "assistant_message", text: "After second child." },
    ];

    const result = curateAgentActivity(timeline, { labelAssistantMessages: true });

    expect(result.split("\n")).toEqual([
      "[Assistant] Before first child.",
      "[Child one] First investigation",
      "[Assistant] Between children.",
      "[Child two] Second investigation",
      "[Assistant] After second child.",
    ]);
  });

  it("renders todo/error/compaction entries", () => {
    const timeline: AgentTimelineItem[] = [
      {
        type: "todo",
        items: [
          { text: "One", completed: false },
          { text: "Two", completed: true },
        ],
      },
      { type: "error", message: "boom" },
      { type: "compaction", status: "completed", trigger: "auto" },
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain("[Tasks]");
    expect(result).toContain("- [ ] One");
    expect(result).toContain("- [x] Two");
    expect(result).toContain("[Error] boom");
    expect(result).toContain("[Compacted]");
  });

  it("prints one [Compacted] marker per compaction instead of one per status", () => {
    // The log from #10046: a loading item when it starts, a completed one when it ends.
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "/compact" },
      { type: "compaction", status: "loading" },
      { type: "user_message", text: "Reply exactly: SECOND_AFTER" },
      { type: "compaction", status: "completed", trigger: "manual" },
      { type: "assistant_message", text: "SECOND_AFTER" },
    ];

    const result = curateAgentActivity(timeline);

    expect(result.split("\n").filter((line) => line === "[Compacted]")).toHaveLength(1);
    expect(result.split("\n")).toEqual([
      "[User] /compact",
      "[User] Reply exactly: SECOND_AFTER",
      "[Compacted]",
      "SECOND_AFTER",
    ]);
  });

  it("leaves out a compaction that never finished", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "/compact" },
      { type: "compaction", status: "loading" },
    ];

    expect(curateAgentActivity(timeline)).toBe("[User] /compact");
  });

  it("truncates to maxItems", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "Message 1" },
      { type: "user_message", text: "Message 2" },
      { type: "user_message", text: "Message 3" },
      { type: "user_message", text: "Message 4" },
    ];

    const result = curateAgentActivity(timeline, { maxItems: 2 });

    expect(result).not.toContain("Message 1");
    expect(result).not.toContain("Message 2");
    expect(result).toContain("Message 3");
    expect(result).toContain("Message 4");
  });

  it("returns a default message when timeline is empty", () => {
    expect(curateAgentActivity([])).toBe("No activity to display.");
  });

  it("builds fork context from user messages, assistant messages, and tool summaries", () => {
    const result = buildAgentForkContextAttachment({
      agentTitle: "Source Agent",
      cwd: "/repo",
      boundaryMessageId: "assistant-1",
      rows: [
        row(1, { type: "user_message", text: "Ship the thing", messageId: "user-1" }),
        row(2, { type: "reasoning", text: "private chain of thought" }),
        row(
          3,
          toolCallItem({
            callId: "read-1",
            name: "read_file",
            detail: {
              type: "read",
              filePath: "src/index.ts",
              content: "console.log('hi')",
            },
          }),
        ),
        row(
          4,
          toolCallItem({
            callId: "external-1",
            name: "paseo__create_agent",
            input: { initialPrompt: "do not include raw external tool input" },
          }),
        ),
        row(5, {
          type: "assistant_message",
          text: "Done.",
          messageId: "assistant-1",
        }),
        row(6, {
          type: "assistant_message",
          text: "Later answer.",
          messageId: "assistant-2",
        }),
      ],
    });

    expect(result.boundaryMessageId).toBe("assistant-1");
    expect(result.attachment).toMatchObject({
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
    });
    expect(result.attachment.text).toMatch(/^<chat-history-summary>\n/);
    expect(result.attachment.text).toMatch(/\n<\/chat-history-summary>$/);
    expect(result.attachment.text).toContain("Source agent: Source Agent");
    expect(result.attachment.text).toContain("Source directory: /repo");
    expect(result.attachment.text).toContain("[User] Ship the thing");
    expect(result.attachment.text).toContain("[Read] src/index.ts");
    expect(result.attachment.text).toContain("[paseo__create_agent]");
    expect(result.attachment.text).toContain("[Assistant] Done.");
    expect(result.attachment.text).not.toContain("private chain of thought");
    expect(result.attachment.text).not.toContain("do not include raw external tool input");
    expect(result.attachment.text).not.toContain("Later answer.");
  });

  it("does not cap fork context to the generic recent activity limit", () => {
    const messageRows = Array.from({ length: 25 }, (_, index) =>
      row(index + 1, {
        type: "user_message",
        text: `Message ${index + 1}`,
        messageId: `user-${index + 1}`,
      }),
    );
    const result = buildAgentForkContextAttachment({
      boundaryMessageId: "assistant-1",
      rows: [
        ...messageRows,
        row(26, {
          type: "assistant_message",
          text: "Done.",
          messageId: "assistant-1",
        }),
      ],
    });

    expect(result.itemCount).toBe(26);
    expect(result.attachment.text).toContain("[User] Message 1");
    expect(result.attachment.text).toContain("[User] Message 25");
    expect(result.attachment.text).toContain("[Assistant] Done.");
  });

  it("forks at a response that background work outlives, by message id", async () => {
    const { rows } = await storeTimeline([
      { type: "user_message", text: "Audit in the background", messageId: "user-1" },
      backgroundTaskItem({ status: "running", log: "scanning" }),
      { type: "assistant_message", text: "Audit started.", messageId: "assistant-1" },
      backgroundTaskItem({ status: "completed", log: "FINAL REPORT after the response" }),
      { type: "user_message", text: "Any findings?", messageId: "user-2" },
    ]);
    expect(rows[1]).toMatchObject({ seqStart: 2, seqEnd: 4 });

    const result = buildAgentForkContextAttachment({ boundaryMessageId: "assistant-1", rows });

    expect(result.itemCount).toBe(3);
    expect(result.boundaryMessageId).toBe("assistant-1");
    expect(result.attachment.text).toContain(
      "[User] Audit in the background\n[Explore] Audit the migrations\n[Assistant] Audit started.\n",
    );
    expect(result.attachment.text).not.toContain("FINAL REPORT");
    expect(result.attachment.text).not.toContain("Any findings?");
  });

  it("forks at a response that background work outlives, by timeline cursor", async () => {
    const { epoch, rows } = await storeTimeline([
      { type: "user_message", text: "Audit in the background", messageId: "user-1" },
      backgroundTaskItem({ status: "running", log: "scanning" }),
      { type: "assistant_message", text: "Audit started." },
      backgroundTaskItem({ status: "completed", log: "FINAL REPORT after the response" }),
      { type: "assistant_message", text: "The audit finished." },
    ]);

    const result = buildAgentForkContextAttachment({
      cursorBoundary: { timelineEpoch: epoch, cursor: { epoch, seq: 3 } },
      rows,
    });

    expect(result.boundaryCursor).toEqual({ epoch, seq: 3 });
    expect(result.itemCount).toBe(3);
    expect(result.attachment.text).toContain(
      "[User] Audit in the background\n[Explore] Audit the migrations\n[Assistant] Audit started.\n",
    );
    expect(result.attachment.text).not.toContain("FINAL REPORT");
    expect(result.attachment.text).not.toContain("The audit finished.");
  });

  it("forks from a checkpoint when a plugin card was updated after it", () => {
    const card = (seq: number, turns: number) =>
      row(seq, {
        type: "plugin",
        id: "memory-receipt",
        pluginId: "memorise",
        kind: "memory-receipt",
        version: 1,
        data: { turns },
      });
    const result = buildAgentForkContextAttachment({
      boundaryMessageId: "assistant-1",
      rows: [
        row(1, { type: "user_message", text: "First question", messageId: "user-1" }),
        card(2, 1),
        row(3, { type: "assistant_message", text: "First answer.", messageId: "assistant-1" }),
        row(4, { type: "user_message", text: "Second question", messageId: "user-2" }),
        row(5, { type: "assistant_message", text: "Second answer.", messageId: "assistant-2" }),
        card(6, 2),
      ],
    });

    expect(result.attachment.text).toContain("[User] First question");
    expect(result.attachment.text).toContain("[Assistant] First answer.");
    expect(result.attachment.text).not.toContain("Second question");
    expect(result.attachment.text).not.toContain("memory-receipt");
  });

  it("selects a synthetic assistant error by its timeline cursor", () => {
    const result = buildAgentForkContextAttachment({
      cursorBoundary: {
        timelineEpoch: "timeline-1",
        cursor: { epoch: "timeline-1", seq: 2 },
      },
      rows: [
        row(1, { type: "user_message", text: "Try the task", messageId: "user-1" }),
        row(2, { type: "assistant_message", text: "[System Error] provider failed" }),
        row(3, {
          type: "assistant_message",
          text: "This belongs to a later turn.",
          messageId: "assistant-2",
        }),
      ],
    });

    expect(result.boundaryCursor).toEqual({ epoch: "timeline-1", seq: 2 });
    expect(result.boundaryMessageId).toBeNull();
    expect(result.attachment.text).toContain("[System Error] provider failed");
    expect(result.attachment.text).not.toContain("This belongs to a later turn.");
  });

  it("recovers text at an image-limit failure without replaying screenshot paths or retries", async () => {
    const error =
      "[System Error] 400 Bad Request: Exceeded maximum number of images (50) allowed in the request.";
    const screenshot = `![Image](/tmp/paseo-attachments/${"a".repeat(64)}.png)`;
    const { epoch, rows } = await storeTimeline([
      { type: "user_message", text: "Check ![reference](./reference.png)" },
      toolCallItem({ callId: "capture", name: "screenshot" }),
      {
        type: "assistant_message",
        messageId: createProviderImageMessageId("capture"),
        text: `\n\n${screenshot}\n\n`,
      },
      { type: "assistant_message", text: "The dialog is open." },
      { type: "assistant_message", messageId: "observation", text: "The status light is green." },
      { type: "assistant_message", text: "[System Error] Unrelated error" },
      { type: "compaction", status: "completed" },
      { type: "assistant_message", text: error },
      { type: "user_message", text: "Continue" },
      { type: "assistant_message", text: error },
      { type: "assistant_message", messageId: "later", text: "After the checkpoint" },
    ]);

    const fork = buildAgentForkContextAttachment({
      cursorBoundary: { timelineEpoch: epoch, cursor: { epoch, seq: 10 } },
      rows,
    });
    expect(fork.boundaryCursor).toEqual({ epoch, seq: 10 });
    expect(fork.attachment.text).toContain("[User] Check ![reference](./reference.png)");
    expect(fork.attachment.text).toContain("[Assistant] The dialog is open.");
    expect(fork.attachment.text).toContain("[Assistant] The status light is green.");
    expect(fork.attachment.text).toContain("[System Error] Unrelated error");
    expect(fork.attachment.text).toContain("[User] Continue");
    expect(fork.attachment.text).not.toContain("paseo-attachments");
    expect(fork.attachment.text).not.toContain(error);
    expect(fork.attachment.text).not.toContain("After the checkpoint");
    const earlier = buildAgentForkContextAttachment({ rows, boundaryMessageId: "observation" });
    expect(earlier.attachment.text).toContain(screenshot);
  });

  it("keeps later screenshots and quoted errors when a failure was merged into an image row", () => {
    const error = "[System Error] Exceeded maximum number of images (20) allowed in the request.";
    const before = `![Before](file:///tmp/paseo-attachments/${"1".repeat(64)}.png)`;
    const after = `![After](file:///tmp/paseo-attachments/${"2".repeat(64)}.png)`;
    const { attachment } = buildAgentForkContextAttachment({
      rows: [
        row(1, { type: "user_message", text: "Check the dialog" }),
        row(2, {
          type: "assistant_message",
          messageId: createProviderImageMessageId("old"),
          text: `\n\n${before}\n\n`,
        }),
        row(3, { type: "assistant_message", text: error }),
        row(4, { type: "user_message", text: "Take another screenshot" }),
        row(5, {
          type: "assistant_message",
          messageId: createProviderImageMessageId("new"),
          text: after,
        }),
        row(6, { type: "assistant_message", messageId: "quoted", text: error }),
        row(7, { type: "user_message", text: error }),
      ],
    });
    expect(attachment.text).not.toContain(before);
    expect(attachment.text).toContain(after);
    expect(attachment.text).toContain(`[Assistant] ${error}\n[User] ${error}`);
  });

  it("forks at trailing reasoning without an assistant message", () => {
    const result = buildAgentForkContextAttachment({
      cursorBoundary: { timelineEpoch: "e", cursor: { epoch: "e", seq: 2 } },
      rows: [
        row(1, { type: "user_message", text: "First prompt" }),
        row(2, { type: "reasoning", text: "thinking" }),
        row(3, { type: "user_message", text: "Next prompt" }),
      ],
    });
    expect(result.attachment.text).toContain("First prompt");
    expect(result.attachment.text).not.toContain("Next prompt");
    expect(result.boundaryCursor).toEqual({ epoch: "e", seq: 2 });
  });

  it("rejects a cursor from a previous timeline epoch", () => {
    expect(() =>
      buildAgentForkContextAttachment({
        cursorBoundary: {
          timelineEpoch: "timeline-2",
          cursor: { epoch: "timeline-1", seq: 2 },
        },
        rows: [row(2, { type: "assistant_message", text: "Stale result." })],
      }),
    ).toThrow("Selected timeline position is no longer available.");
  });

  it("rejects missing assistant boundaries instead of silently using the wrong context", () => {
    expect(() =>
      buildAgentForkContextAttachment({
        boundaryMessageId: "missing",
        rows: [row(1, { type: "assistant_message", text: "Done.", messageId: "assistant-1" })],
      }),
    ).toThrow("Selected assistant message is no longer available.");
  });
});

it("bounds fork history to 100,000 characters while preserving the newest messages", () => {
  const result = buildAgentForkContextAttachment({
    rows: [
      row(1, { type: "user_message", text: "old-message " + "x".repeat(1_100_000) }),
      row(2, { type: "assistant_message", messageId: "checkpoint", text: "Latest answer." }),
      row(3, { type: "user_message", text: "Beyond the selected checkpoint." }),
    ],
    boundaryMessageId: "checkpoint",
  });
  expect(result.attachment.text.length).toBeLessThanOrEqual(100_000);
  expect(result.attachment.text).toContain("[Earlier chat history omitted]");
  expect(result.attachment.text).toContain("[Assistant] Latest answer.");
  expect(result.attachment.text).not.toContain("old-message");
  expect(result.attachment.text).not.toContain("Beyond the selected checkpoint.");
  expect(result.attachment.text).toMatch(/^<chat-history-summary>\n/);
  expect(result.attachment.text).toMatch(/\n<\/chat-history-summary>$/);
});

it("bounds one oversized fork message and metadata without losing its beginning and end", () => {
  const result = buildAgentForkContextAttachment({
    rows: [
      row(1, {
        type: "assistant_message",
        text: "Beginning. " + "x".repeat(1_100_000) + " The end.",
      }),
    ],
    agentTitle: "T".repeat(200_000),
    cwd: "/" + "p".repeat(200_000),
  });
  expect(result.attachment.text.length).toBe(100_000);
  expect(result.attachment.text).toContain("[Assistant] Beginning.");
  expect(result.attachment.text).toContain("[Message truncated]");
  expect(result.attachment.text).toContain("The end.");
  expect(result.attachment.text).toMatch(/\n<\/chat-history-summary>$/);
});

it("preserves every message in fork history below the character budget", () => {
  const text = "Complete conversation " + "x".repeat(90_000);
  const result = buildAgentForkContextAttachment({
    rows: [row(1, { type: "user_message", text })],
  });
  expect(result.attachment.text).toBe(
    `<chat-history-summary>\nChat history from a previous Paseo agent.\n\n[User] ${text}\n</chat-history-summary>`,
  );
});
