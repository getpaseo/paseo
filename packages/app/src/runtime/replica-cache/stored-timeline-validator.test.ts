import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StoredTimelineValidator } from "./generated/stored-timeline.aot";
import { StoredTimelineSchema } from "./stored-timeline-schema";

const TIMESTAMP = "2026-08-26T10:00:00.000Z";
const CURSOR = { epoch: "epoch-1", seq: 5, anchorSeq: 4 };

function expectParity(input: unknown) {
  const zodResult = StoredTimelineSchema.safeParse(input);
  const aotResult = StoredTimelineValidator.safeParse(input);
  expect(aotResult.success).toBe(zodResult.success);
  if (zodResult.success && aotResult.success) {
    expect(aotResult.data).toEqual(zodResult.data);
  }
  return aotResult;
}

function baseTimeline(items: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    agentId: "agent-1",
    items,
    range: { epoch: "epoch-1", startSeq: 1, endSeq: 5 },
    hasOlder: false,
    ...overrides,
  };
}

function toolCallItem(
  detail: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "tc-1",
    kind: "tool_call",
    timestamp: TIMESTAMP,
    timelineCursor: CURSOR,
    provider: "claude",
    item: {
      type: "tool_call",
      callId: "call-1",
      name: "tool",
      status: "completed",
      error: null,
      detail,
      ...overrides,
    },
  };
}

