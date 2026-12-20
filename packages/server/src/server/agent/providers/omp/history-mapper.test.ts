import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { isolatePaseoHome } from "../../../../test-utils/isolated-paseo-home.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { streamOmpCoreHistory, type OmpCapturedUserMessageEntry } from "./message-history.js";
import type { OmpAgentMessage } from "./rpc-types.js";
import { FakeOmp } from "./test-utils/fake-omp.js";
import { OMP_HISTORY_MAPPER_HOOKS } from "./history-hooks.js";
import { readActiveOmpEntryChain, readOmpHistoryTodoState, streamOmpHistory } from "./history.js";

isolatePaseoHome();

async function collectHistory(
  messages: OmpAgentMessage[],
  userEntries: OmpCapturedUserMessageEntry[] = [],
): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  for await (const event of streamOmpCoreHistory(
    "omp",
    messages,
    userEntries,
    OMP_HISTORY_MAPPER_HOOKS,
  )) {
    events.push(event);
  }
  return events;
}

describe("OMP history mapper", () => {
  test("renders visible custom messages as completed tools with their type and content", async () => {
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
      {
        role: "custom",
        customType: "project-context",
        content: "Project instructions",
        display: true,
      },
    ]);
    expect(events.map((event) => event.item)).toEqual(
      [1, 2].map((index) => ({
        type: "tool_call",
        callId: `omp-custom-${index}`,
        name: "project-context",
        status: "completed",
        detail: { type: "plain_text", text: "Project instructions" },
        metadata: { synthetic: true, customType: "project-context" },
        error: null,
      })),
    );
  });

  test("replays stored intent on historical tool starts and results", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "intent-1",
            name: "read",
            arguments: { path: "file", i: "Inspect file." },
            intent: "Inspect file",
          },
          {
            type: "toolCall",
            id: "intent-2",
            name: "bash",
            arguments: { command: "false" },
            intent: "Check failure",
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "intent-1",
        toolName: "read",
        content: [{ type: "text", text: "contents" }],
      },
      {
        role: "toolResult",
        toolCallId: "intent-2",
        toolName: "bash",
        content: [{ type: "text", text: "failed" }],
        isError: true,
      },
    ]);
    expect(events.map((event) => event.item)).toMatchObject([
      { callId: "intent-1", status: "running", metadata: { intent: "Inspect file" } },
      { callId: "intent-2", status: "running", metadata: { intent: "Check failure" } },
      { callId: "intent-1", status: "completed", metadata: { intent: "Inspect file" } },
      { callId: "intent-2", status: "failed", metadata: { intent: "Check failure" } },
    ]);
  });

  test("does not replay a tool argument named i as intent", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "own-i", name: "search", arguments: { i: "ordinary input" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "own-i",
        toolName: "search",
        content: [{ type: "text", text: "found" }],
      },
    ]);
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.item).not.toHaveProperty("metadata");
    }
  });

  test("replays a web search details error as failed when OMP sets isError false", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "web-1", name: "web_search", arguments: { query: "Paseo" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "web-1",
        toolName: "web_search",
        content: [{ type: "text", text: "Error: All web search providers failed" }],
        details: {
          error: "All web search providers failed",
          response: { provider: "none", sources: [] },
        },
        isError: false,
      },
    ]);
    expect(events.at(-1)?.item).toMatchObject({
      type: "tool_call",
      status: "failed",
      error: "All web search providers failed",
    });
  });

  test("replays an OMP browser screenshot after its completed tool call", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "shot-1", name: "browser_screenshot", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "shot-1",
        toolName: "browser_screenshot",
        content: [
          { type: "text", text: "Captured browser screenshot (1x1)." },
          {
            type: "image",
            mimeType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
          },
        ],
      },
    ]);
    expect(events.map((event) => event.item)).toMatchObject([
      { type: "tool_call", status: "running" },
      { type: "tool_call", status: "completed" },
      { type: "assistant_message", text: expect.stringMatching(/!\[.*\]\(.*\.png\)/) },
    ]);
  });

  test("replays a browser screenshot stored in the OMP blob directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omp-screenshot-history-"));
    const sessionFile = join(directory, "session.jsonl");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      "base64",
    );
    const hash = createHash("sha256").update(png).digest("hex");
    try {
      await writeFile(join(directory, hash), png);
      await writeFile(
        sessionFile,
        [
          { type: "session", id: "session-1" },
          {
            type: "message",
            id: "capture",
            parentId: null,
            message: {
              role: "toolResult",
              toolCallId: "shot-1",
              toolName: "browser_screenshot",
              content: [
                { type: "text", text: "Captured browser screenshot (1x1)." },
                { type: "image", data: `blob:sha256:${hash}`, mimeType: "image/png" },
              ],
            },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      const events: AgentStreamEvent[] = [];
      for await (const event of streamOmpHistory({
        provider: "omp",
        sessionFile,
        blobDirectory: directory,
      })) {
        events.push(event);
      }
      expect(events.map((event) => event.item)).toMatchObject([
        { type: "tool_call", status: "completed" },
        { type: "assistant_message", text: expect.stringContaining(`${hash}.png`) },
      ]);
      const item = events[1]?.item;
      if (item?.type !== "assistant_message") throw new Error("Missing screenshot");
      const imagePath = item.text.match(/\(([^()]+)\)/)?.[1];
      if (!imagePath) throw new Error("Missing screenshot URL");
      expect(await readFile(new URL(imagePath))).toEqual(png);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("replays web search sources as web results", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "web-2", name: "web_search", arguments: { query: "View" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "web-2",
        toolName: "web_search",
        content: [
          { type: "text", text: "[1] View · React Native\n    https://reactnative.dev/docs/view" },
        ],
        details: {
          response: {
            provider: "exa",
            sources: [
              {
                title: "View · React Native",
                url: "https://reactnative.dev/docs/view",
                author: "N/A",
              },
            ],
          },
        },
        isError: false,
      },
    ]);
    expect(events.at(-1)?.item).toMatchObject({
      type: "tool_call",
      status: "completed",
      detail: {
        type: "search",
        query: "View",
        toolName: "web_search",
        webResults: [{ title: "View · React Native", url: "https://reactnative.dev/docs/view" }],
      },
    });
  });

  test("replays a Paseo browser tool result whose details error is an object", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "shot-1", name: "browser_screenshot", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "shot-1",
        toolName: "browser_screenshot",
        content: [{ type: "text", text: "The tab has not painted yet. Retry the screenshot." }],
        details: {
          ok: false,
          error: {
            code: "screenshot_no_frame",
            message: "The tab has not painted yet. Retry the screenshot.",
            retryable: true,
          },
        },
        isError: false,
      },
      { role: "assistant", content: [{ type: "text", text: "Retrying later." }] },
    ]);

    expect(events.map((event) => event.item)).toEqual([
      expect.objectContaining({ type: "tool_call", callId: "shot-1", status: "running" }),
      expect.objectContaining({
        type: "tool_call",
        callId: "shot-1",
        name: "browser_screenshot",
        detail: expect.objectContaining({
          type: "unknown",
          output: expect.objectContaining({
            details: expect.objectContaining({
              error: expect.objectContaining({ code: "screenshot_no_frame", retryable: true }),
            }),
          }),
        }),
      }),
      expect.objectContaining({ type: "assistant_message", text: "Retrying later." }),
    ]);
  });

  test("reports a failed tool's structured details error by its message", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "tabs-1", name: "browser_list_tabs", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "tabs-1",
        toolName: "browser_list_tabs",
        content: [],
        details: {
          ok: false,
          error: {
            code: "browser_no_host",
            message: "No browser automation host is connected.",
            retryable: true,
          },
        },
        isError: true,
      },
    ]);

    expect(events.at(-1)?.item).toMatchObject({
      type: "tool_call",
      status: "failed",
      error: "No browser automation host is connected.",
    });
  });

  test("ignores non-string persisted tool intents during journal replay", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omp-intent-history-"));
    try {
      const sessionFile = join(dir, "session.jsonl");
      await writeFile(
        sessionFile,
        [
          { type: "session", id: "root" },
          {
            type: "message",
            id: "assistant",
            parentId: "root",
            message: {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "valid",
                  name: "read",
                  arguments: { path: "file" },
                  intent: "Read file",
                },
                {
                  type: "toolCall",
                  id: "number",
                  name: "read",
                  arguments: { path: "file" },
                  intent: 42,
                },
                {
                  type: "toolCall",
                  id: "object",
                  name: "read",
                  arguments: { path: "file" },
                  intent: { text: "invalid" },
                },
              ],
            },
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n"),
      );
      const items: AgentStreamEvent["item"][] = [];
      for await (const event of streamOmpHistory({ sessionFile, provider: "omp" }))
        items.push(event.item);
      expect(items).toHaveLength(3);
      expect(items[0]).toMatchObject({ callId: "valid", metadata: { intent: "Read file" } });
      expect(items[1]).not.toHaveProperty("metadata");
      expect(items[2]).not.toHaveProperty("metadata");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("restores blocked and abandoned todo state from a session file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-todo-state-history-"));
    const sessionFile = join(dir, "session.jsonl");
    writeFileSync(
      sessionFile,
      [
        { type: "session", id: "root" },
        {
          type: "message",
          id: "todos",
          parentId: "root",
          message: {
            role: "toolResult",
            toolName: "todo",
            details: {
              phases: [
                {
                  name: "Tasks",
                  tasks: [
                    { content: "Wait for approval", status: "blocked", blocker: "review" },
                    { content: "Old route", status: "abandoned" },
                  ],
                },
              ],
            },
          },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    expect(await readOmpHistoryTodoState(sessionFile)).toEqual({
      type: "todo",
      items: [{ text: "Wait for approval (blocked: review)", status: "pending", completed: false }],
    });
  });

  test("hides persisted developer reminders and shows other developer messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-developer-history-"));
    const sessionFile = join(dir, "session.jsonl");
    writeFileSync(
      sessionFile,
      [
        { type: "session", id: "root" },
        {
          type: "message",
          id: "reminder",
          parentId: "root",
          message: {
            role: "developer",
            attribution: "agent",
            content: [
              {
                type: "text",
                text: "<system-reminder>\nContinue unfinished tasks\n</system-reminder>",
              },
            ],
          },
        },
        {
          type: "message",
          id: "other",
          parentId: "reminder",
          message: {
            role: "developer",
            content: [{ type: "text", text: "External instruction" }],
          },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    const events: AgentStreamEvent[] = [];
    for await (const event of streamOmpHistory({ sessionFile, provider: "omp" }))
      events.push(event);
    expect(events.map((event) => event.item)).toEqual([
      {
        type: "tool_call",
        callId: "omp-custom-1",
        name: "custom-message",
        status: "completed",
        detail: {
          type: "plain_text",
          text: "[developer] External instruction",
        },
        metadata: { synthetic: true, customType: "custom-message" },
        error: null,
      },
    ]);
  });

  test("replays a rule-violation run with the same rows the live timeline showed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-rule-reminder-history-"));
    const sessionFile = join(dir, "session.jsonl");
    writeFileSync(
      sessionFile,
      [
        { type: "session", id: "root" },
        {
          type: "message",
          id: "prompt",
          parentId: "root",
          message: {
            role: "user",
            content: "Read @notes.md, then write tiny.ts",
          },
        },
        {
          type: "message",
          id: "mention",
          parentId: "prompt",
          message: {
            role: "fileMention",
            files: [
              {
                path: "notes.md",
                content: "[notes.md#468D]\n1:# notes",
                lineCount: 1,
              },
            ],
          },
        },
        {
          type: "ttsr_injection",
          id: "injection",
          parentId: "mention",
          injectedRules: ["ts-no-tiny-functions"],
        },
        {
          type: "message",
          id: "rule-reminder",
          parentId: "injection",
          message: {
            role: "developer",
            content: [
              {
                type: "text",
                text: '<system-reminder reason="rule_violation" rule="ts-no-tiny-functions" path="builtin-defaults:ts-no-tiny-functions">\nAvoid tiny functions.\n</system-reminder>',
              },
            ],
          },
        },
        {
          type: "message",
          id: "answer",
          parentId: "rule-reminder",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "FINAL_ANSWER" }],
          },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    const events: AgentStreamEvent[] = [];
    for await (const event of streamOmpHistory({
      sessionFile,
      provider: "omp",
    }))
      events.push(event);
    expect(events.map((event) => event.item)).toEqual([
      {
        type: "user_message",
        text: "Read @notes.md, then write tiny.ts",
        messageId: "prompt",
      },
      {
        type: "assistant_message",
        text: "FINAL_ANSWER",
        messageId: "omp-history-assistant-1",
      },
    ]);
  });

  test("coalesces replayed subagent poll calls by target set", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "poll-1", name: "subagent", arguments: { poll: ["job-a"] } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "poll-1",
        toolName: "subagent",
        content: [{ type: "text", text: "first poll" }],
      },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "poll-2", name: "subagent", arguments: { poll: ["job-a"] } },
          { type: "toolCall", id: "poll-3", name: "subagent", arguments: { poll: ["job-b"] } },
          {
            type: "toolCall",
            id: "spawn-1",
            name: "subagent",
            arguments: { spawn: [{ task: "go" }] },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "poll-2",
        toolName: "subagent",
        content: [{ type: "text", text: "second poll" }],
      },
      {
        role: "toolResult",
        toolCallId: "poll-3",
        toolName: "subagent",
        content: [{ type: "text", text: "other poll" }],
      },
      {
        role: "toolResult",
        toolCallId: "spawn-1",
        toolName: "subagent",
        content: [{ type: "text", text: "spawned" }],
      },
    ]);

    expect(
      events.map((event) => (event.item.type === "tool_call" ? event.item.callId : null)),
    ).toEqual([
      "omp-poll:job-a",
      "omp-poll:job-a",
      "omp-poll:job-a",
      "omp-poll:job-b",
      "spawn-1",
      "omp-poll:job-a",
      "omp-poll:job-b",
      "spawn-1",
    ]);
  });

  test("maps replayed OMP system-notice custom messages to notifications", async () => {
    const notice = [
      "<system-notice>",
      "Background job DocsSmokeTwo has completed. Resume your work using the result below.",
      '<task-result id="DocsSmokeTwo" agent="explore" status="completed" duration="21.6s">',
      "<output>done</output>",
      "</task-result>",
      "</system-notice>",
    ].join("\n");

    await expect(
      collectHistory(
        [
          { role: "user", content: "first prompt" },
          { role: "custom", content: notice },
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
        provider: "omp",
        item: {
          type: "user_message",
          text: "first prompt",
          messageId: "entry-user-1",
        },
      },
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "notification",
          level: "info",
          message: "Background job DocsSmokeTwo completed",
        },
      },
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "user_message",
          text: "second prompt",
          messageId: "entry-user-2",
        },
      },
    ]);
  });

  test("renders replayed OMP advisor messages as synthetic tool-call blocks", async () => {
    await expect(
      collectHistory([
        {
          role: "custom",
          content: [
            {
              type: "text",
              text: '<advisory severity="blocker">Add an authorization check.</advisory>',
            },
          ],
          customType: "advisor",
          id: "advisor-message-1",
          display: true,
          details: {
            notes: [
              {
                note: "Add an authorization check.",
                severity: "blocker",
                advisor: "security",
              },
              { note: "Exercise the failure path.", severity: "concern" },
            ],
          },
        },
      ]),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "tool_call",
          callId: "omp-advisor:advisor-message-1",
          name: "advisor",
          status: "completed",
          detail: {
            type: "plain_text",
            label: "Advisor · 2 notes · 1 blocker",
            text: "[blocker] [security] Add an authorization check.\n\n[concern] Exercise the failure path.",
            icon: "brain",
          },
          metadata: {
            synthetic: true,
            source: "omp_advisor",
            noteCount: 2,
            blockerCount: 1,
          },
          error: null,
        },
      },
    ]);
  });

  test("omits replayed custom messages only when display is false", async () => {
    await expect(
      collectHistory(
        [
          { role: "user", content: "first prompt" },
          { role: "custom", content: "hidden reminder", display: false },
          { role: "custom", content: "visible explicit custom", display: true },
          { role: "custom", content: "visible legacy custom" },
          {
            role: "assistant",
            content: [{ type: "text", text: "assistant reply" }],
            responseId: "assistant-history",
          },
        ],
        [{ id: "entry-user-1", text: "first prompt" }],
      ),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "user_message",
          text: "first prompt",
          messageId: "entry-user-1",
        },
      },
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "tool_call",
          callId: "omp-custom-1",
          name: "custom-message",
          status: "completed",
          detail: { type: "plain_text", text: "visible explicit custom" },
          metadata: { synthetic: true, customType: "custom-message" },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "tool_call",
          callId: "omp-custom-2",
          name: "custom-message",
          status: "completed",
          detail: { type: "plain_text", text: "visible legacy custom" },
          metadata: { synthetic: true, customType: "custom-message" },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "assistant_message",
          text: "assistant reply",
          messageId: "assistant-history",
        },
      },
    ]);
  });

  test("suppresses replayed raw todo tool calls through the OMP detail hook", async () => {
    await expect(
      collectHistory([
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "view" } }],
        },
        {
          role: "toolResult",
          toolCallId: "todo-1",
          toolName: "todo",
          content: [{ type: "text", text: "todos" }],
        },
      ]),
    ).resolves.toEqual([]);
  });

  test("replays task tool results as static sub-agent details", async () => {
    await expect(
      collectHistory([
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "task-1",
              name: "task",
              arguments: { agent: "explore", description: "Inspect files" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "task-1",
          toolName: "task",
          content: [{ type: "text", text: "done\ntranscript: /tmp/omp-task/Explore.jsonl" }],
        },
      ]),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "tool_call",
          callId: "task-1",
          name: "task",
          status: "running",
          detail: {
            type: "sub_agent",
            subAgentType: "explore",
            description: "Inspect files",
            log: "",
          },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "tool_call",
          callId: "task-1",
          name: "task",
          status: "completed",
          detail: {
            type: "sub_agent",
            subAgentType: "explore",
            description: "Inspect files",
            childSessionId: "/tmp/omp-task/Explore.jsonl",
            log: "",
          },
          error: null,
        },
      },
    ]);
  });
  test("replays OMP 17 xd writes as the executed inner tool", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "xd-write-call",
            name: "write",
            arguments: {
              path: "xd://browser",
              content: '{"action":"open","name":"docs","url":"https://example.com"}',
            },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "xd-write-call",
        toolName: "write",
        content: [{ type: "text", text: "Opened Example Domain" }],
        details: {
          xdev: {
            tool: "browser",
            mode: "execute",
            args: { action: "open", name: "docs", url: "https://example.com" },
            inner: { action: "open", name: "docs", url: "https://example.com" },
          },
        },
      } as OmpAgentMessage,
    ]);

    expect(events.at(-1)).toMatchObject({
      item: {
        type: "tool_call",
        callId: "xd-write-call",
        name: "browser",
        status: "completed",
        detail: {
          type: "unknown",
          input: { action: "open", name: "docs", url: "https://example.com" },
          output: {
            content: [{ type: "text", text: "Opened Example Domain" }],
            details: { action: "open", name: "docs", url: "https://example.com" },
          },
        },
      },
    });
    // The running row must share the completed row's detail type, or the timeline merge keeps
    // the running detail and drops the result.
    expect(
      events.flatMap((event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.callId === "xd-write-call"
          ? [event.item.detail.type]
          : [],
      ),
    ).toEqual(["plain_text", "unknown"]);
  });

  test("maps only the active JSONL chain with native user ids and visible unknown roles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-history-"));
    const sessionFile = join(dir, "session.jsonl");
    writeFileSync(
      sessionFile,
      [
        { type: "session", id: "root", parentId: null },
        {
          type: "message",
          id: "user-old",
          parentId: "root",
          message: { role: "user", content: "old branch" },
        },
        {
          type: "message",
          id: "assistant-old",
          parentId: "user-old",
          message: { role: "assistant", content: [{ type: "text", text: "old answer" }] },
        },
        {
          type: "session_init",
          id: "init-active",
          parentId: "root",
          systemPrompt: "must stay hidden",
        },
        {
          type: "message",
          id: "system-active",
          parentId: "init-active",
          message: { role: "system", content: "secret system prompt" },
        },
        {
          type: "message",
          id: "user-active",
          parentId: "system-active",
          message: { role: "user", content: "active branch" },
        },
        {
          type: "title",
          id: "title-control",
          parentId: "user-active",
          title: "Updated title",
        },
        {
          type: "custom",
          customType: "tool_execution_start",
          id: "custom-control",
          parentId: "title-control",
          data: { toolName: "task" },
        },
        {
          type: "tool_execution_start",
          id: "tool-control",
          parentId: "custom-control",
          command: "secret internal command",
        },
        {
          type: "future_control",
          id: "unknown-active",
          parentId: "tool-control",
          secret: "must not stringify",
        },
        {
          type: "message",
          id: "developer-active",
          parentId: "unknown-active",
          message: { role: "developer", content: "developer note" },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );

    const events: AgentStreamEvent[] = [];
    for await (const event of streamOmpHistory({ sessionFile, provider: "omp" })) {
      events.push(event);
    }
    expect(events.map((event) => event.item)).toEqual([
      { type: "user_message", text: "active branch", messageId: "user-active" },
      {
        type: "tool_call",
        callId: "omp-custom-1",
        name: "custom-message",
        status: "completed",
        detail: {
          type: "plain_text",
          text: "[future_control] Unsupported history record",
        },
        metadata: { synthetic: true, customType: "custom-message" },
        error: null,
      },
      {
        type: "tool_call",
        callId: "omp-custom-2",
        name: "custom-message",
        status: "completed",
        detail: { type: "plain_text", text: "[developer] developer note" },
        metadata: { synthetic: true, customType: "custom-message" },
        error: null,
      },
    ]);

    const omp = new FakeOmp();
    const runtimeSession = await omp.startSession({ cwd: dir });
    runtimeSession.activeBranchEntryId = "assistant-old";
    const selectedEvents: AgentStreamEvent[] = [];
    for await (const event of streamOmpHistory({
      sessionFile,
      runtimeSession,
      provider: "omp",
    })) {
      selectedEvents.push(event);
    }
    expect(
      selectedEvents.flatMap((event) => (event.type === "timeline" ? [event.item] : [])),
    ).toEqual([
      { type: "user_message", text: "old branch", messageId: "user-old" },
      {
        type: "assistant_message",
        text: "old answer",
        messageId: "omp-history-assistant-1",
      },
    ]);
  });

  test("replays a compaction entry as a completed compaction row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-compaction-history-"));
    const sessionFile = join(dir, "session.jsonl");
    writeFileSync(
      sessionFile,
      [
        { type: "session", id: "root", parentId: null },
        {
          type: "message",
          id: "answer-1",
          parentId: "root",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Before." }],
            responseId: "resp-1",
          },
        },
        {
          type: "compaction",
          id: "compaction-1",
          parentId: "answer-1",
          timestamp: "2026-10-05T04:31:19.537Z",
          summary: "## Goal\nSummary",
          shortSummary: "Summary",
          firstKeptEntryId: "answer-1",
          tokensBefore: 77611,
          tokensAfter: 37526,
          method: "snapcompact",
          details: { readFiles: [], modifiedFiles: [] },
          fromExtension: false,
        },
        {
          type: "message",
          id: "answer-2",
          parentId: "compaction-1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "After." }],
            responseId: "resp-2",
          },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );

    const events: AgentStreamEvent[] = [];
    for await (const event of streamOmpHistory({ sessionFile, provider: "omp" })) {
      if (event.type === "timeline") events.push(event);
    }
    expect(events.map((event) => event.item)).toEqual([
      { type: "assistant_message", text: "Before.", messageId: "resp-1" },
      { type: "compaction", status: "completed", preTokens: 77611 },
      { type: "assistant_message", text: "After.", messageId: "resp-2" },
    ]);
    expect(events[1]).toMatchObject({ type: "timeline", timestamp: "2026-10-05T04:31:19.537Z" });
  });

  // repro: getpaseo/paseo#6854 — OMP writes credential_pin between messages for OAuth account affinity
  test("ignores credential_pin control entries during history replay", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omp-credential-pin-history-"));
    const sessionFile = join(dir, "session.jsonl");
    try {
      await writeFile(
        sessionFile,
        [
          { type: "session", id: "root", parentId: null },
          {
            type: "message",
            id: "prompt-1",
            parentId: "root",
            message: { role: "user", content: "Check status" },
          },
          {
            type: "credential_pin",
            id: "pin-1",
            parentId: "prompt-1",
            timestamp: "2026-10-14T00:00:01.000Z",
            provider: "openai-codex",
            hash: "acct-scope-hash",
          },
          {
            type: "message",
            id: "answer-1",
            parentId: "pin-1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "All clear." }],
              responseId: "resp-1",
            },
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n"),
      );

      const events: AgentStreamEvent[] = [];
      for await (const event of streamOmpHistory({ sessionFile, provider: "omp" })) {
        events.push(event);
      }

      expect(events.map((event) => event.item)).toEqual([
        { type: "user_message", text: "Check status", messageId: "prompt-1" },
        { type: "assistant_message", text: "All clear.", messageId: "resp-1" },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("maps omp 18.1 custom_message entries like live custom messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-custom-message-history-"));
    const sessionFile = join(dir, "session.jsonl");
    const skillPrompt =
      '[IMPORTANT: User invoked the "commit" skill; follow its instructions. Full skill below.]\n\n# Commit';
    const ircMessage = "<irc>\n<from>worker-1</from>\n<message>ready for review</message>\n</irc>";
    writeFileSync(
      sessionFile,
      [
        { type: "session", id: "root", parentId: null },
        {
          type: "message",
          id: "answer-1",
          parentId: "root",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Done." }],
            responseId: "resp-1",
          },
        },
        {
          type: "custom_message",
          customType: "skill-prompt",
          content: skillPrompt,
          display: true,
          details: {
            name: "commit",
            path: "/home/me/.agents/skills/commit/SKILL.md",
            lineCount: 12,
          },
          attribution: "user",
          id: "skill-1",
          parentId: "answer-1",
          timestamp: "2026-09-13T13:11:35.811Z",
        },
        {
          type: "custom_message",
          customType: "irc:incoming",
          content: ircMessage,
          display: true,
          details: { from: "worker-1", message: "ready for review" },
          attribution: "user",
          id: "irc-1",
          parentId: "skill-1",
          timestamp: "2026-09-13T13:11:36.811Z",
        },
        {
          type: "custom_message",
          customType: "hidden-reminder",
          content: "must stay hidden",
          display: false,
          attribution: "user",
          id: "hidden-1",
          parentId: "irc-1",
          timestamp: "2026-09-13T13:11:37.811Z",
        },
        {
          type: "custom_message",
          customType: "legacy-no-display",
          content: "visible without display flag",
          attribution: "user",
          id: "legacy-1",
          parentId: "hidden-1",
          timestamp: "2026-09-13T13:11:38.811Z",
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );

    const events: AgentStreamEvent[] = [];
    for await (const event of streamOmpHistory({ sessionFile, provider: "omp" })) {
      events.push(event);
    }
    expect(events.map((event) => event.item)).toEqual([
      { type: "assistant_message", text: "Done.", messageId: "resp-1" },
      { type: "user_message", text: "/skill:commit", messageId: "omp-custom-skill-1-user" },
      {
        type: "tool_call",
        callId: "omp-custom-irc-1",
        name: "irc:incoming",
        status: "completed",
        detail: { type: "plain_text", text: ircMessage },
        metadata: {
          synthetic: true,
          customType: "irc:incoming",
          details: { from: "worker-1", message: "ready for review" },
        },
        error: null,
      },
      {
        type: "tool_call",
        callId: "omp-custom-legacy-1",
        name: "legacy-no-display",
        status: "completed",
        detail: {
          type: "plain_text",
          text: "visible without display flag",
        },
        metadata: { synthetic: true, customType: "legacy-no-display" },
        error: null,
      },
    ]);
  });

  test("synthesises the typed /skill bubble only for user-attributed skill prompts", async () => {
    await expect(
      collectHistory([
        {
          role: "custom",
          content: '[IMPORTANT: User invoked the "improve" skill; follow its instructions.]',
          customType: "skill-prompt",
          display: true,
          details: {
            name: "improve",
            path: "/home/me/.agents/skills/improve/SKILL.md",
            lineCount: 9,
            args: "tests",
          },
          attribution: "user",
          id: "skill-args",
        },
        {
          role: "custom",
          content: '[IMPORTANT: Agent invoked the "improve" skill.]',
          customType: "skill-prompt",
          display: true,
          details: {
            name: "improve",
            path: "/home/me/.agents/skills/improve/SKILL.md",
            lineCount: 9,
          },
          attribution: "agent",
          id: "skill-agent",
        },
        {
          role: "custom",
          content: "<irc>\n<from>worker-1</from>\n<message>hi</message>\n</irc>",
          customType: "irc:incoming",
          display: true,
          details: { from: "worker-1", message: "hi" },
          attribution: "user",
          id: "irc-user",
        },
      ]),
    ).resolves.toEqual([
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "user_message",
          text: "/skill:improve tests",
          messageId: "omp-custom-skill-args-user",
        },
      },
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "tool_call",
          callId: "omp-custom-skill-agent",
          name: "skill-prompt",
          status: "completed",
          detail: {
            type: "plain_text",
            text: '[IMPORTANT: Agent invoked the "improve" skill.]',
          },
          metadata: {
            synthetic: true,
            customType: "skill-prompt",
            details: {
              name: "improve",
              path: "/home/me/.agents/skills/improve/SKILL.md",
              lineCount: 9,
            },
          },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "omp",
        item: {
          type: "tool_call",
          callId: "omp-custom-irc-user",
          name: "irc:incoming",
          status: "completed",
          detail: {
            type: "plain_text",
            text: "<irc>\n<from>worker-1</from>\n<message>hi</message>\n</irc>",
          },
          metadata: {
            synthetic: true,
            customType: "irc:incoming",
            details: { from: "worker-1", message: "hi" },
          },
          error: null,
        },
      },
    ]);
  });

  test("rehydrates structured batch and nested task transcripts with stable status and time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-subagent-history-"));
    const parentFile = join(dir, "parent.jsonl");
    const parentStem = parentFile.slice(0, -".jsonl".length);
    const echoId = "EchoChild";
    const echoFile = join(parentStem, `${echoId}.jsonl`);
    const failedFile = join(parentStem, "FailedChild.jsonl");
    const abortedFile = join(parentStem, "AbortedChild.jsonl");
    const nestedFile = join(parentStem, echoId, "NestedChild.jsonl");
    mkdirSync(join(parentStem, echoId), { recursive: true });

    const writeEntries = (file: string, entries: object[]): void => {
      writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
    };
    writeEntries(nestedFile, [
      { type: "session", id: "nested-root", parentId: null, timestamp: "2026-07-07T03:00:00Z" },
      {
        type: "message",
        id: "nested-answer",
        parentId: "nested-root",
        timestamp: "2026-07-07T03:00:01Z",
        message: { role: "assistant", content: [{ type: "text", text: "Nested answer" }] },
      },
    ]);
    writeEntries(echoFile, [
      { type: "session", id: "echo-root", parentId: null, timestamp: "2026-07-07T02:00:00Z" },
      {
        type: "model_change",
        id: "echo-model",
        parentId: "echo-root",
        timestamp: "2026-07-07T02:00:00.500Z",
        provider: "openai-codex",
        modelId: "gpt-5.5",
      },
      {
        type: "message",
        id: "echo-answer",
        parentId: "echo-model",
        timestamp: "2026-07-07T02:00:01Z",
        message: { role: "assistant", content: [{ type: "text", text: "Found it" }] },
      },
      {
        type: "message",
        id: "nested-call",
        parentId: "echo-answer",
        timestamp: "2026-07-07T02:00:02Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "nested-task",
              name: "task",
              arguments: { agent: "task" },
            },
          ],
        },
      },
      {
        type: "message",
        id: "nested-result",
        parentId: "nested-call",
        timestamp: "2026-07-07T02:00:03Z",
        message: {
          role: "toolResult",
          toolCallId: "nested-task",
          toolName: "task",
          content: [{ type: "text", text: "nested done" }],
          details: { results: [{ id: "NestedChild", exitCode: 0 }] },
        },
      },
    ]);
    writeEntries(failedFile, [
      { type: "session", id: "failed-root", parentId: null, timestamp: "2026-07-07T04:00:00Z" },
    ]);
    writeEntries(abortedFile, [
      { type: "session", id: "aborted-root", parentId: null, timestamp: 1_752_000_000 },
    ]);
    writeEntries(parentFile, [
      { type: "session", id: "parent-root", parentId: null, timestamp: "2026-07-07T01:00:00Z" },
      {
        type: "message",
        id: "task-call",
        parentId: "parent-root",
        timestamp: "2026-07-07T01:00:01Z",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "task-1", name: "task", arguments: { agent: "task" } }],
        },
      },
      {
        type: "message",
        id: "task-result",
        parentId: "task-call",
        timestamp: "2026-07-07T01:00:02Z",
        message: {
          role: "toolResult",
          toolCallId: "task-1",
          toolName: "task",
          content: [{ type: "text", text: "batch done" }],
          details: {
            results: [
              { id: echoId, agent: "task", exitCode: 0 },
              { id: "FailedChild", exitCode: 2, error: "boom" },
              { id: "AbortedChild", aborted: true },
            ],
          },
        },
      },
    ]);

    const events: AgentStreamEvent[] = [];
    for await (const event of streamOmpHistory({ sessionFile: parentFile, provider: "omp" })) {
      events.push(event);
    }
    const subagentEvents = events.flatMap((event) =>
      event.type === "provider_subagent" ? [event.event] : [],
    );
    expect(subagentEvents).toContainEqual({
      type: "timeline",
      id: echoId,
      timestamp: "2026-07-07T02:00:01Z",
      item: {
        type: "assistant_message",
        text: "Found it",
        messageId: "omp-history-assistant-1",
      },
    });
    expect(subagentEvents).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        id: "NestedChild",
        timestamp: "2026-07-07T03:00:01Z",
      }),
    );
    expect(subagentEvents.filter((event) => event.type === "upsert")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: echoId,
          title: "task · gpt-5.5 (openai-codex)",
          status: "running",
          timestamp: "2026-07-07T02:00:00Z",
        }),
        expect.objectContaining({
          id: echoId,
          title: "task · gpt-5.5 (openai-codex)",
          status: "completed",
          timestamp: "2026-07-07T02:00:03Z",
        }),
        expect.objectContaining({ id: "FailedChild", status: "failed" }),
        expect.objectContaining({ id: "AbortedChild", status: "canceled" }),
        expect.objectContaining({ id: "NestedChild", status: "completed" }),
      ]),
    );
  });

  test("replays grep and semantic find results with their extracted text", async () => {
    const events = await collectHistory([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "grep-1",
            name: "grep",
            arguments: { pattern: "parseToolResult", path: "src" },
          },
          {
            type: "toolCall",
            id: "find-1",
            name: "find",
            arguments: { query: "handleToolResult", grep_keywords: ["parseToolResult"] },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "grep-1",
        toolName: "grep",
        content: [{ type: "text", text: "src/detail.ts:240:export function parseToolResult" }],
        details: { matchCount: 1, fileCount: 1, truncated: false },
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "find-1",
        toolName: "find",
        content: [{ type: "text", text: "src/agent.ts:1871:parseToolResult(event.result)" }],
        details: { matchCount: 1, fileCount: 1, truncated: false },
        isError: false,
      },
    ]);
    const details = events.flatMap((event) =>
      event.item.type === "tool_call" ? [event.item.detail] : [],
    );
    expect(details).toContainEqual({
      type: "search",
      query: "parseToolResult",
      toolName: "grep",
      content: "src/detail.ts:240:export function parseToolResult",
    });
    expect(details).toContainEqual({
      type: "search",
      query: "handleToolResult",
      toolName: "search",
      content: "src/agent.ts:1871:parseToolResult(event.result)",
    });
  });
});

