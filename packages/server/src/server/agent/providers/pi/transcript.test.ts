import { describe, expect, test } from "vitest";
import { readPiTranscript } from "./transcript.js";

function toJsonl(rows: readonly unknown[], separator = "\n"): string {
  return rows.map((row) => JSON.stringify(row)).join(separator);
}

describe("readPiTranscript", () => {
  test("parses header-only, blank lines, CRLF, and leading whitespace", () => {
    const headerOnly = readPiTranscript('{"type":"session","version":3,"id":"s1"}');
    expect(headerOnly).toEqual({ messages: [], userEntries: [] });

    const withBlankAndCrlf = [
      "",
      "   ",
      '  {"type":"session","version":3,"id":"s1"}',
      "\t",
      '{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"hello"}}',
      "",
      '  {"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}',
      "   ",
    ].join("\r\n");

    expect(readPiTranscript(withBlankAndCrlf)).toEqual({
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
      ],
      userEntries: [{ id: "u1", text: "hello" }],
    });
  });

  test("parses all message and content-block variants and preserves passthrough fields", () => {
    const userMsg = {
      role: "user",
      content: [
        { type: "text", text: "look at this", cacheControl: "ephemeral" },
        { type: "image", data: "Zm9v", mimeType: "image/png", detail: "high" },
        { type: "text", text: "second part" },
      ],
      timestamp: 100,
      customMeta: { source: "web" },
    };
    const assistantMsg = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "pondering", signature: "sig-1" },
        {
          type: "toolCall",
          id: "tc-1",
          name: "read",
          arguments: { path: "a.ts" },
          thoughtSignature: "ts-1",
        },
        { type: "toolCall", id: "tc-2", name: "noop", arguments: null },
        { type: "text", text: "done", annotations: ["a"] },
      ],
      provider: "anthropic",
      model: "claude",
      stopReason: "end_turn",
      usage: { input: 10, output: 20 },
    };
    const toolResultMsg = {
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "read",
      content: [{ type: "text", text: "file body" }],
      isError: false,
      details: { bytes: 9 },
      extraToolField: true,
    };
    const toolResultNullContent = {
      role: "toolResult",
      toolCallId: "tc-2",
      toolName: "noop",
      content: null,
    };
    const customMsg = {
      role: "custom",
      content: [{ type: "text", text: "custom block" }],
      customType: "notice",
      display: true,
      details: { k: 1 },
      extraCustom: "keep",
    };
    const bashMsg = {
      role: "bashExecution",
      command: "ls -la",
      output: "total 0",
      exitCode: 0,
      cancelled: false,
      timestamp: 123456,
      cwd: "/tmp",
    };
    const bashNullExit = {
      role: "bashExecution",
      command: "sleep 10",
      exitCode: null,
      timestamp: 123457,
    };
    const customEntryRecord = {
      type: "custom_message",
      id: "cm1",
      parentId: "m7",
      content: "inline custom entry",
      customType: "banner",
      display: false,
      extraRecordField: 42,
    };

    const rows = [
      { type: "session", version: 3, id: "s1" },
      {
        type: "message",
        id: "sys1",
        parentId: null,
        message: { role: "system", content: "sys prompt", extra: 1 },
      },
      {
        type: "message",
        id: "sys2",
        parentId: "sys1",
        message: { role: "system", content: [{ type: "text", text: "sys block", extra: 2 }] },
      },
      {
        type: "message",
        id: "sys3",
        parentId: "sys2",
        message: { role: "system", content: null },
      },
      {
        type: "message",
        id: "sys4",
        parentId: "sys3",
        message: { role: "system" },
      },
      {
        type: "message",
        id: "bs1",
        parentId: "sys4",
        message: { role: "branchSummary", summary: "branch sum", extra: 3 },
      },
      {
        type: "message",
        id: "cs1",
        parentId: "bs1",
        message: { role: "compactionSummary", summary: "compact sum", extra: 4 },
      },
      { type: "message", id: "m1", parentId: "cs1", message: userMsg },
      { type: "message", id: "m2", parentId: "m1", message: assistantMsg },
      { type: "message", id: "m3", parentId: "m2", message: toolResultMsg },
      { type: "message", id: "m4", parentId: "m3", message: toolResultNullContent },
      { type: "message", id: "m5", parentId: "m4", message: customMsg },
      { type: "message", id: "m6", parentId: "m5", message: bashMsg },
      { type: "message", id: "m7", parentId: "m6", message: bashNullExit },
      customEntryRecord,
    ];

    const transcript = readPiTranscript(toJsonl(rows));
    expect(transcript.messages).toEqual([
      userMsg,
      assistantMsg,
      toolResultMsg,
      toolResultNullContent,
      customMsg,
      bashMsg,
      bashNullExit,
      { ...customEntryRecord, role: "custom" },
    ]);
    expect(transcript.userEntries).toEqual([{ id: "m1", text: "look at this\n\nsecond part" }]);
  });

  test("handles branching trees, abandoned branches, idless titles, and custom_message root normalization", () => {
    const rows = [
      { type: "session", version: 3, id: "s1" },
      { type: "message", id: "u1", parentId: null, message: { role: "user", content: "root" } },
      // Abandoned branch containing an invalid message payload (never replayed on active branch).
      {
        type: "message",
        id: "dead1",
        parentId: "u1",
        message: { role: "not_a_real_role", broken: true },
      },
      { type: "session_info", name: "Auto title 1" },
      { type: "session_info", id: "", name: "Auto title 2" },
      // Follows an ID-less title without parentId -> normalized to parentId: null.
      {
        type: "custom_message",
        id: "cm-root",
        content: "reopened notice",
        customType: "notice",
      },
      {
        type: "message",
        id: "u2",
        parentId: "cm-root",
        message: { role: "user", content: "active leaf" },
      },
    ];

    const transcript = readPiTranscript(toJsonl(rows));
    expect(transcript.messages).toEqual([
      {
        type: "custom_message",
        id: "cm-root",
        parentId: null,
        content: "reopened notice",
        customType: "notice",
        role: "custom",
      },
      { role: "user", content: "active leaf" },
    ]);
    expect(transcript.userEntries).toEqual([{ id: "u2", text: "active leaf" }]);
  });

  test("handles legacy version 1 linear transcripts without inventing parentId", () => {
    const rows = [
      { type: "session", version: 1 },
      { type: "metadata", note: "ignored" },
      { type: "message", message: { role: "system", content: "hidden" } },
      { type: "message", message: { role: "user", content: "no id user" } },
      { type: "message", id: "u-with-id", message: { role: "user", content: "with id" } },
      { type: "custom_message", content: "legacy custom", customType: "info" },
    ];

    const transcript = readPiTranscript(toJsonl(rows));
    expect(transcript.messages).toEqual([
      { role: "user", content: "no id user" },
      { role: "user", content: "with id" },
      { type: "custom_message", content: "legacy custom", customType: "info", role: "custom" },
    ]);
    expect(transcript.userEntries).toEqual([{ id: "u-with-id", text: "with id" }]);
  });

  test.each([
    ["empty string", ""],
    ["whitespace only", "   \n\t\r\n  "],
    ["non-session header", toJsonl([{ type: "message", id: "u1", parentId: null }])],
    ["malformed JSON", '{"type":"session","version":3}\n{bad json'],
    ["primitive record", '{"type":"session","version":3}\n42'],
    ["null record", '{"type":"session","version":3}\nnull'],
    ["array record", '{"type":"session","version":3}\n[]'],
    [
      "record missing type",
      toJsonl([
        { type: "session", version: 3 },
        { message: { role: "user", content: "valid" }, id: "u1", parentId: null },
      ]),
    ],
    [
      "record with non-string id",
      toJsonl([
        { type: "session", version: 3 },
        { message: { role: "user", content: "valid" }, type: "message", id: 123, parentId: null },
      ]),
    ],
    [
      "record with non-string parentId",
      toJsonl([
        { type: "session", version: 3 },
        { message: { role: "user", content: "valid" }, type: "message", id: "u1", parentId: 123 },
      ]),
    ],
    [
      "tree entry missing id",
      toJsonl([
        { type: "session", version: 3 },
        { message: { role: "user", content: "valid" }, type: "message", parentId: null },
      ]),
    ],
    [
      "tree entry empty id",
      toJsonl([
        { type: "session", version: 3 },
        { message: { role: "user", content: "valid" }, type: "message", id: "", parentId: null },
      ]),
    ],
    [
      "duplicate tree id",
      toJsonl([
        { type: "session", version: 3 },
        { type: "custom", id: "dup", parentId: null },
        { type: "custom", id: "dup", parentId: null },
      ]),
    ],
    [
      "missing parentId on regular entry",
      toJsonl([
        { type: "session", version: 3 },
        { message: { role: "user", content: "valid" }, type: "message", id: "u1" },
      ]),
    ],
    [
      "2-node ancestry cycle",
      toJsonl([
        { type: "session", version: 3 },
        { type: "custom", id: "a", parentId: "b" },
        { type: "custom", id: "b", parentId: "a" },
      ]),
    ],
    [
      "missing ancestor",
      toJsonl([
        { type: "session", version: 3 },
        { type: "custom", id: "a", parentId: "ghost" },
      ]),
    ],
  ])("rejects malformed transcript structure: %s", (_label, contents) => {
    expect(() => readPiTranscript(contents)).toThrow();
  });

  test.each([
    ["non-object message", null],
    ["unknown role", { role: "unknown", content: "hi" }],
    ["user with numeric content", { role: "user", content: 123 }],
    ["user with unknown block", { role: "user", content: [{ type: "thinking", thinking: "x" }] }],
    ["user text block missing text", { role: "user", content: [{ type: "text" }] }],
    [
      "user image block missing mimeType",
      { role: "user", content: [{ type: "image", data: "a" }] },
    ],
    ["assistant with string content", { role: "assistant", content: "hello" }],
    [
      "assistant with image block",
      { role: "assistant", content: [{ type: "image", data: "a", mimeType: "image/png" }] },
    ],
    [
      "assistant thinking non-string",
      { role: "assistant", content: [{ type: "thinking", thinking: 42 }] },
    ],
    [
      "assistant toolCall missing arguments",
      { role: "assistant", content: [{ type: "toolCall", id: "1", name: "read" }] },
    ],
    [
      "assistant toolCall non-string name",
      { role: "assistant", content: [{ type: "toolCall", id: "1", name: 99, arguments: {} }] },
    ],
    ["toolResult missing content", { role: "toolResult", toolCallId: "1", toolName: "read" }],
    [
      "toolResult non-boolean isError",
      { role: "toolResult", toolCallId: "1", toolName: "read", content: "ok", isError: "yes" },
    ],
    ["custom non-string customType", { role: "custom", content: "hi", customType: 123 }],
    ["custom non-boolean display", { role: "custom", content: "hi", display: "true" }],
    ["bashExecution missing timestamp", { role: "bashExecution", command: "ls" }],
    [
      "bashExecution non-number exitCode",
      { role: "bashExecution", command: "ls", exitCode: "0", timestamp: 1 },
    ],
    [
      "bashExecution non-boolean cancelled",
      { role: "bashExecution", command: "ls", cancelled: 1, timestamp: 1 },
    ],
    ["system with numeric content", { role: "system", content: 123 }],
    [
      "system with image block",
      { role: "system", content: [{ type: "image", data: "a", mimeType: "image/png" }] },
    ],
    ["branchSummary missing summary", { role: "branchSummary" }],
    ["compactionSummary non-string summary", { role: "compactionSummary", summary: 123 }],
  ])("rejects invalid active-branch message: %s", (_label, badMessage) => {
    const contents = toJsonl([
      { type: "session", version: 3 },
      { type: "message", id: "m1", parentId: null, message: badMessage },
    ]);
    expect(() => readPiTranscript(contents)).toThrow();
  });
});

test.each(["timestamp", "exitCode"])("rejects overflowing bash %s", (key) => {
  const data = toJsonl([
    { type: "session", version: 3 },
    {
      type: "message",
      id: "m",
      parentId: null,
      message: { role: "bashExecution", command: "ls", timestamp: 1, [key]: "overflow" },
    },
  ]).replace('"overflow"', "1e400");
  expect(() => readPiTranscript(data)).toThrow();
});