describe("StoredTimelineValidator zod-aot parity", () => {
  it("matches StoredTimelineSchema across every StoredTimelineItem kind and optional metadata", () => {
    const full = baseTimeline(
      [
        {
          id: "u-1",
          kind: "user_message",
          timestamp: TIMESTAMP,
          timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
          turnId: "turn-1",
          turnMetrics: [
            { label: "Cost", value: "$0.01", detail: "sonnet", tone: "ok" },
            { label: "Tokens", value: "1200" },
          ],
          clientMessageId: "client-1",
          messageId: "msg-1",
          text: "Hello",
          author: { accountId: "acct-1", label: "Mo", avatarRevision: "rev-1" },
        },
        {
          id: "a-1",
          kind: "assistant_message",
          timestamp: TIMESTAMP,
          timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
          messageId: "msg-2",
          text: "Hi there",
        },
        {
          id: "th-1",
          kind: "thought",
          timestamp: TIMESTAMP,
          timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 },
          text: "Thinking...",
          status: "ready",
        },
        {
          id: "td-1",
          kind: "todo_list",
          timestamp: TIMESTAMP,
          provider: "codex",
          items: [
            { text: "One", completed: false, id: "t1", status: "in_progress", activeForm: "Doing" },
            { text: "Two", completed: true },
          ],
          activity: { type: "created", count: 2 },
        },
        {
          id: "td-2",
          kind: "todo_list",
          timestamp: TIMESTAMP,
          provider: "claude",
          items: [{ text: "Two", completed: true, status: "completed" }],
          activity: { type: "completed", task: "Two" },
        },
        {
          id: "n-1",
          kind: "notification",
          timestamp: TIMESTAMP,
          sourceType: "error",
          level: "warning",
          message: "Heads up",
        },
        {
          id: "c-1",
          kind: "compaction",
          timestamp: TIMESTAMP,
          status: "completed",
          trigger: "auto",
          preTokens: 42000,
        },
        {
          id: "ps-1",
          kind: "provider_switch",
          timestamp: TIMESTAMP,
          fromProvider: "claude",
          toProvider: "codex",
          fromModel: "sonnet",
          toModel: null,
          fromSessionId: "s1",
          toSessionId: "s2",
          context: {
            includedItems: 10,
            truncated: true,
            charCount: 4000,
            budgetChars: 8000,
            omittedReasons: ["budget"],
          },
        },
        {
          id: "pl-1",
          kind: "plugin",
          timestamp: TIMESTAMP,
          pluginId: "demo.plugin",
          pluginItemId: "item-1",
          itemKind: "card",
          version: 1,
          data: {
            ok: true,
            count: 3,
            empty: null,
            label: "nested",
            list: [1, "two", false, null, { deep: [1, 2] }],
          },
        },
      ],
      {
        range: { epoch: "epoch-1", startSeq: 1, endSeq: 5, activeSegmentStartSeq: 2 },
        hasOlder: true,
        unsettledTurn: { turnId: "turn-1", startedAt: TIMESTAMP },
      },
    );

    const result = expectParity(full);
    expect(result.success).toBe(true);
  });

  it("matches StoredTimelineSchema across every tool_call status and detail variant", () => {
    const items = [
      toolCallItem(
        {
          type: "worktree_setup",
          worktreePath: "/repo/wt",
          branchName: "feat/x",
          log: "done",
          commands: [
            {
              index: 1,
              command: "npm ci",
              cwd: "/repo/wt",
              status: "completed",
              exitCode: 0,
              durationMs: 120,
            },
            {
              index: 2,
              command: "npm test",
              cwd: "/repo/wt",
              log: "ok",
              status: "running",
              exitCode: null,
            },
          ],
          truncated: false,
        },
        { status: "running", error: null },
      ),
      toolCallItem({
        type: "shell",
        command: "git status",
        cwd: "/repo",
        output: "clean",
        exitCode: 0,
      }),
      toolCallItem({
        type: "read",
        filePath: "src/index.ts",
        content: "export {};",
        offset: 1,
        limit: 50,
      }),
      toolCallItem({
        type: "edit",
        filePath: "src/index.ts",
        oldString: "a",
        newString: "b",
        unifiedDiff: "-a\n+b",
      }),
      toolCallItem({
        type: "write",
        filePath: "src/new.ts",
        content: "export const x = 1;",
      }),
      toolCallItem({
        type: "search",
        query: "StoredTimelineSchema",
        toolName: "grep",
        content: "matches",
        filePaths: ["a.ts", "b.ts"],
        webResults: [{ title: "Docs", url: "https://paseo.sh" }],
        annotations: ["note"],
        numFiles: 2,
        numMatches: 4,
        durationMs: 12,
        durationSeconds: 0.012,
        truncated: false,
        mode: "files_with_matches",
      }),
      toolCallItem({
        type: "fetch",
        url: "https://paseo.sh",
        prompt: "summarize",
        result: "ok",
        code: 200,
        codeText: "OK",
        bytes: 1024,
        durationMs: 55,
      }),
      toolCallItem({
        type: "sub_agent",
        subAgentType: "research",
        description: "inspect schema",
        childSessionId: "child-1",
        log: "",
        actions: [{ index: 1, toolName: "read", summary: "messages.ts" }],
      }),
      toolCallItem({
        type: "plain_text",
        label: "Peer",
        text: "Done",
        icon: "bot",
      }),
      toolCallItem({ type: "plan", text: "1. Do it" }),
      toolCallItem(
        { type: "unknown", input: { a: [1, true, null] }, output: "raw" },
        {
          status: "failed",
          error: { message: "boom", code: 500 },
          mcp: { server: "paseo", tool: "run" },
          metadata: { attempt: 2 },
          agentMessage: {
            event: "message",
            sender: {
              id: "agent-2",
              serverId: "server-1",
              title: "Lead",
            },
            text: "ping",
          },
        },
      ),
      toolCallItem({ type: "shell", command: "sleep 10" }, { status: "canceled", error: null }),
    ];

    const result = expectParity(baseTimeline(items, { range: null }));
    expect(result.success).toBe(true);
  });

  it("matches Zod key-stripping on plain objects and rejection on strict objects", () => {
    // Plain z.object() inside ToolCallTimelineItemPayloadSchema and UserMessageAuthorSchema strips extra keys.
    const withPlainExtraKeys = baseTimeline([
      {
        id: "u-1",
        kind: "user_message",
        timestamp: TIMESTAMP,
        text: "hi",
        author: { accountId: "a1", label: "Mo", unknownAuthorField: "strip-me" },
      },
      toolCallItem(
        { type: "shell", command: "ls", extraDetailKey: 123 },
        { extraToolKey: "strip-me" },
      ),
    ]);
    const stripped = expectParity(withPlainExtraKeys);
    expect(stripped.success).toBe(true);
    if (stripped.success) {
      expect(JSON.stringify(stripped.data)).not.toContain("unknownAuthorField");
      expect(JSON.stringify(stripped.data)).not.toContain("extraDetailKey");
      expect(JSON.stringify(stripped.data)).not.toContain("extraToolKey");
    }

    // Strict z.strictObject() surfaces must reject unknown keys identically to Zod.
    const strictRejections = [
      baseTimeline([], { extraTopLevel: true }),
      baseTimeline([], {
        range: { epoch: "e1", startSeq: 1, endSeq: 2, extraRangeKey: 1 },
      }),
      baseTimeline([], {
        unsettledTurn: { turnId: null, startedAt: null, extraTurnKey: 1 },
      }),
      baseTimeline([
        {
          id: "a-1",
          kind: "assistant_message",
          timestamp: TIMESTAMP,
          text: "ok",
          displayFragments: ["old-cache-format"],
        },
      ]),
      baseTimeline([
        {
          id: "a-1",
          kind: "assistant_message",
          timestamp: TIMESTAMP,
          timelineCursor: { epoch: "e1", seq: 1, anchorSeq: 1, extraCursorKey: true },
          text: "ok",
        },
      ]),
    ];

    for (const candidate of strictRejections) {
      const result = expectParity(candidate);
      expect(result.success).toBe(false);
    }
  });

  it("rejects malformed nested tool_call detail fields and invalid rows identically to Zod", () => {
    const invalidPayloads: unknown[] = [
      null,
      "not-an-object",
      baseTimeline([toolCallItem({ type: "search", query: "foo", filePaths: "not-an-array" })]),
      baseTimeline([
        toolCallItem({
          type: "search",
          query: "foo",
          webResults: [{ title: "Docs", url: 123 }],
        }),
      ]),
      baseTimeline([toolCallItem({ type: "shell", command: "ls", exitCode: "0" })]),
      baseTimeline([
        toolCallItem({
          type: "worktree_setup",
          worktreePath: "/wt",
          branchName: "b",
          log: "",
          commands: [{ index: 0, command: "npm", cwd: "/wt", status: "running", exitCode: null }],
        }),
      ]),
      baseTimeline([toolCallItem({ type: "plain_text", icon: "not_an_icon" })]),
      baseTimeline([
        toolCallItem({ type: "shell", command: "ls" }, { status: "failed", error: null }),
      ]),
      baseTimeline([
        toolCallItem(
          { type: "shell", command: "ls" },
          { status: "completed", error: "unexpected" },
        ),
      ]),
      baseTimeline([
        {
          id: "tc-wrong",
          kind: "tool_call",
          timestamp: TIMESTAMP,
          provider: "claude",
          item: { type: "assistant_message", text: "wrong payload type" },
        },
      ]),
      baseTimeline([
        {
          id: "bad-ts",
          kind: "assistant_message",
          timestamp: "not-an-iso-date",
          text: "hi",
        },
      ]),
      baseTimeline([
        {
          id: "bad-seq",
          kind: "assistant_message",
          timestamp: TIMESTAMP,
          timelineCursor: { epoch: "e1", seq: -1, anchorSeq: 0 },
          text: "hi",
        },
      ]),
      baseTimeline([
        {
          id: "float-seq",
          kind: "assistant_message",
          timestamp: TIMESTAMP,
          timelineCursor: { epoch: "e1", seq: 1.5, anchorSeq: 1 },
          text: "hi",
        },
      ]),
      baseTimeline([
        {
          id: "bad-plugin",
          kind: "plugin",
          timestamp: TIMESTAMP,
          pluginId: "demo",
          pluginItemId: "1",
          itemKind: "card",
          version: 0,
          data: { ok: true },
        },
      ]),
      baseTimeline([
        {
          id: "bad-plugin-data",
          kind: "plugin",
          timestamp: TIMESTAMP,
          pluginId: "demo",
          pluginItemId: "1",
          itemKind: "card",
          version: 1,
          data: { nested: [Number.NaN] },
        },
      ]),
    ];

    for (const candidate of invalidPayloads) {
      const result = expectParity(candidate);
      expect(result.success).toBe(false);
    }
  });

  it("keeps the generated validator compact and free of zod-aot runtime imports", async () => {
    const generatedPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "generated/stored-timeline.aot.ts",
    );
    const source = await readFile(generatedPath, "utf8");
    expect(source.length).toBeLessThan(512 * 1024);
    expect(source).not.toContain('from "zod-aot"');
  });
});