test("indexes out-of-order branches, duplicate IDs and cycles before selecting history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "omp-history-branches-"));
  const sessionFile = join(directory, "session.jsonl");
  const root = { id: "root", parentId: null };
  const earlyLeaf = {
    id: "early",
    parentId: "root",
    message: { role: "user", content: "你好🌍".repeat(15000) },
  };
  const branch = { id: "branch", parentId: "root" };
  const active = { id: "active", parentId: "branch" };
  const duplicate = {
    id: "branch",
    parentId: "root",
    message: { role: "user", content: "replacement" },
  };
  try {
    await writeFile(
      sessionFile,
      [earlyLeaf, active, root, branch, duplicate]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + '\n{"id":',
    );
    // The final record is a branch ancestor, not the active leaf. Latest duplicate wins
    // when following parents; the invalid tail contributes neither a leaf nor a parent.
    await expect(readActiveOmpEntryChain(sessionFile)).resolves.toEqual([root, duplicate, active]);
    await expect(readActiveOmpEntryChain(sessionFile, "early")).resolves.toEqual([root, earlyLeaf]);
    await expect(readActiveOmpEntryChain(sessionFile, "missing")).resolves.toEqual([
      root,
      duplicate,
      active,
    ]);
    const cycle = [
      { id: "a", parentId: "b" },
      { id: "b", parentId: "a" },
    ];
    await writeFile(sessionFile, cycle.map((entry) => JSON.stringify(entry)).join("\n"));
    await expect(readActiveOmpEntryChain(sessionFile)).resolves.toEqual(cycle);
    await writeFile(sessionFile, "null\n{}\ninvalid\n");
    await expect(readActiveOmpEntryChain(sessionFile)).resolves.toEqual([]);
    await expect(readActiveOmpEntryChain(directory)).rejects.toMatchObject({ code: "EISDIR" });
    await expect(readActiveOmpEntryChain(join(directory, "missing"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readOmpHistoryTodoState(join(directory, "missing"))).resolves.toBeNull();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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
      content: [{ type: "text", text: "Missing path\n" }],
      isError: true,
    },
  ]);
  expect(events.at(-1)).toMatchObject({
    item: {
      status: "failed",
      error: "Missing path",
      detail: { type: "search", query: "needle", content: undefined },
    },
  });
});

