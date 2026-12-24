import { ClaudeRuntimeSafety } from "./runtime-safety.js";
import type {
  HookCallback,
  Query,
  SDKMessage,
  SDKUserMessage,
  SessionCronSummary,
  StopHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import {
  AgentTurnStartCanceledError,
  type AgentSession,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";
import type { AgentTimelineRow } from "../../agent-manager.js";
import { projectTimelineRows } from "../../timeline-projection.js";
import { ClaudeAgentClient } from "./agent.js";
import { asInternals } from "../../../test-utils/class-mocks.js";
import { streamSession } from "../test-utils/session-stream-adapter.js";

/**
 * A backgrounded Task subagent emits NO frames carrying parent_tool_use_id — verified against
 * Claude Code 2.1.220. Everything keyed off that field therefore sees nothing for one: no
 * descriptor, no timeline, and a Task card in the parent transcript with no type or task on it.
 *
 * The task protocol still announces the subagent, so these assert that a background child is
 * visible on both surfaces from its declaration alone.
 */

const queryFactory = vi.fn();
const testTempDirs: string[] = [];

function writeWorkflowOutput(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "paseo-workflow-output-"));
  testTempDirs.push(directory);
  const outputPath = path.join(directory, "workflow.output");
  writeFileSync(
    outputPath,
    JSON.stringify({
      result: { report: "What Paseo is\nA local-first coding-agent environment." },
      script: "SECRET WORKFLOW SOURCE",
      workflowProgress: [{ promptPreview: "SECRET CHILD PROMPT" }],
    }),
    "utf8",
  );
  return outputPath;
}

function buildQueryMock(events: unknown[]) {
  let index = 0;
  return {
    next: vi.fn(async () => {
      if (index >= events.length) return { done: true, value: undefined };
      const value = events[index];
      index += 1;
      return { done: false, value };
    }),
    interrupt: vi.fn(async () => undefined),
    return: vi.fn(async () => undefined),
    close: vi.fn(() => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => []),
    supportedCommands: vi.fn(async () => []),
    rewindFiles: vi.fn(async () => ({ canRewind: true })),
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

// No frame carries parent_tool_use_id: that is the defining shape of a background subagent.
const BACKGROUND_SUBAGENT_STREAM = [
  { type: "system", subtype: "init", session_id: "bg-session", permissionMode: "default" },
  {
    type: "system",
    subtype: "task_started",
    task_id: "aa482d02957fe96c8",
    tool_use_id: "toolu_01TVF5JXom1yoZVoiaEWAoUV",
    task_type: "local_agent",
    subagent_type: "general-purpose",
    description: "Reply with banana",
    prompt: "Reply with just the word: banana",
  },
  {
    type: "system",
    subtype: "task_updated",
    task_id: "aa482d02957fe96c8",
    patch: { status: "completed" },
  },
  {
    type: "result",
    subtype: "success",
    usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
    total_cost_usd: 0,
  },
];

async function collectUntilTerminal(
  stream: AsyncGenerator<AgentStreamEvent>,
): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    ) {
      break;
    }
  }
  return events;
}

async function collectTimelineAcrossTurns(
  session: AgentSession,
  prompt: string,
  turnCount: number,
): Promise<AgentTimelineRow[]> {
  const rows: AgentTimelineRow[] = [];
  let currentTurnId: string | undefined;
  let completedTurns = 0;
  let unsubscribe = () => {};
  const turnsCompleted = new Promise<void>((resolve) => {
    unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_started") currentTurnId = event.turnId;
      if (event.type === "timeline") {
        rows.push({
          seq: rows.length + 1,
          timestamp: new Date(Date.UTC(2026, 9, 4, 0, 0, rows.length)).toISOString(),
          item: event.item,
          ...((event.turnId ?? currentTurnId) ? { turnId: event.turnId ?? currentTurnId } : {}),
        });
      }
      if (event.type === "turn_completed" && ++completedTurns === turnCount) resolve();
    });
  });
  try {
    await session.startTurn(prompt);
    await turnsCompleted;
    return rows;
  } finally {
    unsubscribe();
    await session.close();
  }
}

