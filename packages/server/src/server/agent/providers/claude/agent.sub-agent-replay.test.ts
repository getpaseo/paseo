import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generateReplayCorpus, generateWorkflowReplayCorpus } from "./replay-memory.fixture.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { streamSession } from "../test-utils/session-stream-adapter.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDirSync } from "./project-dir.js";

/**
 * Replay coverage for provider subagents rebuilt from a persisted session.
 *
 * The live path had tests; this path did not, which is how its derivation drifted from the live
 * one. These exercise the real on-disk layout Claude Code writes.
 */

const TOOL_USE_ID = "toolu_01DgLoPMW9";
const AGENT_ID = "a1730a6215e1f5cf6";
const WORKFLOW_TOOL_USE_ID = "toolu_01XskpjeASyuFyXC5qsLHYps";
const WORKFLOW_RUN_ID = "wf_4a0af4f7-f56";

function parentEntry(content: unknown): string {
  return JSON.stringify({
    type: "assistant",
    sessionId: "replay-session",
    timestamp: "2026-07-26T06:27:47.034Z",
    message: { role: "assistant", content },
  });
}

function taskToolUse(): string {
  return parentEntry([
    {
      type: "tool_use",
      id: TOOL_USE_ID,
      name: "Task",
      input: { subagent_type: "general-purpose", description: "Summarize the docs" },
    },
  ]);
}

function taskToolResult(options: { isError?: boolean; mentionAgentId?: boolean } = {}): string {
  return JSON.stringify({
    type: "user",
    sessionId: "replay-session",
    timestamp: "2026-07-26T06:28:00.000Z",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: TOOL_USE_ID,
          content: options.mentionAgentId === false ? "done" : `agentId: ${AGENT_ID}\ndone`,
          is_error: options.isError === true,
        },
      ],
    },
  });
}

function sidechainEntry(options: { agentId?: string; stopReason?: string | null } = {}): string {
  return JSON.stringify({
    type: "assistant",
    isSidechain: true,
    agentId: options.agentId ?? AGENT_ID,
    sessionId: "replay-session",
    timestamp: "2026-07-26T06:27:50.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "summary of the docs" }],
      stop_reason: options.stopReason ?? null,
    },
  });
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

