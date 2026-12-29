import { buildAgentForkContextAttachment } from "../../activity-curator.js";
import { AgentTimeline } from "../../timeline/index.js";
import { readPiTranscript } from "./transcript.js";
import { describe, expect, test } from "vitest";

import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { streamPiHistory, type PiCapturedUserMessageEntry } from "./history-mapper.js";
import type { PiAgentMessage } from "./rpc-types.js";
import { isolatePaseoHome } from "../../../../test-utils/isolated-paseo-home.js";

isolatePaseoHome();

async function collectHistory(
  messages: PiAgentMessage[],
  userEntries: PiCapturedUserMessageEntry[] = [],
): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  for await (const event of streamPiHistory("pi", messages, userEntries)) {
    events.push(event);
  }
  return events;
}

describe("Pi history mapper", () => {
  const tinyPng =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const unansweredCall: PiAgentMessage[] = [
    { role: "user", content: "run it" },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "sleep 120" } }],
    },
  ];
  const toolStatuses = (events: AgentStreamEvent[]) =>
    events.flatMap((event) =>
      event.type === "timeline" && event.item.type === "tool_call"
        ? [{ status: event.item.status, error: event.item.error }]
        : [],
    );

  test("settles a tool call with no result once a later user message follows it", async () => {
    const events = await collectHistory([
      ...unansweredCall,
      { role: "user", content: "next" },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ]);
    expect(toolStatuses(events)).toEqual([
      { status: "running", error: null },
      { status: "failed", error: "Interrupted" },
    ]);
  });

  test("settles interrupted calls before replaying an image-only prompt", async () => {
    const events = await collectHistory([
      ...unansweredCall,
      { role: "user", content: [{ type: "image", data: tinyPng, mimeType: "image/png" }] },
    ]);
    expect(events.slice(-2)).toMatchObject([
      { item: { type: "tool_call", status: "failed", error: "Interrupted" } },
      { item: { type: "user_message", text: "", images: [{ mimeType: "image/png" }] } },
    ]);
  });

  test("settles a trailing unanswered tool call when the agent is not running", async () => {
    expect(toolStatuses(await collectHistory(unansweredCall)).at(-1)).toEqual({
      status: "failed",
      error: "Interrupted",
    });
  });

  test("keeps a trailing unanswered tool call running while the agent is running", async () => {
    const events: AgentStreamEvent[] = [];
    for await (const event of streamPiHistory("pi", unansweredCall, [], {
      isAgentRunning: () => true,
    })) {
      events.push(event);
    }
    expect(toolStatuses(events)).toEqual([{ status: "running", error: null }]);
  });

  test("renders visible custom messages as completed tools and hides private context", async () => {
    const events = await collectHistory([
      {
        role: "custom",
        customType: "project-context",
        content: "Project instructions",
        display: true,
      },
      {
        role: "custom",
        customType: "private-context",
        content: "Hidden instructions",
        display: false,
      },
      { role: "custom", customType: "project-context", content: "Project instructions" },
    ]);
    expect(events.map((event) => event.item)).toEqual(
      [1, 2].map((index) => ({
        type: "tool_call",
        callId: `pi-custom-${index}`,
        name: "project-context",
        status: "completed",
        detail: { type: "plain_text", text: "Project instructions" },
        metadata: { synthetic: true, customType: "project-context" },
        error: null,
      })),
    );
  });

  test("replays user, assistant, reasoning, and completed tool calls", async () => {
    await expect(
      collectHistory([
        {
          role: "user",
          content: [
            { type: "text", text: "read this" },
            { type: "image", data: "base64", mimeType: "image/png" },
            { type: "text", text: "then answer" },
          ],
        },
        {
          role: "assistant",
          responseId: "response-1",
          content: [
            { type: "thinking", thinking: "checking file" },
            { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "note.txt" } },
            { type: "text", text: "done" },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "tool-1",
          toolName: "read",
          content: [{ type: "text", text: "file contents" }],
        },
      ]),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "user_message",
          text: "read this\n\nthen answer",
          images: [
            expect.objectContaining({
              mimeType: "image/png",
              size: Buffer.from("base64", "base64").byteLength,
            }),
          ],
        },
      },
      {
        type: "timeline",
        provider: "pi",
        item: { type: "reasoning", text: "checking file" },
      },
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "tool_call",
          callId: "tool-1",
          name: "read",
          status: "running",
          detail: {
            type: "read",
            filePath: "note.txt",
            content: undefined,
            offset: undefined,
            limit: undefined,
          },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "pi",
        item: { type: "assistant_message", text: "done", messageId: "response-1" },
      },
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "tool_call",
          callId: "tool-1",
          name: "read",
          status: "completed",
          detail: {
            type: "read",
            filePath: "note.txt",
            content: "file contents",
            offset: undefined,
            limit: undefined,
          },
          error: null,
        },
      },
    ]);
  });

  test("replays bash execution records as completed shell calls", async () => {
    await expect(
      collectHistory([
        {
          role: "bashExecution",
          command: "echo hi",
          output: "hi\n",
          exitCode: 0,
          timestamp: 123,
        },
      ]),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "tool_call",
          callId: "pi-bash-123",
          name: "bash",
          status: "completed",
          detail: { type: "shell", command: "echo hi", output: "hi\n", exitCode: 0 },
          error: null,
        },
      },
    ]);
  });

  test("replays custom messages as completed tools, matching the live path", async () => {
    await expect(
      collectHistory([{ role: "custom", content: "Extension command output" }]),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "tool_call",
          callId: "pi-custom-1",
          name: "custom-message",
          status: "completed",
          detail: { type: "plain_text", text: "Extension command output" },
          metadata: { synthetic: true, customType: "custom-message" },
          error: null,
        },
      },
    ]);
  });

  test("uses Pi tree entry ids for replayed user messages", async () => {
    await expect(
      collectHistory(
        [
          { role: "user", content: "first prompt" },
          { role: "assistant", content: [{ type: "text", text: "first answer" }] },
          { role: "user", content: "second prompt" },
        ],
        [
          { id: "entry-user-1", text: "first prompt" },
          { id: "entry-user-2", text: "second prompt" },
        ],
      ),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "user_message",
          text: "first prompt",
          messageId: "entry-user-1",
        },
      },
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "assistant_message",
          text: "first answer",
          messageId: "pi-history-assistant-1",
        },
      },
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "user_message",
          text: "second prompt",
          messageId: "entry-user-2",
        },
      },
    ]);
  });

  test("replays grep and find tool results with object text as search details", async () => {
    await expect(
      collectHistory([
        {
          role: "assistant",
          responseId: "response-search",
          content: [
            { type: "toolCall", id: "tool-grep-1", name: "grep", arguments: { pattern: "needle" } },
            {
              type: "toolCall",
              id: "tool-find-1",
              name: "find",
              arguments: { pattern: "needle", path: "src" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "tool-grep-1",
          toolName: "grep",
          content: [
            { type: "text", text: "src/alpha.ts:12:needle" },
            { type: "text", text: "src/beta.ts:5:needle" },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "tool-find-1",
          toolName: "find",
          content: [{ type: "text", text: "src/alpha.ts:12:needle" }],
        },
      ]),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "tool_call",
          callId: "tool-grep-1",
          name: "grep",
          status: "running",
          detail: { type: "search", query: "needle", toolName: "grep", content: undefined },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "tool_call",
          callId: "tool-find-1",
          name: "find",
          status: "running",
          detail: { type: "search", query: "needle", toolName: "search", content: undefined },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "tool_call",
          callId: "tool-grep-1",
          name: "grep",
          status: "completed",
          detail: {
            type: "search",
            query: "needle",
            toolName: "grep",
            content: "src/alpha.ts:12:needle\nsrc/beta.ts:5:needle",
          },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "tool_call",
          callId: "tool-find-1",
          name: "find",
          status: "completed",
          detail: {
            type: "search",
            query: "needle",
            toolName: "search",
            content: "src/alpha.ts:12:needle",
          },
          error: null,
        },
      },
    ]);
  });

  test("replays image-only and text-plus-image user messages as materialized uploaded images", async () => {
    const events = await collectHistory(
      [
        {
          role: "user",
          content: [{ type: "image", data: tinyPng, mimeType: "image/png" }],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Check screenshot" },
            { type: "image", data: tinyPng, mimeType: "image/png" },
          ],
        },
      ],
      [
        { id: "pi-1", text: "" },
        { id: "pi-2", text: "Check screenshot" },
      ],
    );
    expect(events.map((event) => event.item)).toMatchObject([
      {
        type: "user_message",
        text: "",
        messageId: "pi-1",
        images: [{ mimeType: "image/png", size: Buffer.from(tinyPng, "base64").byteLength }],
      },
      {
        type: "user_message",
        text: "Check screenshot",
        messageId: "pi-2",
        images: [{ mimeType: "image/png", size: Buffer.from(tinyPng, "base64").byteLength }],
      },
    ]);
  });
});