describe("background Claude subagents", () => {
  afterEach(() => {
    queryFactory.mockReset();
    for (const directory of testTempDirs.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  async function runStream(): Promise<AgentStreamEvent[]> {
    queryFactory.mockImplementation(() => buildQueryMock(BACKGROUND_SUBAGENT_STREAM));
    const session = await new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd() });
    const events = await collectUntilTerminal(streamSession(session, "delegate work"));
    await session.close();
    return events;
  }

  test("appears in the subagents track despite emitting no sidechain frames", async () => {
    const upserts = (await runStream())
      .filter((event) => event.type === "provider_subagent")
      .map((event) => event.event)
      .filter((event) => event.type === "upsert");

    expect(upserts[0]).toMatchObject({
      id: "toolu_01TVF5JXom1yoZVoiaEWAoUV",
      toolCallId: "toolu_01TVF5JXom1yoZVoiaEWAoUV",
      title: "general-purpose",
      description: "Reply with banana",
    });
    expect(upserts.at(-1)).toMatchObject({ status: "completed" });
  });

  test("opens the child timeline with the prompt it was given", async () => {
    const firstTimelineItem = (await runStream())
      .filter((event) => event.type === "provider_subagent")
      .map((event) => event.event)
      .find((event) => event.type === "timeline");

    expect(firstTimelineItem).toMatchObject({
      id: "toolu_01TVF5JXom1yoZVoiaEWAoUV",
      item: { type: "user_message", text: "Reply with just the word: banana" },
    });
  });

  test("exposes a workflow through the same provider-subagent stream as its child frames", async () => {
    const workflowOutputPath = writeWorkflowOutput();
    queryFactory.mockImplementation(() =>
      buildQueryMock([
        { type: "system", subtype: "init", session_id: "bg-session", permissionMode: "default" },
        {
          type: "assistant",
          message: {
            model: "claude-opus-5",
            content: [
              {
                type: "tool_use",
                id: "toolu_workflow",
                name: "Workflow",
                input: { workflow: "spec" },
              },
            ],
          },
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: "wf-1",
          tool_use_id: "toolu_workflow",
          task_type: "local_workflow",
          workflow_name: "spec",
          description: "Run the spec workflow",
        },
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_workflow",
                content:
                  "Workflow launched in background.\nTask ID: wf-1\nRun ID: wf-run-1\n\nYou will be notified when it completes.",
              },
            ],
          },
        },
        {
          type: "assistant",
          parent_tool_use_id: "toolu_workflow",
          message: { model: "claude-opus-5", content: [{ type: "text", text: "working" }] },
        },
        {
          type: "system",
          subtype: "task_updated",
          task_id: "wf-1",
          patch: { status: "completed" },
        },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "wf-1",
          tool_use_id: "toolu_workflow",
          status: "completed",
          summary: "Workflow completed",
          output_file: workflowOutputPath,
        },
        { type: "result", subtype: "success", usage: {}, total_cost_usd: 0 },
      ]),
    );
    const session = await new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd() });
    const events = await collectUntilTerminal(streamSession(session, "run the workflow"));
    await session.close();

    const providerEvents = events.filter((event) => event.type === "provider_subagent");
    expect(providerEvents[0]).toMatchObject({
      event: {
        type: "upsert",
        id: "toolu_workflow",
        title: "Workflow",
        description: "Run the spec workflow",
        status: "running",
      },
    });
    expect(providerEvents).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "timeline",
          id: "toolu_workflow",
          item: expect.objectContaining({ type: "assistant_message", text: "working" }),
        }),
      }),
    );
    expect(providerEvents).toContainEqual(
      expect.objectContaining({
        event: {
          type: "timeline",
          id: "toolu_workflow",
          item: {
            type: "assistant_message",
            text: "What Paseo is\nA local-first coding-agent environment.",
          },
        },
      }),
    );
    expect(JSON.stringify(providerEvents)).not.toContain("SECRET WORKFLOW SOURCE");
    expect(JSON.stringify(providerEvents)).not.toContain("SECRET CHILD PROMPT");
    expect(providerEvents).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "upsert",
          id: "toolu_workflow",
          status: "completed",
        }),
      }),
    );

    const parentCardUpdates = events
      .filter((event) => event.type === "timeline")
      .map((event) => event.item)
      .filter((item) => item.type === "tool_call" && item.callId === "toolu_workflow");
    const rows: AgentTimelineRow[] = parentCardUpdates.map((item, index) => ({
      seq: index + 1,
      timestamp: `2026-08-06T11:06:0${index}.000Z`,
      item,
    }));
    const projectedWorkflowCards = projectTimelineRows({ rows, mode: "projected" }).filter(
      (entry) => entry.item.type === "tool_call" && entry.item.callId === "toolu_workflow",
    );
    expect(projectedWorkflowCards).toHaveLength(1);
    expect(projectedWorkflowCards[0]?.item).toMatchObject({
      type: "tool_call",
      name: "Workflow",
      callId: "toolu_workflow",
    });
    expect(projectedWorkflowCards[0]?.item).not.toMatchObject({ detail: { type: "sub_agent" } });
    expect(
      events
        .filter((event) => event.type === "timeline")
        .map((event) => event.item)
        .find((item) => item.type === "tool_call" && item.name === "task_notification"),
    ).toBeUndefined();
  });

  test("labels the parent's Task card with the type and task", async () => {
    // Without this the card renders as a bare "Task": the tracker that normally supplies the
    // sub_agent detail never runs, because no frame carries parent_tool_use_id.
    const card = (await runStream())
      .filter((event) => event.type === "timeline")
      .map((event) => event.item)
      .find((item) => item.type === "tool_call" && item.detail?.type === "sub_agent");

    expect(card).toMatchObject({
      type: "tool_call",
      callId: "toolu_01TVF5JXom1yoZVoiaEWAoUV",
      detail: {
        type: "sub_agent",
        subAgentType: "general-purpose",
        description: "Reply with banana",
      },
    });
  });

  test("keeps the Task card labeled when the child's frames arrive after its launch result", async () => {
    // Claude Code answers a background Agent call at once ("Agent launched") and only then streams
    // the child's frames, so they arrive after the parent's tool call has its result.
    queryFactory.mockImplementation(() =>
      buildQueryMock([
        { type: "system", subtype: "init", session_id: "bg-session", permissionMode: "default" },
        {
          type: "assistant",
          message: {
            model: "claude-haiku-4-5",
            content: [
              {
                type: "tool_use",
                id: "toolu_background",
                name: "Agent",
                input: {
                  subagent_type: "general-purpose",
                  description: "Count files here",
                  prompt: "Run ls and reply with the number of entries.",
                },
              },
            ],
          },
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: "bg-task",
          tool_use_id: "toolu_background",
          task_type: "local_agent",
          subagent_type: "general-purpose",
          description: "Count files here",
          prompt: "Run ls and reply with the number of entries.",
        },
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_background",
                content: "Async agent launched successfully.",
              },
            ],
          },
        },
        {
          type: "assistant",
          parent_tool_use_id: "toolu_background",
          message: {
            model: "claude-haiku-4-5",
            content: [
              {
                type: "tool_use",
                id: "toolu_ls",
                name: "Bash",
                input: { command: "ls -1", description: "List files" },
              },
            ],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "toolu_background",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_ls", content: "a\nb\nc" }],
          },
        },
        {
          type: "assistant",
          parent_tool_use_id: "toolu_background",
          message: { model: "claude-haiku-4-5", content: [{ type: "text", text: "3" }] },
        },
        {
          type: "system",
          subtype: "task_updated",
          task_id: "bg-task",
          patch: { status: "completed" },
        },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "bg-task",
          tool_use_id: "toolu_background",
          status: "completed",
        },
        { type: "result", subtype: "success", usage: {}, total_cost_usd: 0 },
      ]),
    );
    const session = await new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd() });
    const events = await collectUntilTerminal(streamSession(session, "delegate work"));
    await session.close();

    const rows: AgentTimelineRow[] = events
      .filter((event) => event.type === "timeline")
      .map((event, index) => ({
        seq: index + 1,
        timestamp: new Date(Date.UTC(2026, 9, 4, 0, 0, index)).toISOString(),
        item: event.item,
      }));
    const cards = projectTimelineRows({ rows, mode: "projected" })
      .map((entry) => entry.item)
      .filter((item) => item.type === "tool_call" && item.callId === "toolu_background");

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      status: "completed",
      detail: {
        type: "sub_agent",
        subAgentType: "general-purpose",
        description: "Count files here",
        log: "",
      },
    });
  });

  test.each(["before", "after"])(
    "keeps one Task card when child tools start %s the parent finishes",
    async (timing) => {
      // A child can stream across the main session's turn boundary. Claude opens the next
      // main-session turn with system/init; bare child frames do not open a turn.
      queryFactory.mockImplementation(() =>
        buildQueryMock([
          { type: "system", subtype: "init", session_id: "bg-session", permissionMode: "default" },
          {
            type: "assistant",
            message: {
              model: "claude-haiku-4-5",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_background",
                  name: "Agent",
                  input: {
                    subagent_type: "general-purpose",
                    description: "Count files here",
                    prompt: "Run ls and reply with the number of entries.",
                    run_in_background: true,
                  },
                },
              ],
            },
          },
          {
            type: "system",
            subtype: "task_started",
            task_id: "bg-task",
            tool_use_id: "toolu_background",
            task_type: "local_agent",
            subagent_type: "general-purpose",
            description: "Count files here",
            prompt: "Run ls and reply with the number of entries.",
          },
          {
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "toolu_background",
                  content: "Async agent launched successfully.",
                },
              ],
            },
          },
          ...(timing === "after"
            ? [
                { type: "result", subtype: "success", usage: {}, total_cost_usd: 0 },
                {
                  type: "system",
                  subtype: "init",
                  session_id: "bg-session",
                  permissionMode: "default",
                },
              ]
            : []),
          {
            type: "assistant",
            parent_tool_use_id: "toolu_background",
            message: {
              model: "claude-haiku-4-5",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_ls",
                  name: "Bash",
                  input: { command: "ls -1", description: "List files" },
                },
              ],
            },
          },
          ...(timing === "before"
            ? [
                { type: "result", subtype: "success", usage: {}, total_cost_usd: 0 },
                {
                  type: "system",
                  subtype: "init",
                  session_id: "bg-session",
                  permissionMode: "default",
                },
              ]
            : []),
          {
            type: "user",
            parent_tool_use_id: "toolu_background",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_ls", content: "a\nb\nc" }],
            },
          },
          {
            type: "assistant",
            parent_tool_use_id: "toolu_background",
            message: { model: "claude-haiku-4-5", content: [{ type: "text", text: "3" }] },
          },
          {
            type: "system",
            subtype: "task_updated",
            task_id: "bg-task",
            patch: { status: "completed" },
          },
          {
            type: "system",
            subtype: "task_notification",
            task_id: "bg-task",
            tool_use_id: "toolu_background",
            status: "completed",
          },
          { type: "result", subtype: "success", usage: {}, total_cost_usd: 0 },
        ]),
      );
      const session = await new ClaudeAgentClient({
        logger: createTestLogger(),
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      }).createSession({ provider: "claude", cwd: process.cwd() });
      const rows = await collectTimelineAcrossTurns(session, "delegate work", 2);

      const cards = projectTimelineRows({ rows, mode: "projected" })
        .map((entry) => entry.item)
        .filter((item) => item.type === "tool_call" && item.callId === "toolu_background");

      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        status: "completed",
        detail: {
          type: "sub_agent",
          subAgentType: "general-purpose",
          description: "Count files here",
          log: "",
        },
      });
    },
  );

  test.each([
    {
      source: "system task protocol",
      notification: {
        type: "system",
        subtype: "task_notification",
        task_id: "bash-task",
        tool_use_id: "toolu_bash",
        status: "completed",
        summary: "sleep 2; printf NESTED_BACKGROUND_SENTINEL",
      },
    },
    {
      source: "queued user envelope",
      notification: {
        type: "user",
        uuid: "bash-notification",
        message: {
          role: "user",
          content:
            "<task-notification>\n<task-id>bash-task</task-id>\n<tool-use-id>toolu_bash</tool-use-id>\n<status>completed</status>\n<summary>sleep 2; printf NESTED_BACKGROUND_SENTINEL</summary>\n</task-notification>",
        },
      },
    },
  ])(
    "routes a child-owned background notification from $source to that child's timeline",
    async ({ notification }) => {
      queryFactory.mockImplementation(() =>
        buildQueryMock([
          { type: "system", subtype: "init", session_id: "nested-session" },
          {
            type: "system",
            subtype: "task_started",
            task_id: "direct-task",
            tool_use_id: "toolu_direct",
            task_type: "local_agent",
            subagent_type: "general-purpose",
            description: "Run a background command",
            spawn_depth: 1,
          },
          {
            type: "assistant",
            parent_tool_use_id: "toolu_direct",
            message: {
              model: "claude-sonnet-5",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_bash",
                  name: "Bash",
                  input: { command: "sleep 2; printf NESTED_BACKGROUND_SENTINEL" },
                },
              ],
            },
          },
          {
            type: "system",
            subtype: "task_started",
            task_id: "bash-task",
            tool_use_id: "toolu_bash",
            task_type: "local_bash",
            owned_by_subagent: true,
            is_backgrounded: true,
          },
          notification,
          { type: "result", subtype: "success", usage: {}, total_cost_usd: 0 },
        ]),
      );
      const session = await new ClaudeAgentClient({
        logger: createTestLogger(),
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      }).createSession({ provider: "claude", cwd: process.cwd() });
      const events = await collectUntilTerminal(streamSession(session, "delegate work"));
      await session.close();

      expect(
        events.filter(
          (event) =>
            event.type === "timeline" &&
            event.item.type === "tool_call" &&
            event.item.name === "task_notification",
        ),
      ).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "toolu_direct",
            item: expect.objectContaining({ type: "tool_call", name: "task_notification" }),
          }),
        }),
      );
    },
  );
});