describe("ClaudeAgentSession persisted subagent replay", () => {
  const logger = createTestLogger();
  const queryFactory = vi.fn(() => {
    throw new Error("replay must not start a query");
  });
  let tempRoot: string;
  let cwd: string;
  let configDir: string;

  function writeParentSession(parentLines: string[]): string {
    const historyDir = claudeProjectDirSync(cwd, { configDir });
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "replay-session.jsonl"), parentLines.join("\n"));
    return path.join(historyDir, "replay-session", "subagents");
  }

  function writeSubagent(options: {
    subagentDir: string;
    agentId?: string;
    meta?: string | null;
    sidechainLines?: string[];
  }): void {
    const agentId = options.agentId ?? AGENT_ID;
    mkdirSync(options.subagentDir, { recursive: true });
    writeFileSync(
      path.join(options.subagentDir, `agent-${agentId}.jsonl`),
      (options.sidechainLines ?? [sidechainEntry({ agentId })]).join("\n"),
    );
    if (options.meta !== null && options.meta !== undefined) {
      writeFileSync(path.join(options.subagentDir, `agent-${agentId}.meta.json`), options.meta);
    }
  }

  function writeSession(options: {
    parentLines: string[];
    meta?: string | null;
    sidechainLines?: string[];
  }): void {
    writeSubagent({
      subagentDir: writeParentSession(options.parentLines),
      meta: options.meta,
      sidechainLines: options.sidechainLines,
    });
  }

  function writeWorkflowSession(
    status: string,
    options: {
      children?: { agentId: string; output: string; timestamp: string }[];
    } = {},
  ): void {
    const subagentDirectory = writeParentSession([
      parentEntry([
        {
          type: "tool_use",
          id: WORKFLOW_TOOL_USE_ID,
          name: "Workflow",
          input: { scriptPath: "/tmp/one-child.js", args: "{}" },
        },
      ]),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: WORKFLOW_TOOL_USE_ID,
              content: `Workflow launched in background.\nRun ID: ${WORKFLOW_RUN_ID}`,
            },
          ],
        },
      }),
      JSON.stringify({
        type: "system",
        subtype: "task_notification",
        task_id: WORKFLOW_RUN_ID,
        tool_use_id: WORKFLOW_TOOL_USE_ID,
        status: "completed",
        summary: "Workflow completed",
        output_file: "/tmp/workflow.output",
      }),
    ]);
    const workflowDirectory = path.join(path.dirname(subagentDirectory), "workflows");
    mkdirSync(workflowDirectory, { recursive: true });
    writeFileSync(
      path.join(workflowDirectory, `${WORKFLOW_RUN_ID}.json`),
      JSON.stringify({
        runId: WORKFLOW_RUN_ID,
        summary: "Verify the workflow row lifecycle",
        status,
        startTime: 1786003484150,
        timestamp: "2026-08-06T08:04:46.347Z",
        defaultModel: "claude-sonnet-5",
        totalTokens: 20_417,
      }),
    );
    for (const child of options.children ?? []) {
      const workflowChildDirectory = path.join(subagentDirectory, "workflows", WORKFLOW_RUN_ID);
      writeSubagent({
        subagentDir: workflowChildDirectory,
        agentId: child.agentId,
        meta: JSON.stringify({ agentType: "workflow-subagent", spawnDepth: 1 }),
        sidechainLines: [
          JSON.stringify({
            type: "user",
            isSidechain: true,
            agentId: child.agentId,
            sessionId: "replay-session",
            timestamp: child.timestamp,
            message: {
              role: "user",
              content: `Internal workflow prompt for ${child.agentId}`,
            },
          }),
          JSON.stringify({
            type: "assistant",
            isSidechain: true,
            agentId: child.agentId,
            sessionId: "replay-session",
            timestamp: child.timestamp,
            message: {
              role: "assistant",
              content: [{ type: "text", text: child.output }],
              stop_reason: "end_turn",
            },
          }),
        ],
      });
    }
  }

  function workflowNotificationContent(): string {
    return [
      "<task-notification>",
      `<task-id>workflow-task</task-id>`,
      `<tool-use-id>${WORKFLOW_TOOL_USE_ID}</tool-use-id>`,
      "<output-file>/tmp/workflow.output</output-file>",
      "<status>completed</status>",
      "<summary>Workflow completed</summary>",
      "</task-notification>",
    ].join("\n");
  }

  async function replayEvents(): Promise<AgentStreamEvent[]> {
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveVersion: async () => "2.1.220",
    });
    const session = await client.resumeSession(
      { provider: "claude", sessionId: "replay-session" },
      { cwd },
    );
    const events: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      events.push(event);
    }
    await session.close();
    return events;
  }

  async function replayDescriptors(): Promise<
    Extract<AgentStreamEvent, { type: "provider_subagent" }>[]
  > {
    return (await replayEvents()).filter((event) => event.type === "provider_subagent");
  }

  function upserts(events: Extract<AgentStreamEvent, { type: "provider_subagent" }>[]) {
    return events.map((e) => e.event).filter((e) => e.type === "upsert");
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "claude-subagent-replay-"));
    cwd = path.join(tempRoot, "repo");
    configDir = path.join(tempRoot, "claude-config");
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test.each(["system", "user", "queue-operation"] as const)(
    "restores nested background notification ownership from %s history",
    async (form) => {
      const nestedId = "toolu_nested";
      const bashId = "toolu_nested_bash";
      const timestamp = "2026-07-26T06:28:01.000Z";
      function notification(toolUseId: string) {
        const content = `<task-notification><task-id>${toolUseId}-task</task-id><tool-use-id>${toolUseId}</tool-use-id><status>completed</status><summary>Background command completed</summary></task-notification>`;
        const records = {
          system: {
            subtype: "task_notification",
            task_id: `${toolUseId}-task`,
            tool_use_id: toolUseId,
            status: "completed",
            summary: "Background command completed",
          },
          user: { uuid: `${toolUseId}-notification`, message: { role: "user", content } },
          "queue-operation": { operation: "enqueue", content },
        };
        return JSON.stringify({ type: form, timestamp, ...records[form] });
      }
      const subagentDir = writeParentSession([
        taskToolUse(),
        taskToolResult(),
        notification(bashId),
        notification("toolu_root_bash"),
        notification("toolu_orphan_bash"),
      ]);
      function toolEntry(agentId: string, id: string, name: string) {
        return JSON.stringify({
          type: "assistant",
          isSidechain: true,
          agentId,
          message: { role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] },
        });
      }
      writeSubagent({
        subagentDir,
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [toolEntry(AGENT_ID, nestedId, "Agent")],
      });
      writeSubagent({
        subagentDir,
        agentId: "nested-agent",
        meta: JSON.stringify({ toolUseId: nestedId }),
        sidechainLines: [toolEntry("nested-agent", bashId, "Bash")],
      });
      writeSubagent({
        subagentDir,
        agentId: "orphan-agent",
        meta: JSON.stringify({ toolUseId: "missing-parent-tool" }),
        sidechainLines: [toolEntry("orphan-agent", "toolu_orphan_bash", "Bash")],
      });

      const replayed = await replayEvents();
      const rootNotifications = replayed.flatMap((event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.name === "task_notification"
          ? [event.item.metadata?.toolUseId]
          : [],
      );
      expect(rootNotifications).toEqual(["toolu_root_bash", "toolu_orphan_bash"]);
      const childNotifications = replayed.flatMap((event) =>
        event.type === "provider_subagent" &&
        event.event.type === "timeline" &&
        event.event.item.type === "tool_call" &&
        event.event.item.name === "task_notification"
          ? [event.event]
          : [],
      );
      expect(childNotifications).toEqual([
        expect.objectContaining({
          id: nestedId,
          timestamp,
          item: expect.objectContaining({
            metadata: expect.objectContaining({ toolUseId: bashId }),
          }),
        }),
      ]);
    },
  );

  test("links a subagent to its Task call through the meta sidecar", async () => {
    writeSession({
      parentLines: [taskToolUse(), taskToolResult()],
      meta: JSON.stringify({
        agentType: "general-purpose",
        description: "Summarize the docs",
        toolUseId: TOOL_USE_ID,
        spawnDepth: 1,
      }),
    });

    const declared = upserts(await replayDescriptors())[0];
    expect(declared).toMatchObject({
      id: TOOL_USE_ID,
      toolCallId: TOOL_USE_ID,
      title: "general-purpose",
      description: "Summarize the docs",
    });
  });

  test("links through the meta sidecar even when the parent's tool_result is missing", async () => {
    // The regression the sidecar exists to fix: with no tool_result there is nothing to scrape,
    // and the subagent used to degrade to a generic title with no tool call attached.
    writeSession({
      parentLines: [taskToolUse()],
      meta: JSON.stringify({ toolUseId: TOOL_USE_ID, agentType: "Explore" }),
    });

    const declared = upserts(await replayDescriptors())[0];
    expect(declared).toMatchObject({ id: TOOL_USE_ID, toolCallId: TOOL_USE_ID });
    expect(declared).not.toMatchObject({ title: "Claude subagent" });
  });

  test("falls back to the legacy scrape when no meta sidecar exists", async () => {
    writeSession({ parentLines: [taskToolUse(), taskToolResult()], meta: null });

    const events = upserts(await replayDescriptors());
    expect(events[0]).toMatchObject({ id: TOOL_USE_ID, title: "general-purpose" });
    expect(events.at(-1)).toMatchObject({ status: "completed" });
  });

  test("carries a failed outcome through to the descriptor", async () => {
    writeSession({
      parentLines: [taskToolUse(), taskToolResult({ isError: true })],
      meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
    });

    expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "failed" });
  });

  test("fails a foreground Task whose session ended mid-call, and reads it without consuming the replay", async () => {
    // Shapes recorded from Claude Code 2.1.335: the daemon quit while the child was thinking, and
    // the next resume recorded an interrupted result in place of the Task's answer.
    const interrupted =
      "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]";
    writeSession({
      parentLines: [
        taskToolUse(),
        JSON.stringify({
          type: "user",
          isSidechain: false,
          sessionId: "replay-session",
          timestamp: "2026-07-26T06:30:00.000Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                content: interrupted,
                is_error: true,
                tool_use_id: TOOL_USE_ID,
              },
            ],
          },
          toolUseResult: interrupted,
          toolDenialKind: "interrupted",
        }),
      ],
      meta: JSON.stringify({
        agentType: "general-purpose",
        description: "Summarize the docs",
        toolUseId: TOOL_USE_ID,
        spawnDepth: 1,
        requestShape: "foreground",
      }),
      sidechainLines: [
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          agentId: AGENT_ID,
          sessionId: "replay-session",
          timestamp: "2026-07-26T06:28:30.000Z",
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: "Planning the summary.", signature: "sig" }],
            stop_reason: null,
          },
        }),
      ],
    });
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveVersion: async () => "2.1.335",
    });
    const session = await client.resumeSession(
      { provider: "claude", sessionId: "replay-session" },
      { cwd },
    );
    try {
      expect(session.readProviderSubagentHistory).toBeDefined();
      const read = await session.readProviderSubagentHistory!();
      expect(upserts([...read]).at(-1)).toMatchObject({ id: TOOL_USE_ID, status: "failed" });
      expect(await session.readProviderSubagentHistory!()).toEqual(read);

      const replayed: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) replayed.push(event);
      expect(replayed.filter((event) => event.type === "provider_subagent")).toEqual(read);
    } finally {
      await session.close();
    }
  });

  test("leaves a subagent running when the transcript records no outcome", async () => {
    writeSession({
      parentLines: [taskToolUse()],
      meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
    });

    // Asserted as "nothing terminal" rather than "every upsert says running": a subtitle-only
    // upsert carries no status, so presentation arriving after completion cannot revert a child.
    const statuses = upserts(await replayDescriptors()).map((event) => event.status);
    expect(statuses).not.toContain("completed");
    expect(statuses).not.toContain("failed");
    expect(statuses).toContain("running");
  });

  test("finishes a Task subagent from its own end_turn when the parent outcome is missing", async () => {
    writeSession({
      parentLines: [taskToolUse()],
      meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
      sidechainLines: [sidechainEntry({ stopReason: "end_turn" })],
    });

    expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
      id: TOOL_USE_ID,
      status: "completed",
    });
  });

  describe("a background subagent", () => {
    // Shapes recorded from Claude Code 2.1.x: the launch returns at once with an async result,
    // and a child stopped by an interrupt ends on the interrupt placeholder, not an end_turn.
    function backgroundLaunch({
      toolUseId = TOOL_USE_ID,
      agentId = AGENT_ID,
      name,
    }: { toolUseId?: string; agentId?: string; name?: string } = {}): string[] {
      return [
        parentEntry([
          {
            type: "tool_use",
            id: toolUseId,
            name: "Agent",
            input: {
              subagent_type: "general-purpose",
              ...(name ? { name } : {}),
              description: "probe sleeper",
              run_in_background: true,
            },
          },
        ]),
        JSON.stringify({
          type: "user",
          sessionId: "replay-session",
          timestamp: "2026-07-26T06:27:48.000Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolUseId,
                content: [
                  {
                    type: "text",
                    text: `Async agent launched successfully.\nagentId: ${agentId}`,
                  },
                ],
              },
            ],
          },
          toolUseResult: { isAsync: true, status: "async_launched", agentId },
        }),
      ];
    }

    function readStatus(event: { status?: string }): string | undefined {
      return event.status;
    }

    function interruptedChild(): string[] {
      return [
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          agentId: AGENT_ID,
          timestamp: "2026-07-26T06:27:50.000Z",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_child_bash", name: "Bash", input: {} }],
            stop_reason: "tool_use",
          },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          agentId: AGENT_ID,
          timestamp: "2026-07-26T06:28:05.000Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_child_bash",
                content: "The user doesn't want to proceed with this tool use.",
                is_error: true,
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          agentId: AGENT_ID,
          timestamp: "2026-07-26T06:28:05.001Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "[Request interrupted by user for tool use]" }],
          },
        }),
      ];
    }

    test.each([
      ["the meta sidecar", JSON.stringify({ toolUseId: TOOL_USE_ID })],
      ["the legacy scrape", null],
    ])("is canceled when an interrupt stopped it, linked through %s", async (_link, meta) => {
      writeSession({ parentLines: backgroundLaunch(), meta, sidechainLines: interruptedChild() });

      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
        id: TOOL_USE_ID,
        status: "canceled",
      });
    });

    test("stays running when the child was given a new prompt after the interrupt", async () => {
      writeSession({
        parentLines: backgroundLaunch(),
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [
          ...interruptedChild(),
          JSON.stringify({
            type: "user",
            isSidechain: true,
            agentId: AGENT_ID,
            timestamp: "2026-07-26T06:29:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "Carry on with the task." }] },
          }),
        ],
      });

      const statuses = upserts(await replayDescriptors()).map(readStatus);
      expect(statuses).not.toContain("canceled");
      expect(statuses).toContain("running");
    });

    test.each(["interrupted", "running"])(
      "ignores an API request copy of a %s child's launch result",
      async (state) => {
        const launch = backgroundLaunch();
        const result = JSON.parse(launch[1]!);
        writeSession({
          parentLines: [
            ...launch,
            JSON.stringify({
              type: "api-request-blob",
              sessionId: "replay-session",
              hash: "request-copy",
              message: result.message,
            }),
          ],
          meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
          sidechainLines:
            state === "interrupted"
              ? interruptedChild()
              : [sidechainEntry({ stopReason: "tool_use" })],
        });
        expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
          id: TOOL_USE_ID,
          status: state === "interrupted" ? "canceled" : "running",
        });
      },
    );

    test("stays running while the child has not finished", async () => {
      writeSession({
        parentLines: backgroundLaunch(),
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
      });

      const statuses = upserts(await replayDescriptors()).map(readStatus);
      expect(statuses).not.toContain("completed");
      expect(statuses).toContain("running");
    });

    // Claude Code 2.1.271+ ends an auto-mode child with a SubagentHandback call, so its last
    // assistant entry has stop_reason "tool_use", never "end_turn". The sidecar then says
    // `finished: true`. The parent has no task notification when its session ended before
    // Claude wrote one.
    function handbackChild(options: { isError?: boolean; trailing?: string[] } = {}): string[] {
      return [
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          agentId: AGENT_ID,
          sessionId: "replay-session",
          timestamp: "2026-07-26T06:27:50.000Z",
          message: {
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "toolu_handback",
                name: "SubagentHandback",
                input: { message: "The requested report is ready." },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          agentId: AGENT_ID,
          timestamp: "2026-07-26T06:28:01.000Z",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_handback",
                content: "OK",
                is_error: options.isError === true,
              },
            ],
          },
        }),
        ...(options.trailing ?? []),
      ];
    }

    const finishedMeta = JSON.stringify({ toolUseId: TOOL_USE_ID, finished: true });

    test("completes a finished child that ended on SubagentHandback with no parent notification", async () => {
      writeSession({
        parentLines: backgroundLaunch(),
        meta: finishedMeta,
        sidechainLines: handbackChild(),
      });

      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
        id: TOOL_USE_ID,
        status: "completed",
      });
    });

    test("keeps the parent's recorded outcome over a finished SubagentHandback child", async () => {
      writeSession({
        parentLines: [...backgroundLaunch(), taskNotification({ status: "failed" })],
        meta: finishedMeta,
        sidechainLines: handbackChild(),
      });

      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "failed" });
    });

    test.each([
      {
        case: "the sidecar does not say the child finished",
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: handbackChild(),
      },
      {
        case: "the handback call failed",
        meta: finishedMeta,
        sidechainLines: handbackChild({ isError: true }),
      },
      {
        case: "the child worked again after the handback",
        meta: finishedMeta,
        sidechainLines: handbackChild({
          trailing: [
            JSON.stringify({
              type: "user",
              isSidechain: true,
              agentId: AGENT_ID,
              timestamp: "2026-07-26T06:29:00.000Z",
              message: { role: "user", content: [{ type: "text", text: "Carry on." }] },
            }),
          ],
        }),
      },
    ])("stays running when $case", async ({ meta, sidechainLines }) => {
      writeSession({ parentLines: backgroundLaunch(), meta, sidechainLines });

      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
        id: TOOL_USE_ID,
        status: "running",
      });
    });

    function taskNotification({
      status,
      form = "user",
      includeToolUseId = true,
      taskIds = [AGENT_ID],
      quoted = false,
      summary = "Background task ended",
    }: {
      status: string;
      form?: string;
      includeToolUseId?: boolean;
      taskIds?: string[];
      quoted?: boolean;
      summary?: string;
    }): string {
      const toolUseTag = includeToolUseId ? `<tool-use-id>${TOOL_USE_ID}</tool-use-id>\n` : "";
      const taskTags = taskIds.map((id) => `<task-id>${id}</task-id>`).join("\n");
      const notification = `<task-notification>\n${taskTags}\n${toolUseTag}<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;
      const text = quoted ? `Explain this log.\n${notification}` : notification;
      const records = {
        user: {
          ...(quoted ? {} : { origin: { kind: "task-notification" } }),
          message: { role: "user", content: [{ type: "text", text }] },
        },
        system: {
          subtype: "task_notification",
          task_id: AGENT_ID,
          ...(includeToolUseId ? { tool_use_id: TOOL_USE_ID } : {}),
          status,
        },
        "queue-operation": { operation: quoted ? "remove" : "enqueue", content: text },
      };
      return JSON.stringify({
        type: form,
        timestamp: "2026-07-26T06:29:00.000Z",
        ...records[form as keyof typeof records],
      });
    }

    for (const form of ["user", "system", "queue-operation"]) {
      test.each([
        ["completed", "completed"],
        ["failed", "failed"],
        ["killed", "canceled"],
        ["stopped", "canceled"],
      ])(
        `restores a %s task notification from ${form} when the child stop_reason is null`,
        async (status, expected) => {
          writeSession({
            parentLines: [...backgroundLaunch(), taskNotification({ status, form })],
            meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
            sidechainLines: [sidechainEntry({ stopReason: null })],
          });
          expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
            id: TOOL_USE_ID,
            status: expected,
          });
        },
      );
    }

    for (const form of ["user", "system", "queue-operation"]) {
      test.each([
        ["completed", "completed"],
        ["failed", "failed"],
        ["stopped", "canceled"],
        ["unknown", "running"],
      ])(`restores a task-id-only %s notification from ${form}`, async (status, expected) => {
        writeSession({
          parentLines: [
            ...backgroundLaunch(),
            taskNotification({ status, form, includeToolUseId: false }),
          ],
          meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
          sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
        });
        expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
          id: TOOL_USE_ID,
          status: expected,
        });
      });
    }

    test.each([
      ["user", false, "canceled"],
      ["queue-operation", false, "canceled"],
      ["user", true, "running"],
    ])(
      "restores a shared %s notification with explicit tool-use ID present = %s",
      async (form, includeToolUseId, secondStatus) => {
        const secondAgentId = "a2222222222222222";
        const secondToolUseId = "toolu_second";
        const subagentDir = writeParentSession([
          ...backgroundLaunch(),
          ...backgroundLaunch({ agentId: secondAgentId, toolUseId: secondToolUseId }),
          taskNotification({
            status: "stopped",
            form,
            includeToolUseId,
            taskIds: [AGENT_ID, "unrelated-task", secondAgentId],
          }),
        ]);
        writeSubagent({
          subagentDir,
          sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
        });
        writeSubagent({
          subagentDir,
          agentId: secondAgentId,
          sidechainLines: [sidechainEntry({ agentId: secondAgentId, stopReason: "tool_use" })],
        });

        const statuses = new Map();
        for (const { id, status } of upserts(await replayDescriptors())) {
          statuses.set(id, status);
        }
        expect(statuses).toEqual(
          new Map([
            [TOOL_USE_ID, "canceled"],
            [secondToolUseId, secondStatus],
          ]),
        );
      },
    );

    test("keeps the latest outcome across task-only and tool-linked notifications", async () => {
      writeSession({
        parentLines: [
          ...backgroundLaunch(),
          taskNotification({ status: "stopped", form: "queue-operation", includeToolUseId: false }),
          taskNotification({ status: "stopped", form: "user", includeToolUseId: false }),
          taskNotification({ status: "completed" }),
        ],
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
      });
      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "completed" });
    });

    test.each([
      { history: "with the launch result", hasLaunchResult: true, hasStop: false },
      { history: "after a recorded stop", hasLaunchResult: true, hasStop: true },
      { history: "with only the launch sidecar", hasLaunchResult: false, hasStop: false },
    ])("completes a SendMessage-resumed child $history", async ({ hasLaunchResult, hasStop }) => {
      const launch = hasLaunchResult ? backgroundLaunch() : backgroundLaunch().slice(0, 1);
      const prior = hasStop
        ? [
            taskNotification({
              status: "stopped",
              form: "queue-operation",
              includeToolUseId: false,
            }),
          ]
        : [];
      const resumeToolId = "toolu_resume";
      const completion = taskNotification({ status: "completed", form: "queue-operation" }).replace(
        TOOL_USE_ID,
        resumeToolId,
      );
      writeSession({
        parentLines: [
          ...launch,
          ...prior,
          parentEntry([
            {
              type: "tool_use",
              id: resumeToolId,
              name: "SendMessage",
              input: { to: AGENT_ID, message: "Continue the task." },
            },
          ]),
          completion,
        ],
        meta: hasLaunchResult ? null : JSON.stringify({ toolUseId: TOOL_USE_ID, finished: true }),
        sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
      });

      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
        id: TOOL_USE_ID,
        status: "completed",
      });
    });

    test.each(["queue-operation", "user"])(
      "keeps a resumed child's queued completion after a restart stop in a %s record",
      async (form) => {
        function resume(id: string): string[] {
          return [
            parentEntry([
              {
                type: "tool_use",
                id,
                name: "SendMessage",
                input: { to: "sleep-probe", message: "Continue the task." },
              },
            ]),
            JSON.stringify({
              type: "user",
              message: {
                content: [{ type: "tool_result", tool_use_id: id, content: "Message delivered." }],
              },
              toolUseResult: { success: true, resumedAgentId: AGENT_ID },
            }),
          ];
        }

        const stopped = taskNotification({
          status: "stopped",
          form,
          includeToolUseId: false,
          summary: `Background agent "Sleep probe" didn't finish before the previous session ended`,
        });
        const explicitStop = taskNotification({ status: "stopped", includeToolUseId: false });
        const completion = taskNotification({
          status: "completed",
          form: "queue-operation",
        }).replace(TOOL_USE_ID, "toolu_resume");
        const history = [...backgroundLaunch(), stopped, ...resume("toolu_resume"), completion];

        writeSession({
          parentLines: [...history, ...resume("toolu_resume_again")],
          sidechainLines: [
            sidechainEntry({ stopReason: "end_turn" }),
            sidechainEntry({ stopReason: "tool_use" }),
          ],
        });
        expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
          id: TOOL_USE_ID,
          status: "running",
        });

        for (const [later, status] of [
          [[], "completed"],
          [[stopped], "completed"],
          [[explicitStop], "canceled"],
          [[...resume("toolu_resume_again"), stopped], "canceled"],
        ] as const) {
          writeSession({
            parentLines: [...history, ...later],
            sidechainLines: [sidechainEntry({ stopReason: "end_turn" })],
          });
          expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
            id: TOOL_USE_ID,
            status,
          });
        }
      },
    );

    test("completes a child resumed by name through SendMessage after a recorded stop", async () => {
      const name = "probe-sleeper";
      const resumeToolId = "toolu_resume";
      writeSession({
        parentLines: [
          ...backgroundLaunch({ name }),
          taskNotification({ status: "stopped", form: "queue-operation", includeToolUseId: false }),
          parentEntry([
            {
              type: "tool_use",
              id: resumeToolId,
              name: "SendMessage",
              input: { to: name, message: "Continue the task." },
            },
          ]),
          JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: resumeToolId,
                  content: [{ type: "text", text: "Message delivered." }],
                },
              ],
            },
            toolUseResult: { success: true, resumedAgentId: AGENT_ID },
          }),
          taskNotification({ status: "completed", form: "queue-operation" }).replace(
            TOOL_USE_ID,
            resumeToolId,
          ),
          taskNotification({ status: "completed" }).replace(TOOL_USE_ID, resumeToolId),
        ],
        meta: null,
        sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
      });

      const descriptors = upserts(await replayDescriptors());
      for (const descriptor of descriptors) expect(descriptor.id).toBe(TOOL_USE_ID);
      expect(descriptors.at(-1)).toMatchObject({ id: TOOL_USE_ID, status: "completed" });
    });

    test("honors a later task-only stopped notification after a tool-linked completion", async () => {
      writeSession({
        parentLines: [
          ...backgroundLaunch(),
          taskNotification({ status: "completed" }),
          taskNotification({ status: "stopped", form: "user", includeToolUseId: false }),
        ],
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
      });
      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "canceled" });
    });

    test.each(["user", "queue-operation"])(
      "keeps a completed child when a later %s record quotes a stopped notification",
      async (form) => {
        writeSession({
          parentLines: [
            ...backgroundLaunch(),
            taskNotification({ status: "completed" }),
            taskNotification({ status: "stopped", form, includeToolUseId: false, quoted: true }),
          ],
          meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
          sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
        });
        expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "completed" });
      },
    );

    test("does not apply an unrelated task's stopped outcome to a child", async () => {
      writeSession({
        parentLines: [
          ...backgroundLaunch(),
          taskNotification({ status: "stopped", form: "user", includeToolUseId: false }).replace(
            AGENT_ID,
            "unrelated-task",
          ),
        ],
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
      });
      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "running" });
    });

    test("restores a stopped child after a Bash result echoes its launch log", async () => {
      const bashToolUseId = "toolu_bash";
      writeSession({
        parentLines: [
          ...backgroundLaunch(),
          parentEntry([{ type: "tool_use", id: bashToolUseId, name: "Bash", input: {} }]),
          JSON.stringify({
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: bashToolUseId,
                  content: `Async agent launched successfully.\nagentId: ${AGENT_ID}`,
                },
              ],
            },
          }),
          taskNotification({ status: "stopped", includeToolUseId: false }),
        ],
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [sidechainEntry({ stopReason: "tool_use" })],
      });
      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({
        id: TOOL_USE_ID,
        status: "canceled",
      });
    });

    test("prefers a stopped notification over the child's end_turn", async () => {
      writeSession({
        parentLines: [...backgroundLaunch(), taskNotification({ status: "stopped" })],
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [sidechainEntry({ stopReason: "end_turn" })],
      });
      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "canceled" });
    });

    test("does not invent an outcome for an unknown notification status", async () => {
      writeSession({
        parentLines: [...backgroundLaunch(), taskNotification({ status: "unknown" })],
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [sidechainEntry({ stopReason: null })],
      });
      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "running" });
    });

    test("completes from the child's own end_turn", async () => {
      writeSession({
        parentLines: backgroundLaunch(),
        meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
        sidechainLines: [sidechainEntry({ stopReason: "end_turn" })],
      });

      expect(upserts(await replayDescriptors()).at(-1)).toMatchObject({ status: "completed" });
    });
  });

  test("does not replay a skill-spawned subagent the parent never named", async () => {
    // The reported bug. A /code-review subagent has no Task tool_use, so its sidecar carries only
    // agentType and its id appears nowhere in the parent — it used to replay as running forever,
    // and every reopen resurrected it.
    writeSession({
      parentLines: [parentEntry([{ type: "text", text: "running /code-review" }])],
      meta: JSON.stringify({ agentType: "general-purpose" }),
      sidechainLines: [sidechainEntry({ stopReason: "end_turn" })],
    });

    expect(upserts(await replayDescriptors())).toEqual([]);
  });

  test("replays several legacy children interleaved in the parent transcript", async () => {
    const lines: string[] = [];
    for (let index = 0; index < 8; index++) {
      const agentId = `legacy-${index}`;
      const toolUseId = `task-${index}`;
      lines.push(parentEntry([{ type: "tool_use", id: toolUseId, name: "Task", input: {} }]));
      lines.push(
        JSON.stringify({
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: toolUseId, content: `agentId: ${agentId}\ndone` },
            ],
          },
        }),
      );
      lines.push(sidechainEntry({ agentId, stopReason: "end_turn" }));
    }
    writeParentSession(lines);
    const events = await replayDescriptors();
    const histories = events
      .map((event) => event.event)
      .filter((event) => event.type === "timeline");
    expect(histories.map((event) => event.id).sort()).toEqual(
      Array.from({ length: 8 }, (_, index) => `task-${index}`),
    );
    expect(histories.map((event) => event.item)).toEqual(
      Array.from({ length: 8 }, () => ({ type: "assistant_message", text: "summary of the docs" })),
    );
  });

  test("replays more child events than V8 permits in one spread call", async () => {
    const childCount = 16;
    const entriesPerChild = 10_000;
    const children = Array.from({ length: childCount }, (_, index) => ({
      agentId: `large-child-${index}`,
      toolUseId: `large-task-${index}`,
    }));
    const parentLines = children.flatMap(({ agentId, toolUseId }) => [
      parentEntry([{ type: "tool_use", id: toolUseId, name: "Task", input: {} }]),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: toolUseId,
              content: `agentId: ${agentId}\ndone`,
            },
          ],
        },
      }),
    ]);
    const subagentDir = writeParentSession(parentLines);
    for (const { agentId, toolUseId } of children) {
      writeSubagent({
        subagentDir,
        agentId,
        meta: JSON.stringify({ toolUseId }),
        sidechainLines: Array.from({ length: entriesPerChild }, () => sidechainEntry({ agentId })),
      });
    }

    const events = await replayDescriptors();
    const timelineCount = events.filter((event) => event.event.type === "timeline").length;
    expect(timelineCount).toBe(childCount * entriesPerChild);
    expect(upserts(events).filter((event) => event.status === "completed")).toHaveLength(
      childCount,
    );
  }, 120_000);

  test("limits retained child shell output to the timeline item budget", async () => {
    const output = "x".repeat(128 * 1024);
    writeSession({
      parentLines: [taskToolUse(), taskToolResult()],
      meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
      sidechainLines: [
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          agentId: AGENT_ID,
          message: {
            content: [
              {
                type: "tool_use",
                id: "bash-large",
                name: "Bash",
                input: { command: "echo large" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          agentId: AGENT_ID,
          message: {
            content: [{ type: "tool_result", tool_use_id: "bash-large", content: output }],
          },
        }),
      ],
    });
    const events = await replayDescriptors();
    const completed = events
      .map((event) => event.event)
      .filter(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.status === "completed",
      );
    expect(completed).toEqual([
      expect.objectContaining({
        type: "timeline",
        id: TOOL_USE_ID,
        item: expect.objectContaining({
          detail: expect.objectContaining({
            type: "shell",
            output: expect.stringMatching(/^x+…\[truncated \d+\.\d KB\]$/),
          }),
        }),
      }),
    ]);
  });

  test.each([
    {
      label: "a parent transcript without sidechains",
      mode: "children",
      // Cross V8's whole-string limit only in the opt-in reproduction, keeping routine CI small.
      generate: (root: string) =>
        generateReplayCorpus(root, {
          parentMiB: process.env.PASEO_TEST_LARGE_CLAUDE_REPLAY === "1" ? 550 : 2,
          childrenMiB: 0,
          children: 0,
        }),
      expected: { parentItems: 1, completed: 0, histories: 0 },
    },
    {
      label: "4 MiB parent and 20 sidechains",
      mode: "children",
      generate: (root: string) =>
        generateReplayCorpus(root, { parentMiB: 4, childrenMiB: 4, children: 20 }),
      expected: { parentItems: 41, completed: 20, histories: 20 },
    },
    {
      label: "five 2 MiB workflow sidechains",
      mode: "workflow",
      generate: (root: string) => generateWorkflowReplayCorpus(root, 2),
      expected: { parentItems: 3, completed: 1, histories: 5 },
    },
  ])(
    "opens $label with all history under a 256 MB heap",
    ({ mode, generate, expected }) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "claude-replay-"));
      try {
        generate(root);
        const worker = spawnSync(
          process.execPath,
          [
            "--max-old-space-size=256",
            "--import",
            "tsx",
            fileURLToPath(new URL("./replay-memory.fixture.ts", import.meta.url)),
            root,
            mode,
          ],
          { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" }, timeout: 120_000 },
        );
        expect({ status: worker.status, signal: worker.signal, stderr: worker.stderr }).toEqual({
          status: 0,
          signal: null,
          stderr: "",
        });
        const result = JSON.parse(worker.stdout);
        expect(result).toMatchObject(expected);
        console.log("Claude replay memory:", result);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    150_000,
  );

  test("replays UTF-8 across read chunks, corrupt rows, CRLF and an unterminated final row", async () => {
    const text = "é🙂".repeat(30_000);
    const historyDir = claudeProjectDirSync(cwd, { configDir });
    mkdirSync(historyDir, { recursive: true });
    const first = parentEntry([{ type: "text", text }]);
    // Put the first byte of é at the end of a 1 MiB read.
    const padding = " ".repeat(1024 * 1024 - 1 - first.indexOf(text));
    writeFileSync(
      path.join(historyDir, "replay-session.jsonl"),
      padding + first + "\r\nnot json\r\n" + parentEntry([{ type: "text", text: "final row" }]),
    );
    const events = await replayEvents();
    expect(events.filter((event) => event.type === "timeline").map((event) => event.item)).toEqual([
      { type: "assistant_message", text },
      { type: "assistant_message", text: "final row" },
    ]);
  });

  test("converts workflow tools in timestamp order before correlating their results", async () => {
    writeWorkflowSession("completed");
    const directory = path.join(
      claudeProjectDirSync(cwd, { configDir }),
      "replay-session",
      "subagents",
      "workflows",
      WORKFLOW_RUN_ID,
    );
    writeSubagent({
      subagentDir: directory,
      agentId: "a-result",
      sidechainLines: [
        JSON.stringify({
          type: "user",
          timestamp: "2026-07-26T06:28:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "workflow-bash", content: "finished" }],
          },
        }),
      ],
    });
    writeSubagent({
      subagentDir: directory,
      agentId: "z-call",
      sidechainLines: [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-07-26T06:28:00.000Z",
          message: {
            content: [
              {
                type: "tool_use",
                id: "workflow-bash",
                name: "Bash",
                input: { command: "echo finished" },
              },
            ],
          },
        }),
      ],
    });
    const events = await replayDescriptors();
    const calls = events
      .map((event) => event.event)
      .filter((event) => event.type === "timeline" && event.item.type === "tool_call");
    expect(calls).toEqual([
      expect.objectContaining({
        id: WORKFLOW_TOOL_USE_ID,
        item: expect.objectContaining({ callId: "workflow-bash", name: "Bash", status: "running" }),
      }),
      expect.objectContaining({
        id: WORKFLOW_TOOL_USE_ID,
        item: expect.objectContaining({
          callId: "workflow-bash",
          name: "Bash",
          status: "completed",
          detail: expect.objectContaining({ type: "shell", output: "finished" }),
        }),
      }),
    ]);
  });

  test("does not accumulate internal workflow agents as replay-only running rows", async () => {
    const subagentRoot = writeParentSession([
      parentEntry([
        {
          type: "tool_use",
          id: "toolu_workflow",
          name: "Workflow",
          input: { script: "await Promise.all([agent('one'), agent('two'), agent('three')])" },
        },
      ]),
    ]);
    const workflowDir = path.join(subagentRoot, "workflows", "wf_c240e728-6ea");

    for (const agentId of ["a17a341a0902f5799", "ae2d01ba2dfa46032", "abc9f20546c326c53"]) {
      writeSubagent({
        subagentDir: workflowDir,
        agentId,
        meta: JSON.stringify({ agentType: "workflow-subagent", spawnDepth: 1 }),
        sidechainLines: [sidechainEntry({ agentId, stopReason: "end_turn" })],
      });
    }

    expect(upserts(await replayDescriptors())).toEqual([]);
  });

  test("replays a completed workflow as one generic provider-subagent row", async () => {
    writeWorkflowSession("completed", {
      children: [
        {
          agentId: "a-later-child",
          output: "later workflow child result",
          timestamp: "2026-08-06T08:04:45.500Z",
        },
        {
          agentId: "z-earlier-child",
          output: "earlier workflow child result",
          timestamp: "2026-08-06T08:04:45.000Z",
        },
      ],
    });

    const replayed = await replayEvents();
    const descriptors = replayed.filter((event) => event.type === "provider_subagent");
    const events = upserts(descriptors);
    expect(events[0]).toMatchObject({
      id: WORKFLOW_TOOL_USE_ID,
      toolCallId: WORKFLOW_TOOL_USE_ID,
      title: "Workflow",
      description: "Verify the workflow row lifecycle",
      status: "running",
    });
    expect(events).toContainEqual(
      expect.objectContaining({ subtitle: "Workflow · Sonnet 5 · 20.4k tokens" }),
    );
    expect(events.at(-1)).toMatchObject({
      id: WORKFLOW_TOOL_USE_ID,
      status: "completed",
    });
    expect(descriptors).toContainEqual({
      type: "provider_subagent",
      provider: "claude",
      event: {
        type: "timeline",
        id: WORKFLOW_TOOL_USE_ID,
        item: expect.objectContaining({
          type: "assistant_message",
          text: "earlier workflow child result",
        }),
        timestamp: "2026-08-06T08:04:45.000Z",
      },
    });
    expect(new Set(events.map((event) => event.id))).toEqual(new Set([WORKFLOW_TOOL_USE_ID]));
    const workflowOutputs = descriptors
      .map((event) => event.event)
      .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
      .map((event) => (event.item.type === "assistant_message" ? event.item.text : ""));
    expect(workflowOutputs).toEqual([
      "earlier workflow child result",
      "later workflow child result",
    ]);
    expect(
      descriptors
        .map((event) => event.event)
        .filter((event) => event.type === "timeline" && event.item.type === "user_message")
        .map((event) => (event.item.type === "user_message" ? event.item.text : "")),
    ).toEqual(["Verify the workflow row lifecycle"]);
    expect(
      replayed
        .filter((event) => event.type === "timeline")
        .map((event) => event.item)
        .filter((item) => item.type === "tool_call" && item.name === "task_notification"),
    ).toEqual([]);
  });

  test("keeps the terminal notification when the workflow summary cannot be restored", async () => {
    writeParentSession([
      parentEntry([
        {
          type: "tool_use",
          id: WORKFLOW_TOOL_USE_ID,
          name: "Workflow",
          input: { scriptPath: "/tmp/one-child.js", args: "{}" },
        },
      ]),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: WORKFLOW_TOOL_USE_ID,
              content: `Workflow launched in background.\nRun ID: ${WORKFLOW_RUN_ID}`,
            },
          ],
        },
      }),
      JSON.stringify({
        type: "system",
        subtype: "task_notification",
        uuid: "workflow-notification",
        task_id: WORKFLOW_RUN_ID,
        tool_use_id: WORKFLOW_TOOL_USE_ID,
        status: "completed",
        summary: "Workflow completed",
        output_file: "/tmp/workflow.output",
      }),
    ]);

    const replayed = await replayEvents();
    expect(replayed.filter((event) => event.type === "provider_subagent")).toEqual([]);
    expect(
      replayed
        .filter((event) => event.type === "timeline")
        .map((event) => event.item)
        .filter((item) => item.type === "tool_call" && item.name === "task_notification"),
    ).toEqual([
      expect.objectContaining({
        callId: expect.stringMatching(/^task_notification_[a-f0-9]+_1$/),
        status: "completed",
      }),
    ]);
  });

  test("suppresses restored workflow notifications from Claude's persisted queue forms", async () => {
    writeWorkflowSession("completed");
    const sessionPath = path.join(claudeProjectDirSync(cwd, { configDir }), "replay-session.jsonl");
    const parentContent = readFileSync(sessionPath, "utf8");
    writeFileSync(
      sessionPath,
      [
        parentContent,
        JSON.stringify({
          type: "queue-operation",
          operation: "enqueue",
          content: workflowNotificationContent(),
        }),
        JSON.stringify({
          type: "user",
          uuid: "workflow-notification-user",
          message: { role: "user", content: workflowNotificationContent() },
        }),
      ].join("\n"),
    );

    const replayed = await replayEvents();
    expect(
      upserts(replayed.filter((event) => event.type === "provider_subagent")).at(-1),
    ).toMatchObject({ id: WORKFLOW_TOOL_USE_ID, status: "completed" });
    expect(
      replayed
        .filter((event) => event.type === "timeline")
        .map((event) => event.item)
        .filter((item) => item.type === "tool_call" && item.name === "task_notification"),
    ).toEqual([]);
  });

  test("does not replay a subagent whose toolUseId names no Task call in this transcript", async () => {
    // A grandchild recorded before spawnDepth existed: the Task call it names was made inside a
    // sibling's session, so no tool_result for it can ever reach this parent.
    writeSession({
      parentLines: [parentEntry([{ type: "text", text: "no task calls here" }])],
      meta: JSON.stringify({ toolUseId: TOOL_USE_ID, agentType: "Explore" }),
      sidechainLines: [sidechainEntry({ stopReason: "end_turn" })],
    });

    expect(upserts(await replayDescriptors())).toEqual([]);
  });

  test.each([
    ["truncated json", '{"toolUseId":"toolu_01DgLoPMW9"'],
    ["not json", "toolUseId: toolu"],
    ["empty file", ""],
    ["a json array", "[1,2,3]"],
  ])("survives a malformed meta sidecar (%s)", async (_label, contents) => {
    writeSession({ parentLines: [taskToolUse(), taskToolResult()], meta: contents });

    // Falls back to the scrape rather than losing the subagent.
    const events = upserts(await replayDescriptors());
    expect(events[0]).toMatchObject({ id: TOOL_USE_ID });
  });

  test.each(["Agent", "Task"] as const)(
    "labels a background %s call's card with its type and task after a restart",
    async (toolName) => {
      writeSession({
        parentLines: [
          parentEntry([
            {
              type: "tool_use",
              id: TOOL_USE_ID,
              name: toolName,
              input: {
                subagent_type: "general-purpose",
                description: "Count files here",
                prompt: "Run ls and reply with the number of entries.",
              },
            },
          ]),
          JSON.stringify({
            type: "user",
            sessionId: "replay-session",
            timestamp: "2026-07-26T06:27:48.000Z",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: TOOL_USE_ID,
                  content: [
                    {
                      type: "text",
                      text: `Async agent launched successfully.\nagentId: ${AGENT_ID}`,
                    },
                  ],
                },
              ],
            },
            toolUseResult: { isAsync: true, status: "async_launched", agentId: AGENT_ID },
          }),
        ],
        meta: JSON.stringify({
          agentType: "general-purpose",
          description: "Count files here",
          toolUseId: TOOL_USE_ID,
          spawnDepth: 1,
          requestShape: "background",
        }),
      });

      const cards = (await replayEvents()).flatMap((event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.callId === TOOL_USE_ID
          ? [event.item]
          : [],
      );
      expect(cards.at(-1)).toMatchObject({
        status: "completed",
        detail: {
          type: "sub_agent",
          subAgentType: "general-purpose",
          description: "Count files here",
        },
      });
    },
  );

  test("replays the subagent's own transcript onto its timeline", async () => {
    writeSession({
      parentLines: [taskToolUse(), taskToolResult()],
      meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
    });

    const timeline = (await replayDescriptors())
      .map((event) => event.event)
      .filter((event) => event.type === "timeline");
    expect(timeline.length).toBeGreaterThan(0);
    expect(timeline[0]).toMatchObject({ id: TOOL_USE_ID });
  });

  test("replays a SubagentHandback report as the subagent's final message", async () => {
    const handbackId = "toolu_handback";
    const report = "## Verdict\n\n- **Coherent**";
    writeSession({
      parentLines: [taskToolUse(), taskToolResult()],
      meta: JSON.stringify({ toolUseId: TOOL_USE_ID }),
      sidechainLines: [
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          agentId: AGENT_ID,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: handbackId,
                name: "SubagentHandback",
                input: { message: report },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          agentId: AGENT_ID,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: handbackId,
                content: [
                  {
                    type: "text",
                    text: '{"success":true,"message":"Report delivered to your caller."}',
                  },
                ],
              },
            ],
          },
        }),
      ],
    });

    const items = (await replayDescriptors()).flatMap((event) =>
      event.event.type === "timeline" ? [event.event.item] : [],
    );
    expect(items).toEqual([{ type: "assistant_message", text: report }]);
  });

  test("keeps a subagent resumed after the session reopens on the row its transcript restored", async () => {
    // Verified on the wire (Claude Code 2.1.309): SendMessage resumes a finished subagent under its
    // original task_id but a new tool_use_id, and the child's frames still name the original Task
    // call as their parent. A reopened session only knows that child from its transcript.
    writeSession({
      parentLines: [taskToolUse(), taskToolResult()],
      meta: JSON.stringify({ agentType: "general-purpose", toolUseId: TOOL_USE_ID }),
      sidechainLines: [
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          agentId: AGENT_ID,
          sessionId: "replay-session",
          timestamp: "2026-07-26T06:27:50.000Z",
          effort: "high",
          message: {
            role: "assistant",
            model: "claude-sonnet-5",
            content: [{ type: "text", text: "summary of the docs" }],
            stop_reason: "end_turn",
          },
        }),
      ],
    });
    const liveQuery = vi.fn(() =>
      buildQueryMock([
        {
          type: "system",
          subtype: "init",
          session_id: "replay-session",
          permissionMode: "default",
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: AGENT_ID,
          tool_use_id: "toolu_send_message",
          description: "Summarize the docs",
          subagent_type: "general-purpose",
          task_type: "local_agent",
          is_backgrounded: true,
          prompt: "Summarize them again",
        },
        {
          type: "assistant",
          parent_tool_use_id: TOOL_USE_ID,
          session_id: "replay-session",
          message: {
            id: "msg_resumed_child",
            role: "assistant",
            model: "claude-opus-5",
            content: [{ type: "text", text: "summary again" }],
          },
        },
        {
          type: "system",
          subtype: "task_updated",
          task_id: AGENT_ID,
          patch: { status: "completed" },
        },
        {
          type: "result",
          subtype: "success",
          usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
          total_cost_usd: 0,
        },
      ]),
    );
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory: liveQuery,
      resolveVersion: async () => "2.1.309",
      resolveBinary: async () => "/test/claude/bin",
    }).resumeSession({ provider: "claude", sessionId: "replay-session" }, { cwd });
    const events: AgentStreamEvent[] = [];
    for await (const event of streamSession(session, "Ask it to summarize again")) {
      events.push(event);
      if (event.type === "turn_completed" || event.type === "turn_failed") break;
    }
    await session.close();

    const live = events.flatMap((event) =>
      event.type === "provider_subagent" ? [event.event] : [],
    );
    expect(new Set(live.map((event) => event.id))).toEqual(new Set([TOOL_USE_ID]));
    expect(live).toContainEqual(
      expect.objectContaining({
        type: "upsert",
        id: TOOL_USE_ID,
        subtitle: "general-purpose · Opus 5 · High",
      }),
    );
    expect(live).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        id: TOOL_USE_ID,
        item: expect.objectContaining({ type: "assistant_message", text: "summary again" }),
      }),
    );
    expect(live.at(-1)).toMatchObject({ type: "upsert", id: TOOL_USE_ID, status: "completed" });
  });
});