describe("Pi tool-result image replay", () => {
  test("recreates an image from native tool-result history without its source file", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "image-read",
            name: "read",
            arguments: { path: "missing-preview.png" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "image-read",
        toolName: "read",
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        ],
      },
    ]);
    expect(events.map((event) => event.item?.type)).toEqual([
      "tool_call",
      "tool_call",
      "assistant_message",
    ]);
    const image = events.find(
      (event) => event.type === "timeline" && event.item.type === "assistant_message",
    );
    expect(image).toMatchObject({
      type: "timeline",
      item: { type: "assistant_message", text: expect.stringContaining("![Image](file://") },
    });
    if (image?.type !== "timeline" || image.item.type !== "assistant_message")
      throw new Error("Missing image");
    const url = image.item.text.match(/\((file:[^)]+)\)/)![1];
    const { readFile, unlink } = await import("node:fs/promises");
    expect(await readFile(new URL(url))).toEqual(Buffer.from("hello"));
    await unlink(new URL(url));
    const replay = await collectHistory([
      {
        role: "toolResult",
        toolCallId: "image-read",
        toolName: "read",
        content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
      },
    ]);
    expect(replay).toContainEqual(image);
    expect(await readFile(new URL(url))).toEqual(Buffer.from("hello"));
  });
});