test("Claude runtime safety protects silent shells, monitors and pending completion notifications", () => {
  const safety = new ClaudeRuntimeSafety();
  const observe = (message: unknown) => safety.observe(message as SDKMessage);
  expect(observe({ type: "system", subtype: "init", claude_code_version: "2.1.292" })).toEqual([]);
  expect(safety.canStopRuntime()).toBe(true);
  expect(
    observe({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "quiet-shell", task_type: "local_bash", description: "sleep 7200" },
        { task_id: "monitor", task_type: "local_bash", description: "watch build" },
        { task_id: "native-child", task_type: "local_agent", description: "research" },
      ],
    }),
  ).toEqual([
    { id: "quiet-shell", kind: "shell", description: "sleep 7200", canStop: true },
    { id: "monitor", kind: "shell", description: "watch build", canStop: true },
  ]);
  expect(safety.canStopRuntime()).toBe(false);
  observe({
    type: "system",
    subtype: "task_started",
    task_id: "monitor",
    tool_use_id: "tool-monitor",
  });
  expect(
    observe({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "tool-monitor", name: "Monitor" }] },
    })?.find((item) => item.id === "monitor")?.kind,
  ).toBe("monitor");
  expect(observe({ type: "system", subtype: "background_tasks_changed", tasks: [] })).toEqual([]);
  expect(safety.canStopRuntime()).toBe(false);
  for (const task_id of ["quiet-shell", "monitor"])
    observe({ type: "system", subtype: "task_notification", task_id });
  expect(safety.canStopRuntime()).toBe(false);
  observe({ type: "system", subtype: "task_notification", task_id: "native-child" });
  expect(safety.canStopRuntime()).toBe(true);
  safety.reset();
  observe({ type: "system", subtype: "init", claude_code_version: "2.1.220" });
  expect(safety.canStopRuntime()).toBe(false);
  observe({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  expect(safety.canStopRuntime()).toBe(true);
  safety.retire();
  expect(
    observe({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "late", task_type: "local_bash" }],
    }),
  ).toBeUndefined();
  safety.reset();
  expect(
    observe({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "new", task_type: "local_bash" }],
    }),
  ).toEqual([{ id: "new", kind: "shell", description: null, canStop: true }]);
});

