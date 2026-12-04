import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { dshToolCalls } from "./tool-calls.js";

const context = { sessionId: "session" };
const content = [
  { type: "content", content: { type: "text", text: "first" } },
  { type: "terminal", terminalId: "term-1" },
  { type: "content", content: { type: "text", text: "second" } },
];

function call(title: string, input: AcpToolCallSnapshot["input"]): AcpToolCallSnapshot {
  return {
    id: "call",
    title,
    kind: "other",
    status: "completed",
    input,
    output: null,
    locations: [],
  };
}

describe("DeepSeek Harness tool calls", () => {
  it.each<{ tool: string; input: AcpToolCallSnapshot["input"]; detail: ProviderToolCallDetail }>([
    {
      tool: "bash",
      input: { command: "pwd" },
      detail: { type: "shell", command: "pwd", output: "first\nsecond" },
    },
    {
      tool: "pwsh",
      input: { command: "Get-Location" },
      detail: { type: "shell", command: "Get-Location", output: "first\nsecond" },
    },
    {
      tool: "read",
      input: { file_path: "notes.txt", offset: 2, limit: 3 },
      detail: {
        type: "read",
        filePath: "notes.txt",
        offset: 2,
        limit: 3,
        content: "first\nsecond",
      },
    },
    {
      tool: "write",
      input: { file_path: "notes.txt", content: "" },
      detail: { type: "write", filePath: "notes.txt", content: "" },
    },
    {
      tool: "edit",
      input: { file_path: "notes.txt", old_string: "a", new_string: "" },
      detail: { type: "edit", filePath: "notes.txt", oldString: "a", newString: "" },
    },
    {
      tool: "grep",
      input: { pattern: "TODO" },
      detail: { type: "search", toolName: "grep", query: "TODO", content: "first\nsecond" },
    },
    {
      tool: "glob",
      input: { pattern: "*.md" },
      detail: { type: "search", toolName: "glob", query: "*.md", content: "first\nsecond" },
    },
    {
      tool: "web_search",
      input: { queries: ["one", "two"] },
      detail: {
        type: "search",
        toolName: "web_search",
        query: "one, two",
        content: "first\nsecond",
      },
    },
    {
      tool: "web_search",
      input: { query: "one" },
      detail: { type: "search", toolName: "web_search", query: "one", content: "first\nsecond" },
    },
    {
      tool: "web_fetch",
      input: { url: "https://example.com", prompt: "summarize" },
      detail: {
        type: "fetch",
        url: "https://example.com",
        prompt: "summarize",
        result: "first\nsecond",
      },
    },
  ])("maps $tool to a typed card", ({ tool, input, detail }) => {
    const snapshot = { ...call(tool, input), content };
    expect(dshToolCalls.toolCall!(snapshot, context)).toEqual({ ...snapshot, detail });
  });

  it("honors the ACP name and falls back to string output", () => {
    const snapshot = {
      ...call("Execute the command", { command: "pwd" }),
      name: "bash",
      output: "/tmp",
    };
    expect(dshToolCalls.toolCall!(snapshot, context).detail).toEqual({
      type: "shell",
      command: "pwd",
      output: "/tmp",
    });
  });

  it.each([
    call("custom", { command: "pwd" }),
    { ...call("read", { file_path: "notes.txt" }), name: "mcp__notes__read" },
    call("mcp__notes__read", { file_path: "notes.txt" }),
    call("read", { offset: 1 }),
    call("bash", { command: 42 }),
    call("grep", {}),
    call("web_fetch", { prompt: "summarize" }),
    {
      ...call("bash", { command: "pwd" }),
      detail: { type: "plain_text", text: "Existing" },
    } as const,
  ])("keeps the original snapshot for unsupported input %#", (snapshot) => {
    expect(dshToolCalls.toolCall!(snapshot, context)).toBe(snapshot);
  });
});
