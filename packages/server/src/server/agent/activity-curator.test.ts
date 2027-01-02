import { describe, expect, it } from "vitest";
import {
  buildAgentForkContextAttachment,
  createSettledActivityCounter,
  curateAgentActivity,
} from "./activity-curator.js";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import { formatAgentMessage, projectAgentMessages } from "./agent-messages/index.js";
import { formatSubscriptionNotificationBody } from "./agent-subscriptions/internal/notification.js";
import {
  AgentTimeline,
  TimelineHistoryChangedError,
  type TimelineWalkBackOptions,
} from "./timeline/index.js";
import { readAllTimelineRows } from "./timeline/testing.js";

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
async function storeTimeline(items: readonly AgentTimelineItem[], epoch = "timeline-1") {
  const store = new AgentTimeline();
  const scope = { agentId: "agent-1" };
  await store.create(scope, { epoch });
  await store.append(
    scope,
    items.map((item) => ({ item })),
  );
  return { store, scope, epoch };
}

/** Seed raw rows (bypassing append truncation when testing oversized rows) and return a walkBack reader. */
async function seededWalker(rows: readonly AgentTimelineRow[], epoch = "timeline-1") {
  const store = new AgentTimeline();
  const scope = { agentId: "agent-1" };
  await store.create(scope, { epoch, rows });
  return (options?: TimelineWalkBackOptions) => store.walkBack(scope, options);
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

describe("createSettledActivityCounter", () => {
  it("counts only the entries that older pages can no longer join", () => {
    const countSettled = createSettledActivityCounter();

    // A notice and the rest of a message: the message's start is still unread.
    expect(
      countSettled([
        { type: "notification", level: "info", message: "note" },
        { type: "assistant_message", text: "lo", messageId: "msg_1" },
        { type: "user_message", text: "next" },
      ]),
    ).toBe(1);
    expect(countSettled([{ type: "assistant_message", text: "Hel", messageId: "msg_1" }])).toBe(2);
    // Nothing older can join a prompt, so everything read so far is settled.
    expect(countSettled([{ type: "user_message", text: "hi" }])).toBe(4);
  });

  it("settles entries at once when no older row can join them", () => {
    const countSettled = createSettledActivityCounter();

    expect(countSettled([{ type: "notification", level: "error", message: "boom" }])).toBe(1);
    expect(countSettled([{ type: "error", message: "failed" }])).toBe(2);
  });
});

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

  it("builds fork context from user messages, assistant messages, and tool summaries", async () => {
    const result = await buildAgentForkContextAttachment({
      agentTitle: "Source Agent",
      cwd: "/repo",
      boundaryMessageId: "assistant-1",
      walkBack: await seededWalker([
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
      ]),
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

  it("keeps worker IDs out of fork history while keeping titles and completion text", async () => {
    const delivered = (source: Parameters<typeof formatAgentMessage>[0]["source"], text: string) =>
      projectAgentMessages({
        type: "user_message",
        text: formatAgentMessage({ id: `msg-${text.length}`, source, text }),
      })[0]!;
    const subscribeCall = toolCallItem({
      callId: "subscribe-1",
      name: "mcp__paseo__subscribe_agent",
      input: { agentId: "agt_worker_c" },
    });
    const titledNotice = delivered(
      { kind: "agent-notification", agentId: "agt_worker_c", title: "Worker C", event: "finished" },
      "Audit finished.",
    );
    const untitledNotice = delivered(
      { kind: "agent-notification", agentId: "agt_worker_c", event: "finished" },
      "Untitled worker finished.",
    );
    const titledPeer = delivered(
      { kind: "agent-message", agentId: "agt_worker_c", title: "Worker C" },
      "Peer note.",
    );
    const untitledPeer = delivered({ kind: "agent-message", agentId: "agt_worker_c" }, "Ping.");
    const result = await buildAgentForkContextAttachment({
      agentTitle: "Source Agent",
      boundaryMessageId: "assistant-1",
      walkBack: await seededWalker([
        row(1, subscribeCall),
        row(2, titledNotice),
        row(3, untitledNotice),
        row(4, titledPeer),
        row(5, untitledPeer),
        row(6, {
          type: "assistant_message",
          text: "Worker C is done.",
          messageId: "assistant-1",
        }),
      ]),
    });

    const text = result.attachment.text;
    expect(text).not.toContain("agt_worker_c");
    expect(text).toContain("[Subscribe to agent]");
    expect(text).toContain("[Agent finished] another agent");
    expect(text).not.toContain("[Agent finished] Worker C");
    expect(text).toContain("Audit finished.");
    expect(text).toContain("Untitled worker finished.");
    expect(text).toContain("[Message received] Worker C");
    expect(text).toContain("Peer note.");
    expect(text).toContain("[Message received] another agent");
    expect(text).toContain("Ping.");
    expect(text).toContain("[Assistant] Worker C is done.");
  });

  it("leaves worker IDs in live activity so a reader can still address them", () => {
    const delivered = (source: Parameters<typeof formatAgentMessage>[0]["source"], text: string) =>
      projectAgentMessages({
        type: "user_message",
        text: formatAgentMessage({ id: `msg-${text.length}`, source, text }),
      })[0]!;
    const result = curateAgentActivity([
      toolCallItem({
        callId: "subscribe-1",
        name: "mcp__paseo__subscribe_agent",
        input: { agentId: "agt_worker_c" },
      }),
      delivered(
        { kind: "agent-notification", agentId: "agt_worker_c", event: "finished" },
        "Untitled worker finished.",
      ),
      delivered({ kind: "agent-message", agentId: "agt_worker_c" }, "Peer note."),
    ]);

    expect(result).toContain("[Subscribe to agent]");
    expect(result).toContain("agt_worker_c");
    expect(result).toContain("[Agent finished] agt_worker_c");
    expect(result).toContain("[Message received] agt_worker_c");
    expect(result).toContain("Peer note.");
  });

  it("redacts the worker ID from the daemon's own notification bodies in fork history", async () => {
    const delivered = (source: Parameters<typeof formatAgentMessage>[0]["source"], text: string) =>
      projectAgentMessages({
        type: "user_message",
        text: formatAgentMessage({ id: `msg-${text.length}`, source, text }),
      })[0]!;
    const finishedNotice = formatSubscriptionNotificationBody({
      targetAgentId: "agt_worker_c",
      title: "Worker C",
      reason: "finished",
      lastAssistantMessage: "Worker C is done.",
    });
    const permissionNotice = formatSubscriptionNotificationBody({
      targetAgentId: "agt_worker_c",
      title: "Worker C",
      reason: "needs permission",
      lastAssistantMessage: null,
      permissionRequest: { id: "perm-1", provider: "codex", name: "run", kind: "tool" },
    });
    const result = await buildAgentForkContextAttachment({
      agentTitle: "Source Agent",
      boundaryMessageId: "assistant-1",
      walkBack: await seededWalker([
        row(
          1,
          delivered(
            {
              kind: "agent-notification",
              agentId: "agt_worker_c",
              title: "Worker C",
              event: "finished",
            },
            finishedNotice,
          ),
        ),
        row(
          2,
          delivered(
            {
              kind: "agent-notification",
              agentId: "agt_worker_c",
              title: "Worker C",
              event: "permission-required",
            },
            permissionNotice,
          ),
        ),
        row(3, { type: "assistant_message", text: "Worker C is done.", messageId: "assistant-1" }),
      ]),
    });

    const text = result.attachment.text;
    expect(finishedNotice).toContain("Agent agt_worker_c (Worker C) finished.");
    expect(permissionNotice).toContain('"agentId": "agt_worker_c"');
    expect(text).not.toContain("agt_worker_c");
    expect(text).toContain("Agent another agent (Worker C) finished.");
    expect(text).toContain("Worker C is done.");
  });

  it("does not cap fork context to the generic recent activity limit", async () => {
    const messageRows = Array.from({ length: 25 }, (_, index) =>
      row(index + 1, {
        type: "user_message",
        text: `Message ${index + 1}`,
        messageId: `user-${index + 1}`,
      }),
    );
    const result = await buildAgentForkContextAttachment({
      boundaryMessageId: "assistant-1",
      walkBack: await seededWalker([
        ...messageRows,
        row(26, {
          type: "assistant_message",
          text: "Done.",
          messageId: "assistant-1",
        }),
      ]),
    });

    expect(result.itemCount).toBe(26);
    expect(result.attachment.text).toContain("[User] Message 1");
    expect(result.attachment.text).toContain("[User] Message 25");
    expect(result.attachment.text).toContain("[Assistant] Done.");
  });

  it("forks at a response that background work outlives, by message id", async () => {
    const { store, scope } = await storeTimeline([
      { type: "user_message", text: "Audit in the background", messageId: "user-1" },
      backgroundTaskItem({ status: "running", log: "scanning" }),
      { type: "assistant_message", text: "Audit started.", messageId: "assistant-1" },
      backgroundTaskItem({ status: "completed", log: "FINAL REPORT after the response" }),
      { type: "user_message", text: "Any findings?", messageId: "user-2" },
    ]);
    expect((await readAllTimelineRows(store, scope))[1]).toMatchObject({ seqStart: 2, seqEnd: 4 });

    const result = await buildAgentForkContextAttachment({
      boundaryMessageId: "assistant-1",
      walkBack: (options) => store.walkBack(scope, options),
    });

    expect(result.itemCount).toBe(3);
    expect(result.boundaryMessageId).toBe("assistant-1");
    expect(result.attachment.text).toContain(
      "[User] Audit in the background\n[Explore] Audit the migrations\n[Assistant] Audit started.\n",
    );
    expect(result.attachment.text).not.toContain("FINAL REPORT");
    expect(result.attachment.text).not.toContain("Any findings?");
  });

  it("forks at a response that background work outlives, by timeline cursor", async () => {
    const { store, scope, epoch } = await storeTimeline([
      { type: "user_message", text: "Audit in the background", messageId: "user-1" },
      backgroundTaskItem({ status: "running", log: "scanning" }),
      { type: "assistant_message", text: "Audit started." },
      backgroundTaskItem({ status: "completed", log: "FINAL REPORT after the response" }),
      { type: "assistant_message", text: "The audit finished." },
    ]);

    const result = await buildAgentForkContextAttachment({
      cursorBoundary: { timelineEpoch: epoch, cursor: { epoch, seq: 3 } },
      walkBack: (options) => store.walkBack(scope, options),
    });

    expect(result.boundaryCursor).toEqual({ epoch, seq: 3 });
    expect(result.itemCount).toBe(3);
    expect(result.attachment.text).toContain(
      "[User] Audit in the background\n[Explore] Audit the migrations\n[Assistant] Audit started.\n",
    );
    expect(result.attachment.text).not.toContain("FINAL REPORT");
    expect(result.attachment.text).not.toContain("The audit finished.");
  });

  it("forks at a tool call cursor whose seqEnd outlived an earlier assistant reply", async () => {
    const { store, scope, epoch } = await storeTimeline([
      { type: "user_message", text: "Audit in the background", messageId: "user-1" },
      backgroundTaskItem({ status: "running", log: "scanning" }),
      { type: "assistant_message", text: "Audit started." },
      backgroundTaskItem({ status: "completed", log: "done" }),
      { type: "assistant_message", text: "Later message." },
    ]);

    const result = await buildAgentForkContextAttachment({
      cursorBoundary: { timelineEpoch: epoch, cursor: { epoch, seq: 4 } },
      walkBack: (options) => store.walkBack(scope, options),
    });

    expect(result.itemCount).toBe(3);
    expect(result.attachment.text).toContain(
      "[User] Audit in the background\n[Explore] Audit the migrations\n[Assistant] Audit started.\n",
    );
    expect(result.attachment.text).not.toContain("Later message.");
  });

  it("forks from a checkpoint when a plugin card was updated after it", async () => {
    const card = (seq: number, turns: number) =>
      row(seq, {
        type: "plugin",
        id: "memory-receipt",
        pluginId: "memorise",
        kind: "memory-receipt",
        version: 1,
        data: { turns },
      });
    const result = await buildAgentForkContextAttachment({
      boundaryMessageId: "assistant-1",
      walkBack: await seededWalker([
        row(1, { type: "user_message", text: "First question", messageId: "user-1" }),
        card(2, 1),
        row(3, { type: "assistant_message", text: "First answer.", messageId: "assistant-1" }),
        row(4, { type: "user_message", text: "Second question", messageId: "user-2" }),
        row(5, { type: "assistant_message", text: "Second answer.", messageId: "assistant-2" }),
        card(6, 2),
      ]),
    });

    expect(result.attachment.text).toContain("[User] First question");
    expect(result.attachment.text).toContain("[Assistant] First answer.");
    expect(result.attachment.text).not.toContain("Second question");
    expect(result.attachment.text).not.toContain("memory-receipt");
  });

  it("selects a synthetic assistant error by its timeline cursor", async () => {
    const result = await buildAgentForkContextAttachment({
      cursorBoundary: {
        timelineEpoch: "timeline-1",
        cursor: { epoch: "timeline-1", seq: 2 },
      },
      walkBack: await seededWalker([
        row(1, { type: "user_message", text: "Try the task", messageId: "user-1" }),
        row(2, { type: "assistant_message", text: "[System Error] provider failed" }),
        row(3, {
          type: "assistant_message",
          text: "This belongs to a later turn.",
          messageId: "assistant-2",
        }),
      ]),
    });

    expect(result.boundaryCursor).toEqual({ epoch: "timeline-1", seq: 2 });
    expect(result.boundaryMessageId).toBeNull();
    expect(result.attachment.text).toContain("[System Error] provider failed");
    expect(result.attachment.text).not.toContain("This belongs to a later turn.");
  });

  it("forks at trailing reasoning without an assistant message", async () => {
    const result = await buildAgentForkContextAttachment({
      cursorBoundary: { timelineEpoch: "e", cursor: { epoch: "e", seq: 2 } },
      walkBack: await seededWalker(
        [
          row(1, { type: "user_message", text: "First prompt" }),
          row(2, { type: "reasoning", text: "thinking" }),
          row(3, { type: "user_message", text: "Next prompt" }),
        ],
        "e",
      ),
    });
    expect(result.attachment.text).toContain("First prompt");
    expect(result.attachment.text).not.toContain("Next prompt");
    expect(result.boundaryCursor).toEqual({ epoch: "e", seq: 2 });
  });

  it("rejects a cursor from a previous timeline epoch", async () => {
    await expect(
      buildAgentForkContextAttachment({
        cursorBoundary: {
          timelineEpoch: "timeline-2",
          cursor: { epoch: "timeline-1", seq: 2 },
        },
        walkBack: await seededWalker([
          row(2, { type: "assistant_message", text: "Stale result." }),
        ]),
      }),
    ).rejects.toThrow("Selected timeline position is no longer available.");
  });

  it("rejects missing assistant boundaries instead of silently using the wrong context", async () => {
    await expect(
      buildAgentForkContextAttachment({
        boundaryMessageId: "missing",
        walkBack: await seededWalker([
          row(1, { type: "assistant_message", text: "Done.", messageId: "assistant-1" }),
        ]),
      }),
    ).rejects.toThrow("Selected assistant message is no longer available.");
  });
});

it("bounds fork history to 100,000 characters while preserving the newest messages", async () => {
  const result = await buildAgentForkContextAttachment({
    walkBack: await seededWalker([
      row(1, { type: "user_message", text: "old-message " + "x".repeat(1_100_000) }),
      row(2, { type: "assistant_message", messageId: "checkpoint", text: "Latest answer." }),
      row(3, { type: "user_message", text: "Beyond the selected checkpoint." }),
    ]),
    boundaryMessageId: "checkpoint",
  });
  expect(result.itemCount).toBe(1);
  expect(result.attachment.text.length).toBeLessThanOrEqual(100_000);
  expect(result.attachment.text).toContain("[Earlier chat history omitted]");
  expect(result.attachment.text).toContain("[Assistant] Latest answer.");
  expect(result.attachment.text).not.toContain("old-message");
  expect(result.attachment.text).not.toContain("Beyond the selected checkpoint.");
  expect(result.attachment.text).toMatch(/^<chat-history-summary>\n/);
  expect(result.attachment.text).toMatch(/\n<\/chat-history-summary>$/);
});

it("bounds one oversized fork message and metadata without losing its beginning and end", async () => {
  const result = await buildAgentForkContextAttachment({
    walkBack: await seededWalker([
      row(1, {
        type: "assistant_message",
        text: "Beginning. " + "x".repeat(200_000) + " The end.",
      }),
    ]),
    agentTitle: "T".repeat(200_000),
    cwd: "/" + "p".repeat(200_000),
  });
  expect(result.itemCount).toBe(1);
  expect(result.attachment.text.length).toBe(100_000);
  expect(result.attachment.text).toContain("[Assistant] Beginning.");
  expect(result.attachment.text).toContain("[Message truncated]");
  expect(result.attachment.text).toContain("The end.");
  expect(result.attachment.text).toMatch(/\n<\/chat-history-summary>$/);
});

it("bounds pre-existing oversized stored rows inside the walk during fork curation", async () => {
  const result = await buildAgentForkContextAttachment({
    walkBack: await seededWalker([
      row(1, {
        type: "assistant_message",
        text: "Beginning. " + "x".repeat(1_100_000),
      }),
    ]),
  });
  expect(result.itemCount).toBe(1);
  expect(result.attachment.text.length).toBe(100_000);
  expect(result.attachment.text).toContain("[Assistant] Beginning.");
  expect(result.attachment.text).toContain("[Message truncated]");
  expect(result.attachment.text).toContain("…[truncated");
});

it("preserves every message in fork history below the character budget", async () => {
  const text = "Complete conversation " + "x".repeat(90_000);
  const result = await buildAgentForkContextAttachment({
    walkBack: await seededWalker([row(1, { type: "user_message", text })]),
  });
  expect(result.itemCount).toBe(1);
  expect(result.attachment.text).toBe(
    `<chat-history-summary>\nChat history from a previous Paseo agent.\n\n[User] ${text}\n</chat-history-summary>`,
  );
});

it("stops walking backward as soon as the 100k-character budget is reached", async () => {
  const store = new AgentTimeline();
  const scope = { agentId: "huge-fork" };
  await store.create(scope, { epoch: "e-huge" });
  // 40 messages x 10,000 chars = 400,000 chars across small batches.
  await store.append(
    scope,
    Array.from({ length: 40 }, (_, index) => ({
      item: {
        type: "user_message" as const,
        text: `m-${index + 1} ${"a".repeat(10_000)}`,
        messageId: `u-${index + 1}`,
      },
    })),
  );

  let yielded = 0;
  async function* countedWalk(options?: TimelineWalkBackOptions) {
    for await (const entry of store.walkBack(scope, { ...options, batchSize: 5 })) {
      yielded += 1;
      yield entry;
    }
  }

  const result = await buildAgentForkContextAttachment({ walkBack: countedWalk });
  expect(result.attachment.text.length).toBeLessThanOrEqual(100_000);
  expect(result.attachment.text).toContain("[Earlier chat history omitted]");
  expect(result.attachment.text).toContain("m-40");
  expect(result.attachment.text).not.toContain("m-1 ");
  // Should stop after ~10 rows (<= 15 rows), never reading all 40.
  expect(yielded).toBeLessThan(15);
  expect(result.itemCount).toBe(9);
});

it("drops the oldest kept entry when adding the omission banner would exceed 100k chars", async () => {
  // Wrapper is ~85 chars; two 49,950-char messages fit under 100,000 without omission (~99,990),
  // but adding a 3rd older message requires "[Earlier chat history omitted]\n" (31 chars),
  // pushing the second message out so total stays strictly <= 100,000 and itemCount stays 1.
  const result = await buildAgentForkContextAttachment({
    walkBack: await seededWalker([
      row(1, { type: "user_message", text: "oldest " + "a".repeat(100) }),
      row(2, { type: "user_message", text: "middle " + "b".repeat(49_940) }),
      row(3, { type: "user_message", text: "newest " + "c".repeat(49_940) }),
    ]),
  });
  expect(result.itemCount).toBe(1);
  expect(result.attachment.text.length).toBeLessThanOrEqual(100_000);
  expect(result.attachment.text).toContain("[Earlier chat history omitted]");
  expect(result.attachment.text).toContain("newest ");
  expect(result.attachment.text).not.toContain("middle ");
  expect(result.attachment.text).not.toContain("oldest ");
});

it("fails fork cleanly when a rewind happens mid-walk", async () => {
  const store = new AgentTimeline();
  const scope = { agentId: "rewind-fork" };
  await store.create(scope, { epoch: "e-rw" });
  await store.append(
    scope,
    Array.from({ length: 6 }, (_, index) => ({
      item: {
        type: "user_message" as const,
        text: `msg-${index + 1}`,
        messageId: `m-${index + 1}`,
      },
    })),
  );

  async function* rewindingWalk(options?: TimelineWalkBackOptions) {
    let seen = 0;
    for await (const entry of store.walkBack(scope, { ...options, batchSize: 2 })) {
      seen += 1;
      if (seen === 2) {
        const intent = await store.beginRewind(scope, "m-5");
        await store.recordRewindCut(scope, intent.id, { kind: "at_target" });
        await store.completeRewind(scope, intent.id);
      }
      yield entry;
    }
  }

  await expect(buildAgentForkContextAttachment({ walkBack: rewindingWalk })).rejects.toThrow(
    TimelineHistoryChangedError,
  );
});