test("emits inventory only when relevant observations change it", () => {
  const safety = new ClaudeRuntimeSafety();
  const observe = (message: unknown) => safety.observe(message as SDKMessage);
  expect(observe({ type: "system", subtype: "init", claude_code_version: "2.1.292" })).toEqual([]);
  expect(
    observe({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "m", task_type: "local_bash" }],
    }),
  ).toEqual([{ id: "m", kind: "shell", description: null, canStop: true }]);
  expect(
    observe({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "m", task_type: "local_bash" }],
    }),
  ).toBeUndefined();
  expect(
    observe({ type: "system", subtype: "task_started", task_id: "m", tool_use_id: "tool" }),
  ).toBeUndefined();
  expect(
    observe({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "tool", name: "Monitor" }] },
    }),
  ).toEqual([{ id: "m", kind: "monitor", description: null, canStop: true }]);
  expect(
    observe({ type: "assistant", message: { content: [{ type: "text", text: "streamed" }] } }),
  ).toBeUndefined();
  expect(
    observe({ type: "system", subtype: "task_started", task_id: "m", tool_use_id: "other" }),
  ).toEqual([{ id: "m", kind: "shell", description: null, canStop: true }]);
});

test("Claude runtime safety releases a process that has not been sent a turn", () => {
  const safety = new ClaudeRuntimeSafety();
  // A resumed process that only answered control requests never sends init.
  expect(safety.canStopRuntime()).toBe(true);
  safety.notePromptSent();
  expect(safety.canStopRuntime()).toBe(false);
  safety.observe({ type: "system", subtype: "init", claude_code_version: "2.1.292" } as SDKMessage);
  expect(safety.canStopRuntime()).toBe(true);
  safety.reset();
  expect(safety.canStopRuntime()).toBe(true);
  // A CLI without a roster that ran a turn may own background work.
  safety.observe({ type: "system", subtype: "init", claude_code_version: "2.1.220" } as SDKMessage);
  expect(safety.canStopRuntime()).toBe(false);
  safety.retire();
  expect(safety.canStopRuntime()).toBe(false);
});