test("retains grep matches distinct from an OMP failure", async () => {
  const events = await collectHistory([
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "partial", name: "grep", arguments: { pattern: "needle" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "partial",
      toolName: "grep",
      content: [{ type: "text", text: "file.ts:1:needle" }],
      details: { error: "Missing path" },
      isError: true,
    },
  ]);
  expect(events.at(-1)).toMatchObject({
    item: {
      status: "failed",
      error: "Missing path",
      detail: { type: "search", content: "file.ts:1:needle" },
    },
  });
});

test("readActiveOmpEntryChain preserves exact equivalence across abandoned branches, multi-chunk lines, CRLF, and malformed lines", async () => {
  const directory = await mkdtemp(join(tmpdir(), "omp-history-window-"));
  const sessionFile = join(directory, "session.jsonl");
  try {
    // 1. Branching transcript with >64 KiB abandoned branches separating active entries,
    //    plus a >128 KiB multi-chunk active entry containing multi-byte UTF-8 characters,
    //    CRLF line endings, blank lines, and malformed JSONL records.
    const root = {
      type: "message",
      id: "root",
      parentId: null,
      message: { role: "user", content: "root-prompt" },
    };
    const abandonedLargeA = Array.from({ length: 4 }, (_, index) => ({
      type: "message",
      id: `abandoned-a-${index}`,
      parentId: index === 0 ? "root" : `abandoned-a-${index - 1}`,
      message: { role: "assistant", content: `dead-branch-A-${index}-` + "αβγ".repeat(12_000) },
    }));
    const activeMid = {
      type: "message",
      id: "active-mid",
      parentId: "root",
      message: { role: "assistant", content: "mid-" + "你好🌍".repeat(20_000) },
    };
    const abandonedLargeB = Array.from({ length: 4 }, (_, index) => ({
      type: "message",
      id: `abandoned-b-${index}`,
      parentId: index === 0 ? "active-mid" : `abandoned-b-${index - 1}`,
      message: { role: "user", content: `dead-branch-B-${index}-` + "x".repeat(40_000) },
    }));
    const activeLeaf = {
      type: "message",
      id: "active-leaf",
      parentId: "active-mid",
      message: { role: "user", content: "final-active-turn" },
    };

    const rawLines = [
      JSON.stringify(root),
      "",
      "{malformed json line",
      ...abandonedLargeA.map((entry) => JSON.stringify(entry)),
      "12345",
      JSON.stringify(activeMid),
      ...abandonedLargeB.map((entry) => JSON.stringify(entry)),
      '{"noId":true}',
      JSON.stringify(activeLeaf),
    ];

    // Write with CRLF endings and a malformed partial trailing line (no trailing newline).
    await writeFile(sessionFile, rawLines.join("\r\n") + '\r\n{"id":"truncated"');

    await expect(readActiveOmpEntryChain(sessionFile)).resolves.toEqual([
      root,
      activeMid,
      activeLeaf,
    ]);
    await expect(readActiveOmpEntryChain(sessionFile, "abandoned-a-3")).resolves.toEqual([
      root,
      ...abandonedLargeA,
    ]);
    await expect(readActiveOmpEntryChain(sessionFile, "abandoned-b-2")).resolves.toEqual([
      root,
      activeMid,
      abandonedLargeB[0],
      abandonedLargeB[1],
      abandonedLargeB[2],
    ]);

    // 2. Final multi-chunk line with no trailing newline and exact 64 KiB chunk-boundary newline.
    const prefixEntry = {
      type: "message",
      id: "boundary-0",
      parentId: null,
      message: { role: "user", content: "a" },
    };
    const baseLen = Buffer.byteLength(JSON.stringify(prefixEntry));
    const padLen = 64 * 1024 - baseLen;
    const exactBoundaryEntry = {
      type: "message",
      id: "boundary-0",
      parentId: null,
      message: { role: "user", content: "a".repeat(padLen) },
    };
    // Ensure the newline after exactBoundaryEntry lands right on the 64 KiB chunk boundary.
    expect(Buffer.byteLength(JSON.stringify(exactBoundaryEntry))).toBe(64 * 1024 - 1);

    const trailingMultiChunk = {
      type: "message",
      id: "boundary-1",
      parentId: "boundary-0",
      message: { role: "assistant", content: "🚀漢字".repeat(25_000) },
    };
    await writeFile(
      sessionFile,
      `${JSON.stringify(exactBoundaryEntry)}\n${JSON.stringify(trailingMultiChunk)}`,
    );
    await expect(readActiveOmpEntryChain(sessionFile)).resolves.toEqual([
      exactBoundaryEntry,
      trailingMultiChunk,
    ]);

    // 3. Out-of-order entries with large abandoned gaps between windows.
    const oooRoot = { id: "ooo-root", parentId: null, message: { role: "user", content: "r" } };
    const oooChild = {
      id: "ooo-child",
      parentId: "ooo-root",
      message: { role: "assistant", content: "c" },
    };
    const oooLeaf = {
      id: "ooo-leaf",
      parentId: "ooo-child",
      message: { role: "user", content: "l" },
    };
    const filler1 = {
      id: "filler-1",
      parentId: "ooo-root",
      message: { role: "assistant", content: "f1".repeat(50_000) },
    };
    const filler2 = {
      id: "filler-2",
      parentId: "filler-1",
      message: { role: "assistant", content: "f2".repeat(50_000) },
    };
    await writeFile(
      sessionFile,
      [oooLeaf, filler1, oooRoot, filler2, oooChild]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    await expect(readActiveOmpEntryChain(sessionFile, "ooo-leaf")).resolves.toEqual([
      oooRoot,
      oooChild,
      oooLeaf,
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