test("replayed Pi images keep their position before the following reply", async () => {
  const events = await collectHistory([
    {
      role: "toolResult",
      toolCallId: "image-position",
      toolName: "read",
      content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
    },
    { role: "assistant", content: [{ type: "text", text: "Image read complete." }] },
  ]);
  expect(
    events.map((event) =>
      event.item?.type === "assistant_message" ? event.item.text : event.item?.type,
    ),
  ).toEqual(["tool_call", expect.stringContaining("![Image]("), "Image read complete."]);
});

test("replays both sides of compaction with native IDs and isolates rewound branches", async () => {
  const records = [
    { type: "session", version: 3, id: "session" },
    {
      type: "message",
      id: "u1",
      parentId: null,
      message: { role: "user", content: "old question" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      message: { role: "assistant", content: [{ type: "text", text: "old answer" }] },
    },
    { type: "compaction", id: "c1", parentId: "a1", summary: "summary", firstKeptEntryId: "a1" },
    { type: "message", id: "u2", parentId: "c1", message: { role: "user", content: "follow up" } },
  ];
  const decode = (rows: unknown[]) =>
    readPiTranscript(rows.map((row) => JSON.stringify(row)).join("\n"));
  const history = decode(records);
  expect(history.userEntries.map((entry) => entry.id)).toEqual(["u1", "u2"]);
  expect(history.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  expect(await collectHistory(history.messages, history.userEntries)).toHaveLength(3);
  const rewound = [
    ...records,
    { type: "custom", id: "r1", parentId: null, customType: "paseo_rewind" },
  ];
  expect(decode(rewound).messages).toEqual([]);
  const replacement = [
    ...rewound,
    {
      type: "message",
      id: "u3",
      parentId: "r1",
      message: { role: "user", content: "replacement" },
    },
  ];
  expect(decode(replacement).userEntries.map((entry) => entry.id)).toEqual(["u3"]);
  expect(
    decode([
      ...replacement,
      { type: "custom", id: "r2", parentId: "a1", customType: "paseo_rewind" },
    ]).userEntries.map((entry) => entry.id),
  ).toEqual(["u1"]);
});

test("keeps saved messages when auto-title metadata has no ID", () => {
  const userMessage = { role: "user", content: "hello" };
  const rows = [
    { type: "session", version: 3, id: "session" },
    { type: "session_info", name: "Automatic title", autoTitle: true },
    { type: "message", id: "u1", parentId: null, message: userMessage },
    { type: "session_info", name: "Updated title", autoTitle: true },
  ];

  const history = readPiTranscript(rows.map((row) => JSON.stringify(row)).join("\n"));
  expect(history.messages).toEqual([userMessage]);
  expect(history.userEntries).toEqual([{ id: "u1", text: "hello" }]);
});

test("replays the active branch rooted at a model change without a parent ID", () => {
  const userMessage = { role: "user", content: "after reopening" };
  const rows = [
    { type: "session", version: 3, id: "session" },
    {
      type: "message",
      id: "old",
      parentId: null,
      message: { role: "user", content: "old branch" },
    },
    { type: "session_info", name: "Automatic title", autoTitle: true },
    { type: "model_change", id: "model", provider: "test", modelId: "test-model" },
    { type: "message", id: "u1", parentId: "model", message: userMessage },
  ];

  const history = readPiTranscript(rows.map((row) => JSON.stringify(row)).join("\n"));
  expect(history.messages).toEqual([userMessage]);
  expect(history.userEntries).toEqual([{ id: "u1", text: "after reopening" }]);
});

test("replays a message that Pi writes without a parent ID after an ID-less title", () => {
  const userMessage = { role: "user", content: "after reopening" };
  const rows = [
    { type: "session", version: 3, id: "session" },
    {
      type: "message",
      id: "old",
      parentId: null,
      message: { role: "user", content: "old branch" },
    },
    { type: "session_info", name: "Automatic title", autoTitle: true },
    { type: "message", id: "u1", message: userMessage },
  ];

  const history = readPiTranscript(rows.map((row) => JSON.stringify(row)).join("\n"));
  expect(history.messages).toEqual([userMessage]);
  expect(history.userEntries).toEqual([{ id: "u1", text: "after reopening" }]);
});

test("preserves native custom entries and legacy linear messages without inventing native IDs", async () => {
  const custom = {
    type: "custom_message",
    id: "custom",
    parentId: null,
    customType: "notice",
    content: "visible notice",
    display: true,
    details: { key: 1 },
  };
  const history = readPiTranscript(
    [JSON.stringify({ type: "session", version: 3 }), JSON.stringify(custom)].join("\n"),
  );
  expect(history.messages).toEqual([{ ...custom, role: "custom" }]);
  expect(await collectHistory(history.messages, history.userEntries)).toHaveLength(1);
  const legacy = readPiTranscript(
    '{"type":"session","version":1}\n{"type":"message","message":{"role":"user","content":"legacy"}}',
  );
  expect(legacy.messages).toEqual([{ role: "user", content: "legacy" }]);
  expect(legacy.userEntries).toEqual([]);
});

test.each([
  [{ type: "message", id: "x", parentId: "x", message: { role: "user", content: "cycle" } }],
  [{ type: "message", id: "x", parentId: "missing", message: { role: "user", content: "orphan" } }],
  [
    { type: "custom", id: "x", parentId: null },
    { type: "custom", id: "x", parentId: null },
  ],
  [{ type: "custom", id: "x" }],
])("rejects corrupt ancestry rather than replaying a plausible branch: %j", (...entries) => {
  expect(() =>
    readPiTranscript(
      [
        JSON.stringify({ type: "session", version: 3 }),
        ...entries.map((entry) => JSON.stringify(entry)),
      ].join("\n"),
    ),
  ).toThrow();
});

test("Fork chat stops at a restored pre-compaction reply on the active branch", async () => {
  const entries = [
    { type: "session", version: 3 },
    {
      type: "message",
      id: "u1",
      parentId: null,
      message: { role: "user", content: "retained question" },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      message: { role: "assistant", content: [{ type: "text", text: "retained answer" }] },
    },
    {
      type: "message",
      id: "abandoned",
      parentId: "a1",
      message: { role: "user", content: "abandoned branch" },
    },
    { type: "compaction", id: "c1", parentId: "a1", summary: "summary" },
    {
      type: "message",
      id: "later",
      parentId: "c1",
      message: { role: "user", content: "later question" },
    },
  ];
  const transcript = readPiTranscript(entries.map((entry) => JSON.stringify(entry)).join("\n"));
  const events = await collectHistory(transcript.messages, transcript.userEntries);
  const rows = events
    .filter((event) => event.type === "timeline")
    .map((event, index) => ({
      seq: index + 1,
      timestamp: "2026-10-31T00:00:00.000Z",
      item: event.item,
    }));
  const timeline = new AgentTimeline();
  const scope = { agentId: "pi-fork-test" };
  await timeline.create(scope, { epoch: "test", rows });
  const fork = await buildAgentForkContextAttachment({
    walkBack: (options) => timeline.walkBack(scope, options),
    cursorBoundary: { cursor: { epoch: "test", seq: 2 }, timelineEpoch: "test" },
  });
  expect(fork.attachment.text).toContain("retained question");
  expect(fork.attachment.text).toContain("retained answer");
  expect(fork.attachment.text).not.toContain("abandoned branch");
  expect(fork.attachment.text).not.toContain("later question");
  expect(transcript.userEntries.map((entry) => entry.id)).toEqual(["u1", "later"]);
});

test("keeps reasoning, image content and tool results across structural entries", async () => {
  const messages: PiAgentMessage[] = [
    {
      role: "user",
      content: [
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        { type: "text", text: "inspect" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "consider" },
        { type: "toolCall", id: "call", name: "read", arguments: { path: "a.txt" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call",
      toolName: "read",
      content: [{ type: "text", text: "file contents" }],
    },
    { role: "assistant", content: [{ type: "text", text: "answer" }] },
  ];
  const records = [
    { type: "session", version: 3 },
    ...messages.map((message, index) => ({
      type: "message",
      id: String(index),
      parentId: index === 0 ? null : String(index - 1),
      message,
    })),
    { type: "compaction", id: "compact", parentId: "3", summary: "summary" },
  ];
  const history = readPiTranscript(records.map((record) => JSON.stringify(record)).join("\n"));
  expect(history.messages).toEqual(messages);
  expect(history.userEntries).toEqual([{ id: "0", text: "inspect" }]);
  expect(await collectHistory(history.messages, history.userEntries)).toEqual(
    await collectHistory(messages, [{ id: "0", text: "inspect" }]),
  );
});

test("traverses native system and summary messages without displaying private context", () => {
  const roles = [
    { role: "system", content: "private instructions" },
    { role: "user", content: "question" },
    { role: "branchSummary", summary: "branch context" },
    { role: "compactionSummary", summary: "compacted context" },
    { role: "system", content: null },
  ];
  const rows = [
    { type: "session", version: 3 },
    ...roles.map((message, index) => ({
      type: "message",
      id: String(index),
      parentId: index === 0 ? null : String(index - 1),
      message,
    })),
  ];
  expect(readPiTranscript(rows.map((row) => JSON.stringify(row)).join("\n"))).toEqual({
    messages: [{ role: "user", content: "question" }],
    userEntries: [{ id: "1", text: "question" }],
  });
});

test("restores surrounding chat when native system content uses text blocks", async () => {
  const records = [
    { type: "session", version: 3 },
    { type: "message", id: "u", parentId: null, message: { role: "user", content: "question" } },
    {
      type: "message",
      id: "s",
      parentId: "u",
      message: { role: "system", content: [{ type: "text", text: "private instructions" }] },
    },
    {
      type: "message",
      id: "a",
      parentId: "s",
      message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
    },
  ];
  const history = readPiTranscript(records.map((record) => JSON.stringify(record)).join("\n"));
  expect(history.messages).toEqual([
    { role: "user", content: "question" },
    { role: "assistant", content: [{ type: "text", text: "answer" }] },
  ]);
  expect(history.userEntries).toEqual([{ id: "u", text: "question" }]);
  const events = await collectHistory(history.messages, history.userEntries);
  expect(events.map((event) => event.item)).toEqual([
    { type: "user_message", text: "question", messageId: "u" },
    { type: "assistant_message", text: "answer", messageId: "pi-history-assistant-1" },
  ]);
});

test("restores native Paseo tool identity from persisted toolResult details during replay", async () => {
  const messages = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "toolCall" as const,
          id: "tc-1",
          name: "list_agents",
          arguments: { includeArchived: false },
        },
      ],
    },
    {
      role: "toolResult" as const,
      toolCallId: "tc-1",
      toolName: "list_agents",
      content: [{ type: "text" as const, text: "[]" }],
      details: { server: "paseo", tool: "list_agents" },
      isError: false,
    },
  ];
  const events = await collectHistory(messages, []);
  const toolItems = events.map((event) => event.item).filter((item) => item.type === "tool_call");
  expect(toolItems).toHaveLength(2);
  expect(toolItems[1]).toMatchObject({
    type: "tool_call",
    callId: "tc-1",
    name: "list_agents",
    mcp: { server: "paseo", tool: "list_agents" },
    status: "completed",
  });
});

test("keeps a failed grep diagnostic only in the error on replay", async () => {
  const events = await collectHistory([
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "missing", name: "grep", arguments: { pattern: "needle" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "missing",
      toolName: "grep",
      content: [{ type: "text", text: "Missing path\nCheck directory" }],
      isError: true,
    },
  ]);
  expect(events.at(-1)).toMatchObject({
    item: {
      status: "failed",
      error: "Missing path\nCheck directory",
      detail: { type: "search", query: "needle", content: undefined },
    },
  });
});