test("Claude session started by a control request without a turn can stop its runtime", async () => {
  let launched = 0;
  const query = {
    next: () => new Promise<IteratorResult<SDKMessage>>(() => {}),
    return: async () => ({ done: true, value: undefined }),
    close: () => {},
    interrupt: async () => {},
    setPermissionMode: async () => {},
    setModel: async () => {},
    supportedModels: async () => [],
    supportedCommands: async () => [],
    [Symbol.asyncIterator]() {
      return this;
    },
  } as unknown as Query;
  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude/bin",
    queryFactory: ({ prompt }) => {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      launched++;
      return query;
    },
  }).createSession({ provider: "claude", cwd: process.cwd() });
  try {
    // Reopening a chat lists its commands, which launches Claude with no prompt.
    await session.listCommands!();
    expect(launched).toBe(1);
    expect(await session.canStopRuntime!()).toBe(true);
  } finally {
    await session.close();
  }
});

/** A Claude session whose SDK stream the test feeds one message at a time. */
async function createPumpedClaudeSession() {
  let wake: (() => void) | undefined;
  const channel = { closed: false };
  const queue: Array<{ message: SDKMessage; consumed(): void }> = [];
  const pump = (async function* () {
    while (!channel.closed) {
      const entry = queue.shift();
      if (!entry) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      yield entry.message;
      entry.consumed();
    }
  })();
  const push = (message: unknown) =>
    new Promise<void>((consumed) => {
      queue.push({ message: message as SDKMessage, consumed });
      wake?.();
    });
  const end = () => {
    channel.closed = true;
    wake?.();
  };
  let nativeInput!: AsyncIterator<SDKUserMessage>;
  let stopHook: HookCallback | undefined;
  let connected!: () => void;
  const connection = new Promise<void>((resolve) => {
    connected = resolve;
  });
  // The SDK Query is injected through the production adapter's existing launch port.
  const query = {
    next: () => pump.next(),
    return: async () => {
      end();
      return pump.return(undefined);
    },
    close: end,
    interrupt: async () => {},
    setPermissionMode: async () => {},
    setModel: async () => {},
    supportedModels: async () => [],
    supportedCommands: async () => [],
    [Symbol.asyncIterator]() {
      return this;
    },
  } as unknown as Query;
  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude/bin",
    queryFactory: ({ prompt, options }) => {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      nativeInput = prompt[Symbol.asyncIterator]();
      stopHook = options?.hooks?.Stop?.[0]?.hooks[0];
      connected();
      return query;
    },
  }).createSession({ provider: "claude", cwd: process.cwd() });
  const init = {
    type: "system",
    subtype: "init",
    session_id: "runtime-safety",
    claude_code_version: "2.1.292",
    permissionMode: "default",
  };
  const result = {
    type: "result",
    subtype: "success",
    usage: { input_tokens: 1, output_tokens: 1 },
    total_cost_usd: 0,
  };
  // A session-only cron lives in this process, and Claude reports it only to the Stop hook.
  const stop = (session_crons: SessionCronSummary[]) => {
    const stopInput: StopHookInput = {
      hook_event_name: "Stop",
      session_id: "runtime-safety",
      transcript_path: "",
      cwd: process.cwd(),
      stop_hook_active: false,
      session_crons,
    };
    return stopHook!(stopInput, undefined, { signal: new AbortController().signal });
  };
  /** Starts a foreground turn and returns once Claude has opened it. */
  async function startTurn(prompt: string) {
    const started = session.startTurn(prompt);
    await connection;
    const input = await nativeInput.next();
    await push({ type: "command_lifecycle", command_uuid: input.value.uuid, state: "started" });
    await started;
    await push(init);
  }
  return { session, push, stop, startTurn, init, result };
}

test("Claude delivers an autonomous reply after listing commands without a prompt", async () => {
  const { session, push, init, result } = await createPumpedClaudeSession();
  const events: AgentStreamEvent[] = [];
  const unsubscribe = session.subscribe((event) => events.push(event));
  try {
    await session.listCommands!();
    void push(init);
    void push({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Autonomous reply" }] },
    });
    void push(result);
    void push({ type: "system", subtype: "session_state_changed", state: "idle" });

    await expect
      .poll(() => events.filter((event) => event.type === "timeline"))
      .toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({ type: "assistant_message", text: "Autonomous reply" }),
        }),
      );
    await expect
      .poll(() => events.filter((event) => event.type === "turn_completed"))
      .toHaveLength(1);
  } finally {
    unsubscribe();
    await session.close();
  }
});

test("Claude session runtime safety observes pumped background work and autonomous replies", async () => {
  const { session, push, stop, startTurn, init, result } = await createPumpedClaudeSession();
  try {
    await startTurn("start background work");
    await push(result);
    expect(await session.canStopRuntime!()).toBe(true);
    await push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "monitor", task_type: "local_bash", description: "quiet monitor" }],
    });
    expect(await session.canStopRuntime!()).toBe(false);
    await push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    expect(await session.canStopRuntime!()).toBe(false);
    await push({
      type: "system",
      subtype: "task_notification",
      task_id: "monitor",
      status: "completed",
      output: "ready",
      summary: "ready",
    });
    // Completion can wake Claude autonomously after the foreground turn has ended.
    await push(init);
    expect(await session.canStopRuntime!()).toBe(false);
    await push(result);
    expect(await session.canStopRuntime!()).toBe(true);
    await stop([{ id: "99eb0b69", schedule: "0 */6 * * *", recurring: true, prompt: "say hi" }]);
    expect(await session.canStopRuntime!()).toBe(false);
    await stop([]);
    expect(await session.canStopRuntime!()).toBe(true);
  } finally {
    await session.close();
  }
});

test("Claude session reports a pending wakeup until the turn its background work starts", async () => {
  const { session, push, stop, startTurn, init, result } = await createPumpedClaudeSession();
  try {
    await startTurn("run the build in the background");
    await push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "build", task_type: "local_bash", description: "npm run build" }],
    });
    await push(result);
    expect(session.hasPendingWakeup!()).toBe(true);
    // Claude's order at wake-up: the notification, the empty roster, then the new turn.
    await push({
      type: "system",
      subtype: "task_notification",
      task_id: "build",
      status: "completed",
      output: "built",
      summary: "built",
    });
    await push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    expect(session.hasPendingWakeup!()).toBe(true);
    await push(init);
    expect(session.hasPendingWakeup!()).toBe(false);
    await push(result);
    expect(session.hasPendingWakeup!()).toBe(false);

    // A one-shot wakeup starts a turn by itself; a recurring cron never settles.
    const wakeup = { id: "wake", schedule: "30 14 26 11 *", recurring: false, prompt: "check" };
    const cron = { id: "cron", schedule: "0 */6 * * *", recurring: true, prompt: "say hi" };
    await stop([wakeup, cron]);
    expect(session.hasPendingWakeup!()).toBe(true);
    await stop([cron]);
    expect(session.hasPendingWakeup!()).toBe(false);
  } finally {
    await session.close();
  }
});

/**
 * A Claude process that never answers: nothing is pumped, so no `init`, no lifecycle and no
 * result. `cancelAsyncMessage` is the SDK's withdraw path for a prompt Claude has not taken yet.
 */
function createWithdrawableQuery() {
  let wake: (() => void) | undefined;
  const queue: SDKMessage[] = [];
  const channel = { closed: false };
  const pump = (async function* () {
    while (!channel.closed) {
      const message = queue.shift();
      if (!message) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      yield message;
    }
  })();
  const query = {
    next: () => pump.next(),
    return: async () => {
      channel.closed = true;
      wake?.();
      return pump.return(undefined);
    },
    close: () => {
      channel.closed = true;
      wake?.();
    },
    interrupt: vi.fn(async () => undefined),
    cancelAsyncMessage: vi.fn(async () => true),
    setPermissionMode: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => []),
    supportedCommands: vi.fn(async () => []),
    [Symbol.asyncIterator]() {
      return this;
    },
  } as unknown as Query & {
    interrupt: ReturnType<typeof vi.fn>;
    cancelAsyncMessage: ReturnType<typeof vi.fn>;
  };
  return {
    query,
    push: (message: unknown) => {
      queue.push(message as SDKMessage);
      wake?.();
    },
  };
}

async function createWithdrawableSession() {
  const withdrawn = createWithdrawableQuery();
  let nativeInput!: AsyncIterator<SDKUserMessage>;
  let connected!: () => void;
  const connection = new Promise<void>((resolve) => {
    connected = resolve;
  });
  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude/bin",
    queryFactory: ({ prompt }) => {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      nativeInput = prompt[Symbol.asyncIterator]();
      connected();
      return withdrawn.query;
    },
  }).createSession({ provider: "claude", cwd: process.cwd() });
  // The query starts on the first prompt, so the input iterator exists only from then on.
  return { session, withdrawn, connection, promptIterator: () => nativeInput };
}

interface SessionRuntimeInternals {
  mainTurnInFlight: boolean;
}

test("a prompt withdrawn before Claude starts leaves the runtime stoppable", async () => {
  const { session, withdrawn, connection, promptIterator } = await createWithdrawableSession();
  try {
    const startPromise = session.startTurn("hello");
    void startPromise.catch(() => undefined);
    await connection;
    const prompt = await promptIterator().next();
    // Claude never sent init, so it never started this prompt: the cancel withdraws it.
    await session.interrupt();
    await expect(startPromise).rejects.toBeInstanceOf(AgentTurnStartCanceledError);

    expect(withdrawn.query.cancelAsyncMessage).toHaveBeenCalledWith(prompt.value.uuid);
    expect(withdrawn.query.interrupt).not.toHaveBeenCalled();
    // A process that was sent a prompt and then withdrew it owns no background work, so idle
    // cleanup must be able to stop it.
    expect(await session.canStopRuntime!()).toBe(true);
  } finally {
    await session.close();
  }
});

test("a prompt Claude had already started keeps the runtime held after the cancel", async () => {
  const { session, withdrawn, connection, promptIterator } = await createWithdrawableSession();
  try {
    const startPromise = session.startTurn("hello");
    await connection;
    const prompt = await promptIterator().next();
    withdrawn.push({
      type: "command_lifecycle",
      command_uuid: prompt.value.uuid,
      state: "started",
    });
    await startPromise;
    await vi.waitFor(() =>
      expect(asInternals<SessionRuntimeInternals>(session).mainTurnInFlight).toBe(true),
    );

    await session.interrupt();

    // Nothing was left to withdraw, so the withdrawal must not clear the turn it never took.
    expect(withdrawn.query.cancelAsyncMessage).not.toHaveBeenCalled();
    expect(await session.canStopRuntime!()).toBe(false);
  } finally {
    await session.close();
  }
});

test("withdrawing a queued steer during a started turn before init keeps the runtime held", async () => {
  const { session, withdrawn, connection, promptIterator } = await createWithdrawableSession();
  try {
    const startPromise = session.startTurn("hello");
    await connection;
    const prompt = await promptIterator().next();
    withdrawn.push({
      type: "command_lifecycle",
      command_uuid: prompt.value.uuid,
      state: "started",
    });
    const { turnId } = await startPromise;
    await vi.waitFor(() =>
      expect(asInternals<SessionRuntimeInternals>(session).mainTurnInFlight).toBe(true),
    );
    const steer = await session.steerActiveTurn!("wait actually", { expectedTurnId: turnId });
    expect(steer.status).toBe("accepted");
    const steeredPrompt = await promptIterator().next();

    await session.interrupt();

    expect(withdrawn.query.cancelAsyncMessage).toHaveBeenCalledWith(steeredPrompt.value.uuid);
    expect(withdrawn.query.interrupt).toHaveBeenCalled();
    expect(await session.canStopRuntime!()).toBe(false);
  } finally {
    await session.close();
  }
});
