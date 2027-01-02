import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import type {
  McpSdkServerConfigWithInstance,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeQueryFactory } from "./query.js";
import { FakeClaude } from "./test-utils/fake-claude.js";
import {
  createAbortedResult,
  createInitMessage,
  createQueryFactoryForTurns,
  createSuccessResult,
  type QueryFactoryForTurnsOptions,
} from "./test-utils/query-factory.js";
import type { PaseoToolCatalog } from "../../tools/types.js";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import * as executableUtils from "../../../../executable-resolution/executable-resolution.js";
import { buildAgentAttentionNotificationPayload } from "@getpaseo/protocol/agent-attention-notification";
import {
  ClaudeAgentClient,
  convertClaudeHistoryEntry,
  normalizeClaudeAskUserQuestionRequestInput,
  normalizeClaudeAskUserQuestionUpdatedInput,
  resolveClaudeCodeVersion,
  toClaudeSdkMcpConfig,
} from "./agent.js";
import { AgentManager } from "../../agent-manager.js";
import { AgentTimeline } from "../../timeline/index.js";
import { ensureAgentLoaded } from "../../agent-loading.js";
import { TestAgentStorage as AgentStorage } from "../../../test-utils/agent-storage.js";
import { listImportableProviderSessions } from "../../import-sessions.js";
import { createImportDescriptorScheduler } from "./import-descriptor-scheduler.js";
import { claudeProjectDirSync } from "./project-dir.js";
import { streamSession } from "../test-utils/session-stream-adapter.js";
import type {
  ImportableProviderSession,
  AgentPromptInput,
  AgentSession,
  AgentTimelineItem,
  AgentStreamEvent,
} from "../../agent-sdk-types.js";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import {
  buildAgentPrompt,
  createImagePathsAttachment,
  renderPromptAttachmentAsText,
} from "../../prompt-attachments.js";
import { projectAgentMessages } from "../../agent-messages/envelope.js";
import { applyProviderOptionsPatch } from "../../option-controls.js";
import { mergeProviderOptions } from "../../provider-options.js";

interface TestClaudeSession {
  translateMessageToEvents(message: SDKMessage): Promise<AgentStreamEvent[]>;
  close(): Promise<void>;
}

function isLoadingCompactionEvent(event: AgentStreamEvent): boolean {
  return (
    event.type === "timeline" && event.item.type === "compaction" && event.item.status === "loading"
  );
}

function isPermissionResolvedEvent(
  event: AgentStreamEvent,
): event is Extract<AgentStreamEvent, { type: "permission_resolved" }> {
  return event.type === "permission_resolved";
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("convertClaudeHistoryEntry", () => {
  test("maps user tool results to timeline items", async () => {
    const toolUseId = "toolu_test";
    const entry = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolUseId,
            content: [{ type: "text", text: "file contents" }],
          },
        ],
      },
    };

    const stubTimeline: AgentTimelineItem[] = [
      {
        type: "tool_call",
        server: "editor",
        tool: "read_file",
        status: "completed",
      },
    ];

    const mapBlocks = vi.fn().mockReturnValue(stubTimeline);
    const result = await convertClaudeHistoryEntry(entry, mapBlocks);

    expect(result).toEqual(stubTimeline);
    expect(mapBlocks).toHaveBeenCalledTimes(1);
    expect(Array.isArray(mapBlocks.mock.calls[0][0])).toBe(true);
  });

  test("replays persisted Claude tool results as completed tool calls", async () => {
    const entry = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_persisted",
            content: "done",
          },
        ],
      },
      toolUseResult: {
        stdout: "done",
        stderr: "",
        interrupted: false,
      },
    };

    const completedToolCall: AgentTimelineItem[] = [
      {
        type: "tool_call",
        callId: "toolu_persisted",
        name: "Bash",
        status: "completed",
        detail: {
          type: "shell",
          command: "echo done",
          output: "done",
          exitCode: 0,
        },
        error: null,
      },
    ];

    const mapPersistedToolResultBlocks = (): AgentTimelineItem[] => completedToolCall;

    expect(await convertClaudeHistoryEntry(entry, mapPersistedToolResultBlocks)).toEqual(
      completedToolCall,
    );
  });

  test("returns user messages when no tool blocks exist", async () => {
    const entry = {
      type: "user",
      message: {
        role: "user",
        content: "Run npm test",
      },
    };

    expect(await convertClaudeHistoryEntry(entry, () => [])).toEqual([
      {
        type: "user_message",
        text: "Run npm test",
      },
    ]);
  });

  test("converts compact boundary metadata variants", async () => {
    const fixtures = [
      {
        entry: {
          type: "system",
          subtype: "compact_boundary",
          compactMetadata: { trigger: "manual", preTokens: 12 },
        },
        expected: { trigger: "manual", preTokens: 12 },
      },
      {
        entry: {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 34 },
        },
        expected: { trigger: "manual", preTokens: 34 },
      },
      {
        entry: {
          type: "system",
          subtype: "compact_boundary",
          compactionMetadata: { trigger: "auto", preTokens: 56 },
        },
        expected: { trigger: "auto", preTokens: 56 },
      },
    ] as const;

    for (const fixture of fixtures) {
      expect(await convertClaudeHistoryEntry(fixture.entry, () => [])).toEqual([
        {
          type: "compaction",
          status: "completed",
          trigger: fixture.expected.trigger,
          preTokens: fixture.expected.preTokens,
        },
      ]);
    }
  });

  test("skips synthetic user entries", async () => {
    const entry = {
      type: "user",
      isSynthetic: true,
      message: {
        role: "user",
        content: [{ type: "text", text: "Base directory for this skill: /tmp/skill" }],
      },
    };

    const mapBlocks = vi.fn().mockReturnValue([]);
    const result = await convertClaudeHistoryEntry(entry, mapBlocks);

    expect(result).toEqual([]);
    expect(mapBlocks).not.toHaveBeenCalled();
  });

  test("skips meta user entries from Claude skill loading", async () => {
    const entry = {
      type: "user",
      isMeta: true,
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "Base directory for this skill: /tmp/skill\n\n# Orchestrate\n\nYou are an end-to-end implementation orchestrator.",
          },
        ],
      },
    };

    const mapBlocks = vi.fn().mockReturnValue([]);
    const result = await convertClaudeHistoryEntry(entry, mapBlocks);

    expect(result).toEqual([]);
    expect(mapBlocks).not.toHaveBeenCalled();
  });

  test("skips interrupt placeholder transcript noise", async () => {
    const interruptEntry = {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: "[Request interrupted by user]" }],
      },
    };

    const assistantNoiseEntry = {
      type: "assistant",
      message: {
        role: "assistant",
        content: "No response requested.",
      },
    };

    const mapBlocks = vi
      .fn()
      .mockReturnValue([{ type: "assistant_message", text: "No response requested." }]);

    expect(await convertClaudeHistoryEntry(interruptEntry, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(assistantNoiseEntry, mapBlocks)).toEqual([]);
  });

  test("skips <local-command-stdout> messages (model switch, /context, etc.)", async () => {
    // Real entries from Claude Code JSONL history files
    const modelSwitch = {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout>Set model to claude-opus-4-6</local-command-stdout>",
      },
      userType: "external",
    };

    const modelSwitchWithAnsi = {
      type: "user",
      message: {
        role: "user",
        content:
          "<local-command-stdout>Set model to \u001b[1mopus (claude-opus-4-6)\u001b[22m</local-command-stdout>",
      },
    };

    const contextDump = {
      type: "user",
      message: {
        role: "user",
        content:
          "<local-command-stdout>## Context Usage\n\n**Model:** claude-opus-4-6\n**Tokens:** 19k</local-command-stdout>",
      },
    };

    const planMode = {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout>Enabled plan mode</local-command-stdout>",
      },
    };

    const goodbye = {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout>Bye!</local-command-stdout>",
      },
    };

    const empty = {
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout></local-command-stdout>",
      },
    };

    const mapBlocks = vi.fn().mockReturnValue([]);

    expect(await convertClaudeHistoryEntry(modelSwitch, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(modelSwitchWithAnsi, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(contextDump, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(planMode, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(goodbye, mapBlocks)).toEqual([]);
    expect(await convertClaudeHistoryEntry(empty, mapBlocks)).toEqual([]);

    // Real user messages must NOT be filtered
    const realMessage = {
      type: "user",
      message: { role: "user", content: "fix the bug in auth.ts" },
    };
    expect(await convertClaudeHistoryEntry(realMessage, mapBlocks)).toEqual([
      { type: "user_message", text: "fix the bug in auth.ts" },
    ]);
  });

  test("maps task notifications to synthetic tool calls", async () => {
    const entry = {
      type: "system",
      subtype: "task_notification",
      uuid: "task-note-system-1",
      task_id: "bg-fail-1",
      status: "failed",
      summary: "Background task failed",
      output_file: "/tmp/bg-fail-1.txt",
    };

    expect(await convertClaudeHistoryEntry(entry, () => [])).toEqual([
      {
        type: "tool_call",
        callId: "task_notification_task-note-system-1",
        name: "task_notification",
        status: "failed",
        error: { message: "Background task failed" },
        detail: {
          type: "plain_text",
          label: "Background task failed",
          icon: "wrench",
          text: "Background task failed",
        },
        metadata: {
          synthetic: true,
          source: "claude_task_notification",
          taskId: "bg-fail-1",
          status: "failed",
          outputFile: "/tmp/bg-fail-1.txt",
        },
      },
    ]);
  });

  test("maps queue-operation task notifications to synthetic tool calls", async () => {
    const entry = {
      type: "queue-operation",
      operation: "enqueue",
      uuid: "task-note-queue-1",
      content: [
        "<task-notification>",
        "<task-id>bg-queue-1</task-id>",
        "<status>completed</status>",
        "<summary>Background task completed</summary>",
        "<output-file>/tmp/bg-queue-1.txt</output-file>",
        "</task-notification>",
      ].join("\n"),
    };

    expect(await convertClaudeHistoryEntry(entry, () => [])).toEqual([
      {
        type: "tool_call",
        callId: "task_notification_task-note-queue-1",
        name: "task_notification",
        status: "completed",
        error: null,
        detail: {
          type: "plain_text",
          label: "Background task completed",
          icon: "wrench",
          text: entry.content,
        },
        metadata: {
          synthetic: true,
          source: "claude_task_notification",
          taskId: "bg-queue-1",
          status: "completed",
          outputFile: "/tmp/bg-queue-1.txt",
        },
      },
    ]);
  });

  test("passes assistant content blocks through to the mapper", async () => {
    const entry = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me reason about this..." },
          { type: "text", text: "Here is my answer." },
        ],
      },
    };

    const mappedTimeline = [
      { type: "reasoning", text: "Let me reason about this..." },
      { type: "assistant_message", text: "Here is my answer." },
    ];
    const mapBlocks = vi.fn().mockReturnValue(mappedTimeline);

    expect(await convertClaudeHistoryEntry(entry, mapBlocks)).toEqual(mappedTimeline);
    expect(mapBlocks).toHaveBeenCalledWith(entry.message.content);
  });
});

// NOTE: Turn handoff integration tests are covered by the daemon E2E test:
// "interrupting message should produce coherent text without garbling from race condition"
// in daemon.e2e.test.ts which exercises the full flow through the WebSocket API.

describe("ClaudeAgentClient.fetchCatalog", () => {
  const logger = createTestLogger();

  test("returns manifest fallback claude models when discovery returns empty", async () => {
    const emptyConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-empty-"));
    try {
      const client = new ClaudeAgentClient({
        logger,
        discoverModels: async () => ({ models: [] }),
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => "2.1.219",
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: emptyConfigDir } },
      });
      const { models } = await client.fetchCatalog({
        scope: "workspace",
        cwd: "/tmp/claude-models",
        force: false,
      });

      expect(models.map((m) => m.id)).toEqual([
        "claude-opus-5",
        "claude-fable-5-1",
        "claude-fable-5",
        "claude-fable-5[1m]",
        "claude-opus-4-8[1m]",
        "claude-opus-4-8",
        "claude-sonnet-5",
        "claude-sonnet-5[1m]",
        "claude-opus-4-7[1m]",
        "claude-opus-4-7",
        "claude-opus-4-6[1m]",
        "claude-opus-4-6",
        "claude-sonnet-4-6[1m]",
        "claude-sonnet-4-6",
        "claude-haiku-4-5",
      ]);
      expect(models.find((model) => model.id === "claude-fable-5[1m]")?.isSelectable).toBe(false);

      for (const model of models) {
        expect(model.provider).toBe("claude");
        expect(model.label.length).toBeGreaterThan(0);
      }

      const defaultModel = models.find((m) => m.isDefault);
      expect(defaultModel?.id).toBe("claude-opus-5");
    } finally {
      await fs.rm(emptyConfigDir, { recursive: true, force: true });
    }
  });

  test("preserves the catalog when Claude Code version detection fails", async () => {
    const emptyConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-empty-"));
    try {
      const client = new ClaudeAgentClient({
        logger,
        discoverModels: async () => ({ models: [] }),
        resolveVersion: async () => {
          throw new Error("unrecognized version output");
        },
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: emptyConfigDir } },
      });
      const { models } = await client.fetchCatalog({
        scope: "workspace",
        cwd: "/tmp/claude-models",
        force: false,
      });

      expect(models.find((model) => model.isDefault)?.id).toBe("claude-opus-5-6");
      expect(models.map((model) => model.id)).toContain("claude-fable-5");
    } finally {
      await fs.rm(emptyConfigDir, { recursive: true, force: true });
    }
  });

  test("exposes independent Ultracode on xhigh-capable Claude models", async () => {
    const emptyConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-empty-"));
    try {
      const client = new ClaudeAgentClient({
        logger,
        discoverModels: async () => ({ models: [] }),
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => "2.1.293",
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: emptyConfigDir } },
      });
      const { models } = await client.fetchCatalog({
        scope: "workspace",
        cwd: "/tmp/claude-models",
        force: false,
      });
      const getThinkingIds = (modelId: string) => {
        return models.find((model) => model.id === modelId)?.thinkingOptions?.map(({ id }) => id);
      };

      expect(getThinkingIds("claude-opus-5")).not.toContain("ultracode");
      expect(getThinkingIds("claude-fable-5-1")).not.toContain("ultracode");
      expect(getThinkingIds("claude-fable-5")).not.toContain("ultracode");
      expect(getThinkingIds("claude-opus-4-8[1m]")).not.toContain("ultracode");
      expect(getThinkingIds("claude-opus-4-8")).not.toContain("ultracode");
      expect(getThinkingIds("claude-sonnet-5")).toContain("xhigh");
      expect(getThinkingIds("claude-sonnet-5")).not.toContain("ultracode");
      expect(getThinkingIds("claude-haiku-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(getThinkingIds("claude-sonnet-5-5")).toContain("xhigh");
      expect(getThinkingIds("claude-sonnet-5-5")).not.toContain("off");
      expect(getThinkingIds("claude-opus-4-7[1m]")).not.toContain("ultracode");
      expect(getThinkingIds("claude-opus-4-7")).not.toContain("ultracode");
      expect(getThinkingIds("claude-sonnet-4-6")).not.toContain("ultracode");
    } finally {
      await fs.rm(emptyConfigDir, { recursive: true, force: true });
    }
  });
});

describe("ClaudeAgentClient binary resolution", () => {
  const logger = createTestLogger();

  test("resolves the installed Claude Code version", async () => {
    await expect(resolveClaudeCodeVersion()).resolves.toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("rejects a wrapper command's own version output instead of reading it as Claude Code's", async () => {
    const wrapperDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-version-"));
    const wrapperPath = path.join(wrapperDir, "wrapper");
    await fs.writeFile(wrapperPath, 'console.log("cux 0.4.1");\n');
    try {
      await expect(
        resolveClaudeCodeVersion({
          command: { mode: "replace", argv: [process.execPath, wrapperPath] },
        }),
      ).rejects.toThrow("Unable to parse Claude Code version from --version output");
    } finally {
      await fs.rm(wrapperDir, { recursive: true, force: true });
    }
  });

  test("resolves the version when the command forwards the Claude Code banner", async () => {
    const wrapperDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-version-"));
    const wrapperPath = path.join(wrapperDir, "wrapper");
    await fs.writeFile(wrapperPath, 'console.log("2.1.302 (Claude Code)");\n');
    try {
      await expect(
        resolveClaudeCodeVersion({
          command: { mode: "replace", argv: [process.execPath, wrapperPath] },
        }),
      ).resolves.toBe("2.1.302");
    } finally {
      await fs.rm(wrapperDir, { recursive: true, force: true });
    }
  });

  test("loads user, project, and local Claude settings", async () => {
    const queryReturn = vi.fn();
    queryReturn.mockResolvedValue(undefined);
    const queryFactory = vi.fn(() => ({
      close: vi.fn(),
      return: queryReturn,
    }));

    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    await expect(
      (
        session as unknown as {
          ensureQuery(): Promise<unknown>;
        }
      ).ensureQuery(),
    ).resolves.toBeDefined();

    expect(queryFactory.mock.calls[0]?.[0].options.settingSources).toEqual([
      "user",
      "project",
      "local",
    ]);

    await session.close();
  });

  test("uses the replace-command override binary when claude is not on PATH", async () => {
    const customClaudePath = "/path/to/custom-claude";
    vi.spyOn(executableUtils, "findExecutable").mockImplementation(async (name: string) => {
      if (name === "claude") {
        return null;
      }
      if (name === customClaudePath) {
        return customClaudePath;
      }
      return null;
    });

    const queryReturn = vi.fn();
    queryReturn.mockResolvedValue(undefined);
    const queryFactory = vi.fn(() => ({
      close: vi.fn(),
      return: queryReturn,
    }));

    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      runtimeSettings: {
        command: {
          mode: "replace",
          argv: [customClaudePath],
        },
      },
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    await expect(
      (
        session as unknown as {
          ensureQuery(): Promise<unknown>;
        }
      ).ensureQuery(),
    ).resolves.toBeDefined();

    expect(queryFactory.mock.calls[0]?.[0].options.pathToClaudeCodeExecutable).toBe(
      customClaudePath,
    );

    await session.close();
  });
});

describe("ClaudeAgentSession features", () => {
  const logger = createTestLogger();

  function createQueryMock() {
    let endQuery: (() => void) | null = null;
    const queryEnded = new Promise<void>((resolve) => {
      endQuery = resolve;
    });
    const queryReturn = vi.fn(async () => {
      endQuery?.();
    });
    const queryMock = {
      close: vi.fn(),
      return: queryReturn,
      applyFlagSettings: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      getContextUsage: vi.fn(async () => undefined),
      supportedCommands: vi.fn(async () => []),
      [Symbol.asyncIterator](): AsyncIterator<SDKMessage, void> {
        return {
          next: async () => {
            await queryEnded;
            return { value: undefined, done: true };
          },
        };
      },
    };
    const launches: Array<{ options: Record<string, unknown> }> = [];
    const queryFactory = vi.fn((input) => {
      launches.push(input);
      return queryMock;
    });
    return { queryFactory, queryMock, launches };
  }

  function createStreamingQueryMock() {
    const mock = createQueryMock();
    const messages: SDKMessage[] = [];
    let pending: ((result: IteratorResult<SDKMessage, void>) => void) | null = null;
    let ended = false;
    const finish = () => {
      ended = true;
      pending?.({ done: true, value: undefined });
      pending = null;
    };
    mock.queryMock.close.mockImplementation(finish);
    mock.queryMock.return.mockImplementation(async () => finish());
    mock.queryMock[Symbol.asyncIterator] = () => ({
      next: async () => {
        const message = messages.shift();
        if (message) return { done: false, value: message };
        if (ended) return { done: true, value: undefined };
        return new Promise<IteratorResult<SDKMessage, void>>((resolve) => {
          pending = resolve;
        });
      },
    });
    const push = (message: SDKMessage) => {
      if (pending) {
        pending({ done: false, value: message });
        pending = null;
      } else {
        messages.push(message);
      }
    };
    const interrupt = async () => {
      push(createAbortedResult() as unknown as SDKMessage);
    };
    Object.assign(mock.queryMock, { interrupt });
    return { ...mock, push };
  }

  async function startToolForClosure() {
    const mock = createStreamingQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory: mock.queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "default" });
    const events: AgentStreamEvent[] = [];
    let toolStarted!: () => void;
    const running = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const unsubscribe = session.subscribe((event) => {
      events.push(event);
      if (
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.status === "running"
      )
        toolStarted();
    });
    await session.startTurn("run the tool");
    mock.push({
      type: "stream_event",
      session_id: "closure-session",
      uuid: "00000000-0000-4000-8000-000000000001",
      parent_tool_use_id: null,
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "closure-tool", name: "Bash", input: {} },
      },
    });
    mock.push({
      type: "stream_event",
      session_id: "closure-session",
      uuid: "00000000-0000-4000-8000-000000000002",
      parent_tool_use_id: null,
      event: { type: "content_block_stop", index: 0 },
    });
    await running;
    return { ...mock, session, events, unsubscribe };
  }

  test("runtime close publishes tool cleanup without reporting a user turn cancellation", async () => {
    const fixture = await startToolForClosure();
    try {
      await fixture.session.close();
      expect(fixture.queryMock.close).toHaveBeenCalledTimes(1);
      expect(
        fixture.events.filter(
          (event) =>
            event.type === "timeline" &&
            event.item.type === "tool_call" &&
            event.item.status === "canceled",
        ),
      ).toHaveLength(1);
      expect(
        fixture.events.filter(
          (event) =>
            event.type === "turn_canceled" ||
            event.type === "turn_completed" ||
            event.type === "turn_failed",
        ),
      ).toEqual([]);
    } finally {
      fixture.unsubscribe();
      await fixture.session.close();
    }
  });

  test("explicit interruption still publishes tool cleanup and one turn cancellation", async () => {
    const fixture = await startToolForClosure();
    try {
      await fixture.session.interrupt();
      expect(
        fixture.events.filter(
          (event) =>
            event.type === "timeline" &&
            event.item.type === "tool_call" &&
            event.item.status === "canceled",
        ),
      ).toHaveLength(1);
      expect(fixture.events.filter((event) => event.type === "turn_canceled")).toHaveLength(1);
    } finally {
      fixture.unsubscribe();
      await fixture.session.close();
    }
  });

  test("runtime close resolves permissions once without reporting a user turn cancellation", async () => {
    const { queryFactory } = createQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "default" });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    const abort = new AbortController();
    try {
      await session.startTurn("run the tool");
      const canUseTool = queryFactory.mock.calls[0]?.[0].options.canUseTool;
      if (!canUseTool) throw new Error("Expected canUseTool callback");
      const permission = canUseTool(
        "Bash",
        { command: "printf test" },
        { signal: abort.signal, toolUseID: "tool-closed" },
      );
      const rejected = expect(permission).rejects.toThrow("Claude session closed");
      await session.close();
      abort.abort();
      await rejected;
      expect(session.getPendingPermissions()).toEqual([]);
      expect(events.filter(isPermissionResolvedEvent)).toHaveLength(1);
      expect(events.filter((event) => event.type === "turn_canceled")).toEqual([]);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("runtime close prevents a query from launching after pending options resolve", async () => {
    const { queryFactory } = createQueryMock();
    let optionsStarted!: () => void;
    let allowOptions!: () => void;
    const started = new Promise<void>((resolve) => {
      optionsStarted = resolve;
    });
    const allowed = new Promise<void>((resolve) => {
      allowOptions = resolve;
    });
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => {
        optionsStarted();
        await allowed;
        return "/test/claude/bin";
      },
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "default" });
    const turn = session.startTurn("must not run after closure");
    try {
      await started;
      await session.close();
      allowOptions();
      await turn;
      expect(queryFactory).not.toHaveBeenCalled();
    } finally {
      allowOptions();
      await turn;
      await session.close();
    }
  });

  test("publishes a resolution when the SDK aborts a permission callback", async () => {
    const { queryFactory } = createQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "default" });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    try {
      await session.startTurn("run the tool");
      const canUseTool = queryFactory.mock.calls[0]?.[0].options.canUseTool;
      if (!canUseTool) throw new Error("Expected canUseTool callback");
      const abort = new AbortController();
      const permission = canUseTool(
        "Bash",
        { command: "printf test" },
        { signal: abort.signal, toolUseID: "tool-aborted" },
      );
      abort.abort();

      await expect(permission).rejects.toThrow("Permission request aborted");
      expect(events.find(isPermissionResolvedEvent)).toMatchObject({
        type: "permission_resolved",
        provider: "claude",
        requestId: expect.any(String),
        resolution: { behavior: "deny", message: "Permission request canceled" },
      });
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("does not duplicate a resolution when interruption later aborts the SDK callback", async () => {
    const { queryFactory } = createStreamingQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "default" });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    try {
      await session.startTurn("run the tool");
      const canUseTool = queryFactory.mock.calls[0]?.[0].options.canUseTool;
      if (!canUseTool) throw new Error("Expected canUseTool callback");
      const abort = new AbortController();
      const permission = canUseTool(
        "Bash",
        { command: "printf test" },
        { signal: abort.signal, toolUseID: "tool-interrupted" },
      );

      const rejected = expect(permission).rejects.toThrow("Permission request canceled");
      await session.interrupt();
      abort.abort();

      await rejected;
      expect(events.filter(isPermissionResolvedEvent)).toEqual([
        expect.objectContaining({
          provider: "claude",
          resolution: { behavior: "deny", message: "Permission request canceled" },
        }),
      ]);
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("carries the SDK decision reason onto the permission request description", async () => {
    const { queryFactory } = createQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd(), modeId: "default" });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    try {
      await session.startTurn("run the tool");
      const canUseTool = queryFactory.mock.calls[0]?.[0].options.canUseTool;
      if (!canUseTool) throw new Error("Expected canUseTool callback");
      canUseTool(
        "Bash",
        { command: "printf test" },
        {
          toolUseID: "tool-hook-ask",
          decisionReason:
            "\u001b[33mHeredoc input to python3 -- cannot statically verify safety\u001b[0m",
        },
      ).catch(() => undefined);

      expect(events.find((event) => event.type === "permission_requested")).toMatchObject({
        type: "permission_requested",
        request: {
          name: "Bash",
          description: "Heredoc input to python3 -- cannot statically verify safety",
        },
      });
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("names the MCP server and tool on the permission request and the timeline", async () => {
    const { queryFactory } = createQueryMock();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({
      provider: "claude",
      cwd: process.cwd(),
      modeId: "default",
      // Claude writes this server as `my_docs` in tool names.
      mcpServers: { "my.docs": { type: "stdio", command: "docs-mcp" } },
    });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    try {
      await session.startTurn("search the docs");
      const canUseTool = queryFactory.mock.calls[0]?.[0].options.canUseTool;
      if (!canUseTool) throw new Error("Expected canUseTool callback");
      const ask = (toolName: string, options: Partial<Parameters<typeof canUseTool>[2]>) => {
        canUseTool(toolName, {}, { toolUseID: toolName, ...options }).catch(() => undefined);
      };
      ask("mcp__my_docs__search", {});
      // A server Paseo did not configure, which the SDK names itself.
      ask("mcp__team__wiki__read", { mcpServer: { name: "team__wiki", source: "user" } });
      const timeline = await (session as unknown as TestClaudeSession).translateMessageToEvents({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "search-1", name: "mcp__my_docs__search", input: {} }],
        },
      } as unknown as SDKMessage);

      expect(
        events.flatMap((event) =>
          event.type === "permission_requested" ? [event.request.mcp] : [],
        ),
      ).toEqual([
        { server: "my.docs", tool: "search" },
        { server: "team__wiki", tool: "read" },
      ]);
      expect(timeline).toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({
            callId: "search-1",
            mcp: { server: "my.docs", tool: "search" },
          }),
        }),
      );
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("passes exact configured Fable 5 IDs through to Claude Code", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-fable-5[1m]",
    });

    await (
      session as unknown as {
        ensureQuery(): Promise<unknown>;
      }
    ).ensureQuery();
    expect(queryFactory.mock.calls[0]?.[0].options.model).toBe("claude-fable-5[1m]");

    await session.setModel?.("claude-fable-5[1m]");
    expect(queryMock.setModel).toHaveBeenCalledWith("claude-fable-5[1m]");
    await session.close();
  });

  test("preapproves only granted Hub MCP tools while preserving Claude denies", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      providerOptions: {
        allowedTools: ["Read"],
        disallowedTools: ["Bash", "mcp__hub__reply"],
        sandbox: { enabled: true, failIfUnavailable: true },
      },
      mcpServers: { hub: { type: "http", url: "http://127.0.0.1/hub" } },
      toolPolicy: {
        preapproved: [{ kind: "mcp", server: "hub", tool: "finish_execution" }],
      },
    });

    await (
      session as unknown as {
        ensureQuery(): Promise<unknown>;
      }
    ).ensureQuery();

    expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({
      allowedTools: ["Read", "mcp__hub__finish_execution"],
      disallowedTools: ["Bash", "mcp__hub__reply"],
      sandbox: { enabled: true, failIfUnavailable: true },
    });
    expect(queryFactory.mock.calls[0]?.[0].options.allowedTools).not.toContain("mcp__hub__reply");
    await session.close();
  });

  test.each([
    { claudeCodeVersion: "2.1.326", expected: "initialize" },
    { claudeCodeVersion: "2.2.0", expected: "initialize" },
    { claudeCodeVersion: undefined, expected: "initialize" },
  ])(
    "delivers MCP servers by $expected for Claude Code $claudeCodeVersion",
    async ({ claudeCodeVersion, expected }) => {
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => {
          if (claudeCodeVersion === undefined) {
            throw new Error("Unable to parse Claude Code version from --version output");
          }
          return claudeCodeVersion;
        },
      });
      const session = await client.createSession({
        provider: "claude",
        cwd: process.cwd(),
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
            headers: { Authorization: "Bearer secret-token" },
          },
        },
      });

      await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();

      expect(queryFactory.mock.calls[0]?.[0].options.mcpServersDelivery).toBe(expected);
      await session.close();
    },
  );

  test("probes the configured Claude command in the workspace with the session environment", async () => {
    const { queryFactory, launches } = createQueryMock();
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "claude-mcp-workspace-"));
    const versionProbe = `
      const workspace = process.cwd().endsWith(${JSON.stringify(path.basename(cwd))});
      const selected = workspace && process.env.TEST_CLAUDE_WORKSPACE_VERSION;
      console.log((selected || "2.1.326") + " (Claude Code)");
    `;
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      runtimeSettings: {
        command: { mode: "replace", argv: [process.execPath, "-e", versionProbe, "--"] },
      },
    });
    try {
      const session = await client.createSession(
        {
          provider: "claude",
          cwd,
          mcpServers: { docs: { type: "http", url: "http://127.0.0.1/docs" } },
        },
        { env: { TEST_CLAUDE_WORKSPACE_VERSION: "2.1.325" } },
      );
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      try {
        await session.setModel?.("claude-sonnet-4-6");
        expect(launches).toHaveLength(1);
        expect(launches[0]?.options.mcpServers).toBeUndefined();
        expect(launches[0]?.options.mcpServersDelivery).toBeUndefined();
        expect(events).toContainEqual({
          type: "timeline",
          provider: "claude",
          item: {
            type: "notification",
            level: "warning",
            message: expect.stringMatching(/docs.*2\.1\.325.*2\.1\.326/s),
          },
        });
      } finally {
        await session.close();
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  test("setModel waits for in-flight launch flags, ignores rejected launches, updates active foreground turns, and keeps thinking unchanged on failure", async () => {
    const order: string[] = [];
    const { queryFactory, queryMock } = createQueryMock();
    let releaseFlags!: () => void;
    let enteredFlags!: () => void;
    const flagsEntered = new Promise<void>((resolve) => {
      enteredFlags = resolve;
    });
    const flagsGate = new Promise<void>((resolve) => {
      releaseFlags = resolve;
    });
    queryMock.applyFlagSettings.mockImplementation(async () => {
      enteredFlags();
      await flagsGate;
      order.push("flags:done");
    });
    queryMock.setModel.mockImplementation(async (model?: string) => {
      order.push(`setModel:${model ?? "null"}`);
    });

    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const orderedSession = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-6",
      providerOptions: { fast_mode: true },
    });
    try {
      const pendingCommands = orderedSession.listCommands!();
      await flagsEntered;
      const pendingSetModel = orderedSession.setModel!("claude-sonnet-4-6");
      releaseFlags();
      await Promise.all([pendingCommands, pendingSetModel]);
      expect(order).toEqual(["flags:done", "setModel:claude-sonnet-4-6", "flags:done"]);
    } finally {
      await orderedSession.close();
    }

    // Rejected flag setup must never receive a setModel call.
    const rejectedMock = createQueryMock();
    rejectedMock.queryMock.applyFlagSettings.mockRejectedValue(new Error("flag launch failed"));
    const rejectedClient = new ClaudeAgentClient({
      logger,
      queryFactory: rejectedMock.queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const rejectedSession = await rejectedClient.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-6",
      thinkingOptionId: "off",
      providerOptions: { fast_mode: true },
    });
    const rejectedEvents: AgentStreamEvent[] = [];
    rejectedSession.subscribe((event) => rejectedEvents.push(event));
    try {
      await expect(rejectedSession.setModel!("claude-fable-5-2")).rejects.toThrow(
        "flag launch failed",
      );
      expect(rejectedMock.queryMock.setModel).not.toHaveBeenCalled();
      expect(rejectedEvents.filter((event) => event.type === "thinking_option_changed")).toEqual(
        [],
      );
      expect((await rejectedSession.getRuntimeInfo()).model).toBe("claude-opus-4-6");
      rejectedMock.queryMock.applyFlagSettings.mockResolvedValue(undefined);
      await rejectedSession.listCommands!();
      expect(rejectedMock.launches.at(-1)?.options.model).toBe("claude-opus-4-6");
      expect(rejectedMock.launches.at(-1)?.options.thinking).toEqual({ type: "disabled" });
    } finally {
      await rejectedSession.close();
    }

    // Active foreground turn with a pending restart must still receive setModel.
    const streaming = createStreamingQueryMock();
    const fgClient = new ClaudeAgentClient({
      logger,
      queryFactory: streaming.queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const fgSession = await fgClient.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-6",
    });
    try {
      const runningTurn = fgSession.run("hold turn");
      streaming.push(createInitMessage("claude-fg-1") as SDKMessage);
      await vi.waitFor(() => expect(streaming.launches).toHaveLength(1));

      await fgSession.setThinkingOption!("high");
      await fgSession.setModel!("claude-sonnet-4-6");
      expect(streaming.queryMock.setModel).toHaveBeenCalledWith("claude-sonnet-4-6");

      streaming.push(
        createSuccessResult({ session_id: "claude-fg-1", result: "ok" }) as SDKMessage,
      );
      await runningTurn;
    } finally {
      await fgSession.close();
    }
  });

  test("degrades external MCP servers on Claude < 2.1.326 while keeping in-process Paseo tools, and re-enables them after upgrade", async () => {
    const { queryFactory, launches } = createQueryMock();
    let version = "2.1.325";
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => version,
    });
    const paseoTools: PaseoToolCatalog = {
      tools: new Map([
        [
          "list_agents",
          {
            name: "list_agents",
            description: "List agents",
            inputSchema: {},
            handler: async () => ({ content: [{ type: "text", text: "[]" }] }),
          },
        ],
      ]),
      getTool: (name) => paseoTools.tools.get(name),
      executeTool: async () => ({ content: [{ type: "text", text: "[]" }] }),
    };
    const config = {
      provider: "claude",
      cwd: process.cwd(),
      mcpServers: { docs: { type: "http", url: "http://127.0.0.1/docs" } },
    } as const;
    const existing = await client.createSession(config, { paseoTools });
    const events: AgentStreamEvent[] = [];
    existing.subscribe((event) => events.push(event));
    try {
      await existing.setModel?.("claude-sonnet-4-6");
      expect(launches).toHaveLength(1);
      expect(launches[0]?.options.mcpServersDelivery).toBeUndefined();
      expect(
        Object.keys((launches[0]?.options.mcpServers as Record<string, unknown>) ?? {}),
      ).toEqual(["paseo"]);
      expect(
        (launches[0]?.options.mcpServers as Record<string, { type?: string }>)?.paseo?.type,
      ).toBe("sdk");
      expect(
        events.filter((e) => e.type === "timeline" && e.item.type === "notification"),
      ).toHaveLength(1);

      // A second launch at the same old version does not duplicate the warning.
      await existing.setThinkingOption?.("high");
      await existing.setModel?.("claude-sonnet-4-6");
      expect(
        events.filter((e) => e.type === "timeline" && e.item.type === "notification"),
      ).toHaveLength(1);

      version = "2.1.326";
      const fresh = await client.createSession(config, { paseoTools });
      try {
        await fresh.setModel?.("claude-sonnet-4-6");
        await existing.setThinkingOption?.("low");
        await existing.setModel?.("claude-sonnet-4-6");

        expect(launches.slice(-2).map(({ options }) => options.mcpServersDelivery)).toEqual([
          "initialize",
          "initialize",
        ]);
        expect(
          Object.keys(
            (launches.at(-1)?.options.mcpServers as Record<string, unknown>) ?? {},
          ).sort(),
        ).toEqual(["docs", "paseo"]);
      } finally {
        await fresh.close();
      }
    } finally {
      await existing.close();
    }
  });

  async function connectInMemoryMcpTransport(server: McpSdkServerConfigWithInstance["instance"]) {
    const sent: Array<Record<string, unknown>> = [];
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    let closed = false;
    const transport: {
      onclose?: () => void;
      onerror?: (err: Error) => void;
      onmessage?: (msg: Record<string, unknown>) => void;
      start: () => Promise<void>;
      send: (msg: Record<string, unknown>) => Promise<void>;
      close: () => Promise<void>;
    } = {
      start: async () => undefined,
      send: async (msg) => {
        sent.push(msg);
        if (typeof msg.id === "number") {
          const resolve = pending.get(msg.id);
          if (resolve) {
            pending.delete(msg.id);
            resolve(msg);
          }
        }
      },
      close: async () => {
        closed = true;
        transport.onclose?.();
      },
    };
    await server.connect(transport as never);
    const request = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        pending.set(id, resolve);
        transport.onmessage?.({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
      });
    return {
      sent,
      request,
      notify: (method: string) => transport.onmessage?.({ jsonrpc: "2.0", method }),
      sendFireAndForget: (id: number, method: string, params?: Record<string, unknown>) =>
        transport.onmessage?.({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
      isClosed: () => closed,
    };
  }

  test("attaches in-process Paseo SDK MCP tools without probing Claude version, runs tools with progress, and cleans up on close", async () => {
    const { queryFactory, launches } = createQueryMock();
    const resolveVersion = vi.fn(async () => "2.1.300");
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion,
    });
    expect(client.capabilities.supportsNativePaseoTools).toBe(true);

    let slowAborted = false;
    let releaseSlow: (() => void) | null = null;
    const paseoTools: PaseoToolCatalog = {
      tools: new Map([
        [
          "echo_note",
          {
            name: "echo_note",
            title: "Echo note",
            description: "Echo a note with progress",
            inputSchema: { note: z.string() },
            handler: async () => ({ content: [{ type: "text", text: "unused" }] }),
          },
        ],
        [
          "slow_wait",
          {
            name: "slow_wait",
            description: "Wait until aborted",
            inputSchema: {},
            handler: async () => ({ content: [{ type: "text", text: "unused" }] }),
          },
        ],
      ]),
      getTool: (name) => paseoTools.tools.get(name),
      executeTool: async (name, rawArgs, context) => {
        if (name === "echo_note") {
          context?.notifyProgress?.();
          const note = (rawArgs as { note: string }).note;
          return { content: [{ type: "text", text: `echo:${note}` }], structuredContent: { note } };
        }
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
          context?.signal?.addEventListener("abort", () => {
            slowAborted = true;
            resolve();
          });
        });
        return { content: [{ type: "text", text: "aborted" }] };
      },
    };

    const session = await client.createSession(
      { provider: "claude", cwd: process.cwd() },
      { paseoTools },
    );
    resolveVersion.mockClear();
    try {
      await session.setModel?.("claude-sonnet-4-6");
      expect(resolveVersion).not.toHaveBeenCalled();
      expect(launches).toHaveLength(1);
      expect(launches[0]?.options.mcpServersDelivery).toBeUndefined();
      const sdkServer = (
        launches[0]?.options.mcpServers as
          | Record<string, McpSdkServerConfigWithInstance>
          | undefined
      )?.paseo;
      if (!sdkServer) throw new Error("Expected in-process paseo SDK MCP server");
      expect(sdkServer.type).toBe("sdk");
      expect(sdkServer.name).toBe("paseo");

      const rpc = await connectInMemoryMcpTransport(sdkServer.instance);
      await rpc.request(1, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "claude-code", version: "2.1.300" },
      });
      rpc.notify("notifications/initialized");

      const listResp = (await rpc.request(2, "tools/list")).result as {
        tools: Array<{ name: string }>;
      };
      expect(listResp.tools.map((t) => t.name).sort()).toEqual(["echo_note", "slow_wait"]);

      const callResp = (
        await rpc.request(3, "tools/call", {
          name: "echo_note",
          arguments: { note: "hi" },
          _meta: { progressToken: "pt-1" },
        })
      ).result as { content: Array<{ type: string; text: string }> };
      expect(rpc.sent).toContainEqual({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "pt-1", progress: 1 },
      });
      expect(callResp.content[0]?.text).toContain("echo:hi");

      // Start an in-flight tool call, then trigger a query restart and verify cleanup + fresh instance.
      rpc.sendFireAndForget(4, "tools/call", { name: "slow_wait", arguments: {} });
      await vi.waitFor(() => expect(releaseSlow).not.toBeNull());

      await session.setThinkingOption?.("high");
      await session.setModel?.("claude-sonnet-4-6");
      expect(rpc.isClosed()).toBe(true);
      expect(slowAborted).toBe(true);
      expect(launches).toHaveLength(2);
      const restartedServer = (
        launches[1]?.options.mcpServers as
          | Record<string, McpSdkServerConfigWithInstance>
          | undefined
      )?.paseo;
      if (!restartedServer) throw new Error("Expected restarted in-process paseo SDK MCP server");
      expect(restartedServer.type).toBe("sdk");
      expect(restartedServer.instance).not.toBe(sdkServer.instance);
    } finally {
      await session.close();
    }
  });

  test("omits mcpServers when Paseo tools are disabled and no external servers are configured", async () => {
    const { queryFactory, launches } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => "2.1.325",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    try {
      await session.setModel?.("claude-sonnet-4-6");
      expect(launches[0]?.options.mcpServers).toBeUndefined();
      expect(launches[0]?.options.mcpServersDelivery).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  test.each([
    { reportedVersion: "2.1.300", deliveryPhrase: "over stdin" },
    { reportedVersion: undefined, deliveryPhrase: "from the initialize request" },
  ])(
    "retries without external MCP servers when an unreadable wrapper hits the SDK old-version initialize error (version=$reportedVersion)",
    async ({ reportedVersion, deliveryPhrase }) => {
      const versionPart = reportedVersion ? ` (version ${reportedVersion})` : "";
      const sdkError = new Error(
        `This Claude Code${versionPart} is too old to read MCP servers ${deliveryPhrase}, so the session was ended and no further prompt was sent. Update the Claude Code you start through pathToClaudeCodeExecutable or spawnClaudeCodeProcess to 2.1.326 or newer, stop setting those options to use the bundled one, or set mcpServersDelivery: 'argv', which puts the servers' env and headers on Claude Code's command line, where other users of the machine can read them.`,
      );
      const launches: Array<{ options: Record<string, unknown> }> = [];
      const fallbackMock = createQueryMock();
      const queryFactory: ClaudeQueryFactory = vi.fn((input) => {
        launches.push(input as unknown as { options: Record<string, unknown> });
        if (launches.length === 1) {
          const reject = async (): Promise<never> => {
            throw sdkError;
          };
          return {
            close: vi.fn(),
            return: async () => undefined,
            initializationResult: reject,
            applyFlagSettings: reject,
            setModel: reject,
            setPermissionMode: reject,
            supportedCommands: reject,
            supportedModels: async () => [],
            getContextUsage: async () => undefined,
            [Symbol.asyncIterator]: () => ({ next: reject }),
          } as unknown as ReturnType<ClaudeQueryFactory>;
        }
        return {
          ...fallbackMock.queryMock,
          initializationResult: async () => ({ commands: [], models: [], agents: [] }),
          supportedCommands: async () => [{ name: "help", description: "Help" }],
          setPermissionMode: async () => undefined,
        } as unknown as ReturnType<ClaudeQueryFactory>;
      });

      const paseoTools: PaseoToolCatalog = {
        tools: new Map(),
        getTool: () => undefined,
        executeTool: async () => ({ content: [] }),
      };

      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => {
          throw new Error("Unable to parse Claude Code version from --version output");
        },
      });
      const session = await client.createSession(
        {
          provider: "claude",
          cwd: process.cwd(),
          mcpServers: {
            docs: {
              type: "http",
              url: "http://127.0.0.1:9999/mcp",
              headers: { Authorization: "Bearer secret-token" },
            },
          },
        },
        { paseoTools },
      );
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      try {
        await expect(session.listCommands?.()).resolves.toEqual(
          expect.arrayContaining([expect.objectContaining({ name: "help" })]),
        );
        expect(launches).toHaveLength(2);
        expect(launches[0]?.options.mcpServersDelivery).toBe("initialize");
        expect(
          Object.keys((launches[0]?.options.mcpServers as Record<string, unknown>) ?? {}).sort(),
        ).toEqual(["docs", "paseo"]);
        expect(launches[1]?.options.mcpServersDelivery).toBeUndefined();
        expect(
          Object.keys((launches[1]?.options.mcpServers as Record<string, unknown>) ?? {}),
        ).toEqual(["paseo"]);
        const expectedPattern = reportedVersion
          ? new RegExp(`docs.*${reportedVersion.replaceAll(".", "\\.")}.*2\\.1\\.326`, "s")
          : /docs.*2\.1\.326/s;
        expect(events).toContainEqual({
          type: "timeline",
          provider: "claude",
          item: {
            type: "notification",
            level: "warning",
            message: expect.stringMatching(expectedPattern),
          },
        });
      } finally {
        await session.close();
      }
    },
  );

  test("propagates non-version initialize failures without retrying when external MCP servers are configured", async () => {
    const initError = new Error("EPIPE: broken pipe");
    const launches: Array<{ options: Record<string, unknown> }> = [];
    const queryFactory: ClaudeQueryFactory = vi.fn((input) => {
      launches.push(input as unknown as { options: Record<string, unknown> });
      const reject = async (): Promise<never> => {
        throw initError;
      };
      return {
        close: vi.fn(),
        return: async () => undefined,
        initializationResult: reject,
        applyFlagSettings: reject,
        setModel: reject,
        setPermissionMode: reject,
        supportedCommands: reject,
        supportedModels: async () => [],
        getContextUsage: async () => undefined,
        [Symbol.asyncIterator]: () => ({ next: reject }),
      } as unknown as ReturnType<ClaudeQueryFactory>;
    });

    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => "2.1.326",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      mcpServers: { docs: { type: "http", url: "http://127.0.0.1:9999/mcp" } },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      await expect(session.listCommands?.()).rejects.toThrow("EPIPE: broken pipe");
      expect(launches).toHaveLength(1);
      expect(events.filter((e) => e.type === "timeline" && e.item.type === "notification")).toEqual(
        [],
      );
    } finally {
      await session.close();
    }
  });

  test("passes extra Claude Code CLI arguments to the SDK", async () => {
    const { queryFactory, launches } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      providerOptions: {
        extraArgs: { chrome: null, model: "x" },
      },
    });

    await expect(session.startTurn("hello")).resolves.toEqual({
      turnId: expect.stringMatching(/^foreground-turn-/),
    });

    expect(launches[0]?.options.extraArgs).toEqual({
      chrome: null,
      model: "x",
      "replay-user-messages": null,
    });
    await session.close();
  });

  test("keeps an extraArgs settings file when Paseo sets Claude flag settings", async () => {
    const settingsDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-settings-"));
    const settingsPath = path.join(settingsDir, "settings.json");
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ env: { ENABLE_TOOL_SEARCH: "false" }, permissions: { deny: ["Monitor"] } }),
    );
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-5-5",
      providerOptions: {
        extraArgs: { chrome: null, settings: settingsPath },
      },
    });

    await session.startTurn("hello");

    const options = queryFactory.mock.calls[0]?.[0].options;
    expect(options?.extraArgs).toEqual({ chrome: null, "replay-user-messages": null });
    expect(options?.settings).toEqual({
      env: { ENABLE_TOOL_SEARCH: "false" },
      permissions: { deny: ["Monitor"] },
      fastMode: false,
    });
    await session.close();
    await fs.rm(settingsDir, { recursive: true, force: true });
  });

  test("keeps inline extraArgs settings JSON for internal agents", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      internal: true,
      providerOptions: {
        extraArgs: { settings: '{"env":{"ENABLE_TOOL_SEARCH":"false"}}' },
      },
    });

    await session.startTurn("hello");

    const options = queryFactory.mock.calls[0]?.[0].options;
    expect(options?.extraArgs).toEqual({ "replay-user-messages": null });
    expect(options?.settings).toEqual({
      env: { ENABLE_TOOL_SEARCH: "false" },
      disableAllHooks: true,
    });
    await session.close();
  });

  test("lists Claude controls by model capability", async () => {
    const client = new ClaudeAgentClient({ logger, resolveVersion: async () => "2.1.284" });

    await expect(
      client.listControls({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-opus-4-8",
      }),
    ).resolves.toEqual({
      controls: [
        expect.objectContaining({ key: "fast_mode", type: "toggle" }),
        expect.objectContaining({ key: "ultracode", type: "toggle" }),
      ],
      options: {},
    });

    await expect(
      client.listControls({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-opus-4-8[1m]",
      }),
    ).resolves.toEqual({
      controls: [
        expect.objectContaining({ key: "fast_mode", type: "toggle" }),
        expect.objectContaining({ key: "ultracode", type: "toggle" }),
      ],
      options: {},
    });

    await expect(
      client.listControls({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-opus-4-8-20260101",
      }),
    ).resolves.toEqual({
      controls: [
        expect.objectContaining({ key: "fast_mode", type: "toggle" }),
        expect.objectContaining({ key: "ultracode", type: "toggle" }),
      ],
      options: {},
    });

    await expect(
      client.listControls({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-opus-5",
      }),
    ).resolves.toEqual({
      controls: [
        expect.objectContaining({ key: "fast_mode", type: "toggle" }),
        expect.objectContaining({ key: "ultracode", type: "toggle" }),
      ],
      options: {},
    });

    await expect(
      client.listControls({
        provider: "claude",
        cwd: process.cwd(),
        model: "openrouter/anthropic/claude-opus-4-8",
      }),
    ).resolves.toEqual({
      controls: [expect.objectContaining({ key: "ultracode", type: "toggle" })],
      options: {},
    });

    await expect(
      client.listControls({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-sonnet-5",
      }),
    ).resolves.toEqual({
      controls: [expect.objectContaining({ key: "ultracode", type: "toggle" })],
      options: {},
    });

    await expect(
      client.listControls({
        provider: "claude",
        cwd: process.cwd(),
        model: "claude-sonnet-4-6",
      }),
    ).resolves.toEqual({ controls: [], options: {} });
  });

  test("opens with Fast off on a model that has none, so unrelated options still apply", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-sonnet-5",
      providerOptions: { fast_mode: true },
    });

    expect(session.openOptionsPatch).toEqual({ fast_mode: false });
    await expect(session.applyOptions?.({ allowedTools: ["Read"] })).resolves.toBeUndefined();
    await session.close();
  });

  test("passes initial fast mode through Claude flag settings", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      providerOptions: { fast_mode: true },
    });

    await expect(
      (
        session as unknown as {
          ensureQuery(): Promise<unknown>;
        }
      ).ensureQuery(),
    ).resolves.toBeDefined();

    expect(queryFactory.mock.calls[0]?.[0].options.settings).toMatchObject({ fastMode: true });
    expect(queryMock.applyFlagSettings).toHaveBeenCalledWith({ fastMode: true });

    await session.close();
  });

  async function captureSdkUserMessage(prompt: AgentPromptInput): Promise<SDKUserMessage> {
    const { queryFactory, queryMock } = createQueryMock();
    let resolveSent: ((message: SDKUserMessage) => void) | null = null;
    const sent = new Promise<SDKUserMessage>((resolve) => {
      resolveSent = resolve;
    });
    queryFactory.mockImplementation((input: { prompt: AsyncIterable<SDKUserMessage> }) => {
      void (async () => {
        for await (const message of input.prompt) {
          resolveSent?.(message);
          break;
        }
      })();
      return queryMock;
    });
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd() });
    try {
      await session.startTurn(prompt);
      return await sent;
    } finally {
      await session.close();
    }
  }

  const issueAttachment: AgentAttachment = {
    type: "forge_issue",
    mimeType: "application/paseo-forge-issue",
    forge: "github",
    number: 12,
    title: "Fake issue for QA",
    url: "https://example.invalid/acme/app/issues/12",
    body: "This is an attached issue body.",
  };

  // Claude Code expands a slash command only when it is the last content block of the user
  // message, so an auto-attached issue or a pasted screenshot must not be appended after it.
  test("sends a typed slash command last when an attachment follows it", async () => {
    const message = await captureSdkUserMessage(
      buildAgentPrompt("/hello please", undefined, [issueAttachment]),
    );

    expect(message.message.content).toEqual([
      { type: "text", text: renderPromptAttachmentAsText(issueAttachment) },
      { type: "text", text: "/hello please" },
    ]);
  });

  test("sends a typed slash command last when an image follows it", async () => {
    const message = await captureSdkUserMessage(
      buildAgentPrompt("/hello please", [{ data: "aGk=", mimeType: "image/png" }], undefined),
    );

    expect(message.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
      { type: "text", text: "/hello please" },
    ]);
  });

  test("sends a typed slash command last when an image and image_paths attachment follow it and replays cleanly", async () => {
    const imagePaths = createImagePathsAttachment([
      {
        id: "u1",
        fileName: "screen.png",
        mimeType: "image/png",
        size: 8,
        path: "/uploads/u1/screen.png",
      },
    ])!;
    const message = await captureSdkUserMessage(
      buildAgentPrompt(
        "/hello please",
        [{ data: "aGk=", mimeType: "image/png" }],
        undefined,
        imagePaths,
      ),
    );

    expect(message.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
      { type: "text", text: imagePaths.text },
      { type: "text", text: "/hello please" },
    ]);

    const replayedJoinedText = message.message.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n\n");
    expect(projectAgentMessages({ type: "user_message", text: replayedJoinedText })).toEqual([
      { type: "user_message", text: "/hello please" },
    ]);
  });

  test("keeps typed text before attachments when it is not a slash command", async () => {
    const message = await captureSdkUserMessage(
      buildAgentPrompt("please look at this issue", undefined, [issueAttachment]),
    );

    expect(message.message.content).toEqual([
      { type: "text", text: "please look at this issue" },
      { type: "text", text: renderPromptAttachmentAsText(issueAttachment) },
    ]);
  });

  test("moves the typed slash command, not an attachment that reads like one", async () => {
    const chatHistory: AgentAttachment = {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      text: "/earlier command quoted from another chat",
    };
    const message = await captureSdkUserMessage(
      buildAgentPrompt("/hello please", undefined, [chatHistory, issueAttachment]),
    );

    expect(message.message.content).toEqual([
      { type: "text", text: chatHistory.text },
      { type: "text", text: renderPromptAttachmentAsText(issueAttachment) },
      { type: "text", text: "/hello please" },
    ]);
  });

  test("maps Ultracode to xhigh effort and Claude ultracode settings", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      thinkingOptionId: "ultracode",
    });

    await expect(session.startTurn("hello")).resolves.toEqual({
      turnId: expect.stringMatching(/^foreground-turn-/),
    });

    expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({
      effort: "xhigh",
      thinking: { type: "adaptive", display: "summarized" },
      settings: { ultracode: true },
    });

    await session.close();
  });

  test("keeps turn identities distinct across resumed session objects", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const handle = {
      provider: "claude" as const,
      sessionId: "saved-session",
      metadata: { cwd: process.cwd() },
    };
    const first = await client.resumeSession(handle);
    const firstTurn = await first.startTurn("first");
    await first.close();
    const resumed = await client.resumeSession(handle);
    try {
      const nextTurn = await resumed.startTurn("second");
      expect(nextTurn.turnId).not.toBe(firstTurn.turnId);
    } finally {
      await resumed.close();
    }
  });

  test("disables Claude hooks for internal agents only", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const internalSession = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      internal: true,
    });
    const userSession = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    await internalSession.startTurn("hello");
    await userSession.startTurn("hello");

    expect(queryFactory.mock.calls[0]?.[0].options.settings).toMatchObject({
      disableAllHooks: true,
    });
    expect(queryFactory.mock.calls[1]?.[0].options.settings).toBeUndefined();

    await internalSession.close();
    await userSession.close();
  });

  test("turns Claude thinking off without retaining an effort level", async () => {
    const { queryFactory, launches } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-sonnet-5",
      thinkingOptionId: "off",
    });

    await expect(session.startTurn("hello")).resolves.toEqual({
      turnId: expect.stringMatching(/^foreground-turn-/),
    });

    expect(launches[0]?.options.thinking).toEqual({ type: "disabled" });
    expect(launches[0]?.options).not.toHaveProperty("effort");

    await session.close();
  });

  test("pushes a steer into the exact active Claude query without starting another turn", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    try {
      const { turnId } = await session.startTurn("first turn");
      const input = queryFactory.mock.calls[0]?.[0].prompt as AsyncIterable<SDKUserMessage>;
      const iterator = input[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: "user" } });

      const admission = await session.steerActiveTurn?.("same turn follow-up", {
        expectedTurnId: turnId,
        clientMessageId: "steer-client-id",
      });
      expect(admission).toEqual({ status: "accepted", providerMessageId: expect.any(String) });
      if (admission?.status !== "accepted") throw new Error("Expected steer admission");
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          type: "user",
          priority: "next",
          uuid: admission.providerMessageId,
          message: { content: [{ type: "text", text: "same turn follow-up" }] },
        },
      });
      expect(events.filter((event) => event.type === "turn_started")).toHaveLength(1);

      await expect(
        session.steerActiveTurn?.("/rewind submitted-message-id", { expectedTurnId: turnId }),
      ).resolves.toEqual({ status: "unavailable" });
      let rewindReachedLiveInput = false;
      void iterator.next().then(() => {
        rewindReachedLiveInput = true;
        return undefined;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(rewindReachedLiveInput).toBe(false);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("accepts a steer while Claude compacts, so the compaction is not interrupted", async () => {
    const { queryFactory, push } = createStreamingQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    try {
      const { turnId } = await session.startTurn("/compact");
      const input = queryFactory.mock.calls[0]?.[0].prompt as AsyncIterable<SDKUserMessage>;
      const iterator = input[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: "user" } });
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "timeline",
            item: expect.objectContaining({ type: "user_message" }),
          }),
        ),
      );
      push({
        type: "system",
        subtype: "status",
        status: "compacting",
        session_id: "session-1",
      } as unknown as SDKMessage);
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "timeline",
            item: { type: "compaction", status: "loading" },
          }),
        ),
      );

      const admission = await session.steerActiveTurn?.("message during compaction", {
        expectedTurnId: turnId,
      });

      // Claude Code holds a `next` message until the compaction finishes. Refusing it makes the
      // manager replace the turn, and the interrupt cancels the compaction.
      expect(admission).toEqual({ status: "accepted", providerMessageId: expect.any(String) });
      await expect(iterator.next()).resolves.toMatchObject({
        value: { type: "user", priority: "next" },
      });
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("a human steer supersedes blocking permissions until Claude reads it", async () => {
    const claude = new FakeClaude();
    const session = await new ClaudeAgentClient({
      logger,
      queryFactory: claude.queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    }).createSession({ provider: "claude", cwd: process.cwd() });

    try {
      const { turnId } = await session.startTurn("first turn");
      await claude.received("first turn");
      const firstPermission = claude.askPermission("ExitPlanMode", { toolUseID: "tool-1" });
      expect(session.getPendingPermissions()).toHaveLength(1);

      await expect(
        session.steerActiveTurn?.("review this instead", {
          expectedTurnId: turnId,
          clearPendingPermissions: true,
        }),
      ).resolves.toEqual({ status: "accepted", providerMessageId: expect.any(String) });
      await expect(firstPermission).resolves.toMatchObject({
        behavior: "deny",
        interrupt: undefined,
        message: expect.stringContaining("message instead of approving"),
      });
      await expect(claude.askPermission("Write", { toolUseID: "tool-2" })).resolves.toMatchObject({
        behavior: "deny",
        interrupt: undefined,
      });

      await claude.received("review this instead");
      claude.emit(claude.lifecycle("review this instead", "started"));
      await claude.drained();
      const laterPermission = claude.askPermission("Write", { toolUseID: "tool-3" });
      expect(session.getPendingPermissions()).toHaveLength(1);
      const requestId = session.getPendingPermissions()[0]!.id;
      await session.respondToPermission(requestId, { behavior: "deny", message: "test cleanup" });
      await expect(laterPermission).resolves.toMatchObject({ behavior: "deny" });
    } finally {
      await session.close();
    }
  });

  test("a non-human steer leaves a pending permission for the user", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const internal = session as unknown as {
      handlePermissionRequest(
        name: string,
        input: Record<string, unknown>,
        options: Record<string, unknown>,
      ): Promise<PermissionResult>;
    };

    try {
      const { turnId } = await session.startTurn("first turn");
      const permission = internal.handlePermissionRequest("Write", {}, { toolUseID: "tool-1" });
      await expect(
        session.steerActiveTurn?.("system notification", { expectedTurnId: turnId }),
      ).resolves.toEqual({ status: "accepted", providerMessageId: expect.any(String) });
      expect(session.getPendingPermissions()).toHaveLength(1);
      const requestId = session.getPendingPermissions()[0]!.id;
      await session.respondToPermission(requestId, { behavior: "deny", message: "test cleanup" });
      await expect(permission).resolves.toMatchObject({ behavior: "deny" });
    } finally {
      await session.close();
    }
  });

  test.each([
    ["supported model", "claude-opus-4-8", { type: "disabled" }, undefined],
    ["Opus 5.6", "claude-opus-5-6", { type: "adaptive", display: "summarized" }, "medium"],
    ["Sonnet 5.6", "claude-sonnet-5-6", { type: "adaptive", display: "summarized" }, "medium"],
    ["Fable 5.2", "claude-fable-5-2", { type: "adaptive", display: "summarized" }, "medium"],
    ["Haiku 5.5", "claude-haiku-5-5", { type: "adaptive", display: "summarized" }, "medium"],
    ["unsupported model", "claude-fable-5", { type: "adaptive", display: "summarized" }, "high"],
    ["custom model", "openrouter/anthropic/claude-opus-4-8", undefined, undefined],
    ["provider default", null, undefined, undefined],
  ])("reconciles Off when switching to a %s", async (_label, modelId, thinking, effort) => {
    const { queryFactory, launches } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-sonnet-5",
      thinkingOptionId: "off",
    });

    await session.setModel?.(modelId);
    await session.startTurn("hello");

    expect(launches.at(-1)?.options.thinking).toEqual(thinking);
    expect(launches.at(-1)?.options.effort).toBe(effort);

    await session.close();
  });

  test("rejects disabled thinking when the active model does not support it", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-fable-5",
    });

    await expect(session.setThinkingOption?.("off")).rejects.toThrow(
      "Thinking option 'off' is not available for model 'claude-fable-5'",
    );

    await session.close();
  });

  test.each(["claude-opus-5-6", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"])(
    "rejects disabled thinking on %s, which only runs with adaptive thinking",
    async (model) => {
      const { queryFactory } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({
        provider: "claude",
        cwd: process.cwd(),
        model,
      });

      await expect(session.setThinkingOption?.("off")).rejects.toThrow(
        `Thinking option 'off' is not available for model '${model}'`,
      );

      await session.close();
    },
  );

  test.each(["claude-opus-5-7", "my-gateway/coder"])(
    "sends Off and Extra High for the unknown model %s to Claude Code",
    async (model) => {
      const { queryFactory, launches } = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => "2.1.354",
      });
      const session = await client.createSession({ provider: "claude", cwd: process.cwd(), model });

      expect(session.controls?.map((control) => control.key)).toEqual(["ultracode"]);
      await session.setThinkingOption?.("off");
      await session.startTurn("hello");
      expect(launches.at(-1)?.options.thinking).toEqual({ type: "disabled" });

      await session.close();

      const xhigh = await client.createSession({
        provider: "claude",
        cwd: process.cwd(),
        model,
        thinkingOptionId: "xhigh",
      });
      await xhigh.startTurn("hello");
      expect(launches.at(-1)?.options.effort).toBe("xhigh");

      await xhigh.close();
    },
  );

  test("opens an incompatible disabled-thinking config without wedging and rejects it on prompt send", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });

    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-fable-5",
      thinkingOptionId: "off",
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      await expect(session.startTurn("hello")).rejects.toThrow(
        "Thinking option 'off' is not available for model 'claude-fable-5'",
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_failed",
          error: expect.stringContaining(
            "Thinking option 'off' is not available for model 'claude-fable-5'",
          ),
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("returns a next-turn notice when changing Claude thinking during an active turn", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
    });

    await expect(session.startTurn("hello")).resolves.toEqual({
      turnId: expect.stringMatching(/^foreground-turn-/),
    });

    await expect(session.setThinkingOption?.("ultracode")).resolves.toEqual({
      type: "warning",
      message: "Thinking level applies next turn",
    });

    await session.close();
  });

  test("toggles fast mode on the active query without restarting it", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
    });

    await (
      session as unknown as {
        ensureQuery(): Promise<unknown>;
      }
    ).ensureQuery();
    await session.applyOptions?.({ fast_mode: true });

    expect(queryFactory).toHaveBeenCalledTimes(1);
    expect(queryMock.applyFlagSettings).toHaveBeenLastCalledWith({ fastMode: true });
    expect(queryMock.close).not.toHaveBeenCalled();
    expect(queryMock.return).not.toHaveBeenCalled();

    await session.close();
  });

  test("rejects a change to a launch option while the first query is starting", async () => {
    const { queryFactory } = createQueryMock();
    let releaseBinary!: () => void;
    const binaryLookup = new Promise<void>((resolve) => {
      releaseBinary = resolve;
    });
    let lookupStarted!: () => void;
    const lookupEntered = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => {
        lookupStarted();
        await binaryLookup;
        return "/test/claude/bin";
      },
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      providerOptions: { disallowedTools: ["Bash"] },
    });

    const turn = session.startTurn("hello");
    await lookupEntered;
    await expect(session.applyOptions?.({ disallowedTools: [] })).rejects.toThrow(
      /disallowedTools.*cannot change on a running session/,
    );
    releaseBinary();
    await turn;

    expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({ disallowedTools: ["Bash"] });
    await session.close();
  });

  test("a patch before the first prompt keeps the restrictions the session opened with", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      providerOptions: {
        disallowedTools: ["Bash"],
        sandbox: { enabled: true, failIfUnavailable: true },
      },
    });

    await session.applyOptions?.({ fast_mode: true });
    await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();

    expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({
      disallowedTools: ["Bash"],
      sandbox: { enabled: true, failIfUnavailable: true },
    });
    await session.close();
  });

  test("an option Claude reads when it starts changes before the query exists and is rejected after", async () => {
    const { queryFactory } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      providerOptions: { disallowedTools: ["Bash"] },
    });

    await session.applyOptions?.({ disallowedTools: ["Bash", "Write"] });
    await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
    expect(queryFactory.mock.calls[0]?.[0].options).toMatchObject({
      disallowedTools: ["Bash", "Write"],
    });

    // The query now runs with these; replacing it would end its background work.
    await expect(session.applyOptions?.({ disallowedTools: [] })).rejects.toThrow(
      /disallowedTools.*cannot change on a running session/,
    );
    // The same value is not a change, and Fast still applies.
    await expect(
      session.applyOptions?.({ disallowedTools: ["Bash", "Write"], fast_mode: true }),
    ).resolves.toBeUndefined();
    expect(queryFactory).toHaveBeenCalledTimes(1);
    await session.close();
  });

  test("switching to a model without Fast turns it off, reports that, and later patches still apply", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      providerOptions: { fast_mode: true },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.setModel?.("claude-fable-5");

    expect(queryMock.applyFlagSettings).toHaveBeenLastCalledWith({ fastMode: false });
    const reported = events.filter((event) => event.type === "options_changed");
    expect(reported).toEqual([
      { type: "options_changed", provider: "claude", patch: { fast_mode: false } },
    ]);
    // With a `config.json` default of `fast_mode: true`, the agent's effective options must
    // still read Fast as off: a removed key would let the default fill `true` back in.
    const stored = applyProviderOptionsPatch({
      options: { fast_mode: true },
      patch: reported[0].patch,
    });
    expect(mergeProviderOptions({ fast_mode: true }, stored)).toEqual({ fast_mode: false });
    await expect(session.applyOptions?.({ fast_mode: null })).resolves.toBeUndefined();
    await session.close();
  });

  test("removing fast_mode turns Fast off", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
    });
    await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
    await session.applyOptions?.({ fast_mode: true });

    await session.applyOptions?.({ fast_mode: null });

    expect(queryMock.applyFlagSettings).toHaveBeenLastCalledWith({ fastMode: false });
    await session.close();
  });

  test("retries a fast mode change the runtime rejected", async () => {
    const { queryFactory, queryMock } = createQueryMock();
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
    });
    await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
    queryMock.applyFlagSettings.mockClear();
    queryMock.applyFlagSettings.mockRejectedValueOnce(new Error("runtime unavailable"));

    await expect(session.applyOptions?.({ fast_mode: true })).rejects.toThrow(
      "runtime unavailable",
    );
    await session.applyOptions?.({ fast_mode: true });

    expect(queryMock.applyFlagSettings).toHaveBeenCalledTimes(2);
    expect(queryMock.applyFlagSettings).toHaveBeenLastCalledWith({ fastMode: true });

    await session.close();
  });

  test("fast mode survives a daemon restart through the stored providerOptions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-fast-restart-"));
    const storagePath = path.join(root, "agents");
    const makeClient = () => {
      const mock = createQueryMock();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory: mock.queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      return { ...mock, client };
    };
    const agentId = "00000000-0000-4000-8000-0000000000f1";
    const before = makeClient();
    const storage = new AgentStorage(storagePath, logger);
    const manager = new AgentManager({
      clients: { claude: before.client },
      registry: storage,
      logger,
    });
    try {
      await manager.createAgent(
        { provider: "claude", cwd: root, model: "claude-opus-4-8" },
        agentId,
        { workspaceId: undefined },
      );
      await manager.applyAgentConfig(agentId, { options: { fast_mode: true } });
      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();

      const after = makeClient();
      const restartedStorage = new AgentStorage(storagePath, logger);
      const restarted = new AgentManager({
        clients: { claude: after.client },
        registry: restartedStorage,
        logger,
      });
      const agent = await ensureAgentLoaded(agentId, {
        agentManager: restarted,
        agentStorage: restartedStorage,
        logger,
      });
      const session = (agent as unknown as { session: { ensureQuery(): Promise<unknown> } | null })
        .session;
      await session?.ensureQuery();

      expect(restarted.getAgent(agentId)?.config.providerOptions).toEqual({ fast_mode: true });
      expect(after.queryFactory.mock.calls[0]?.[0].options.settings).toMatchObject({
        fastMode: true,
      });
      await restarted.closeAgent(agentId);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("normalizeClaudeAskUserQuestionUpdatedInput", () => {
  test("marks Claude AskUserQuestion options as allowing other answers", () => {
    expect(
      normalizeClaudeAskUserQuestionRequestInput("AskUserQuestion", {
        questions: [
          {
            question: "Which provider should I use?",
            header: "Provider",
            options: [
              { label: "Claude", description: "Use Claude Code" },
              { label: "Codex", description: "Use Codex" },
            ],
            multiSelect: false,
          },
        ],
      }),
    ).toEqual({
      questions: [
        {
          question: "Which provider should I use?",
          header: "Provider",
          options: [
            { label: "Claude", description: "Use Claude Code" },
            { label: "Codex", description: "Use Codex" },
          ],
          multiSelect: false,
          allowOther: true,
        },
      ],
    });
  });

  test("maps frontend header-keyed answers to Claude question text keys", () => {
    expect(
      normalizeClaudeAskUserQuestionUpdatedInput(
        {
          questions: [
            {
              question: "Which provider should I use?",
              header: "Provider",
              options: [],
              multiSelect: false,
            },
          ],
          answers: { Provider: "Claude" },
        },
        undefined,
      ),
    ).toEqual({
      questions: [
        {
          question: "Which provider should I use?",
          header: "Provider",
          options: [],
          multiSelect: false,
        },
      ],
      answers: { "Which provider should I use?": "Claude" },
    });
  });

  test("uses fallback request questions when response only includes answers", () => {
    expect(
      normalizeClaudeAskUserQuestionUpdatedInput(
        {
          answers: { Provider: "Codex" },
        },
        {
          questions: [
            {
              question: "Which provider should I use?",
              header: "Provider",
              options: [],
              multiSelect: false,
            },
          ],
        },
      ),
    ).toEqual({
      questions: [
        {
          question: "Which provider should I use?",
          header: "Provider",
          options: [],
          multiSelect: false,
        },
      ],
      answers: { "Which provider should I use?": "Codex" },
    });
  });

  test("respondToPermission preserves full question input when UI returns answers-only payload", async () => {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    const request = {
      id: "permission-question-1",
      provider: "claude",
      name: "AskUserQuestion",
      kind: "question",
      input: {
        questions: [
          {
            question: "Which provider should I use?",
            header: "Provider",
            options: [],
            multiSelect: false,
          },
        ],
      },
    };

    const resultPromise = new Promise<unknown>((resolve, reject) => {
      (
        session as unknown as {
          pendingPermissions: Map<
            string,
            {
              request: typeof request;
              resolve: (value: unknown) => void;
              reject: (error: Error) => void;
            }
          >;
        }
      ).pendingPermissions.set(request.id, {
        request,
        resolve,
        reject,
      });
    });

    try {
      await session.respondToPermission(request.id, {
        behavior: "allow",
        updatedInput: {
          answers: { Provider: "Claude" },
        },
      });

      await expect(resultPromise).resolves.toEqual({
        behavior: "allow",
        updatedInput: {
          questions: [
            {
              question: "Which provider should I use?",
              header: "Provider",
              options: [],
              multiSelect: false,
            },
          ],
          answers: { "Which provider should I use?": "Claude" },
        },
        updatedPermissions: undefined,
      });
    } finally {
      await session.close();
    }
  });

  test("denying a plan leaves the plan readable in the timeline", async () => {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    const request = {
      id: "permission-plan-1",
      provider: "claude",
      name: "ExitPlanMode",
      kind: "plan",
      input: { plan: "Ship the thing" },
    };

    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    new Promise<unknown>((resolve, reject) => {
      (
        session as unknown as {
          pendingPermissions: Map<
            string,
            {
              request: typeof request;
              resolve: (value: unknown) => void;
              reject: (error: Error) => void;
            }
          >;
        }
      ).pendingPermissions.set(request.id, { request, resolve, reject });
    }).catch(() => undefined);

    try {
      await session.respondToPermission(request.id, {
        behavior: "deny",
        message: "The user answered with a message instead of approving.",
      });

      const planRow = events.find(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.name === "plan_approval",
      );
      expect(planRow).toBeDefined();
      const item = (planRow as { item: Extract<AgentTimelineItem, { type: "tool_call" }> }).item;
      expect(item.detail).toEqual({ type: "plan", text: "Ship the thing" });
      expect(item.metadata).toMatchObject({ approved: false });
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("respondToPermission maps other answer text back to Claude question keys", async () => {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    const request = {
      id: "permission-question-2",
      provider: "claude",
      name: "AskUserQuestion",
      kind: "question",
      input: normalizeClaudeAskUserQuestionRequestInput("AskUserQuestion", {
        questions: [
          {
            question: "Which provider should I use?",
            header: "Provider",
            options: [
              { label: "Claude", description: "Use Claude Code" },
              { label: "Codex", description: "Use Codex" },
            ],
            multiSelect: false,
          },
        ],
      }),
    };

    const resultPromise = new Promise<unknown>((resolve, reject) => {
      (
        session as unknown as {
          pendingPermissions: Map<
            string,
            {
              request: typeof request;
              resolve: (value: unknown) => void;
              reject: (error: Error) => void;
            }
          >;
        }
      ).pendingPermissions.set(request.id, {
        request,
        resolve,
        reject,
      });
    });

    try {
      await session.respondToPermission(request.id, {
        behavior: "allow",
        updatedInput: {
          answers: { Provider: "Use both" },
        },
      });

      await expect(resultPromise).resolves.toEqual({
        behavior: "allow",
        updatedInput: {
          questions: [
            {
              question: "Which provider should I use?",
              header: "Provider",
              options: [
                { label: "Claude", description: "Use Claude Code" },
                { label: "Codex", description: "Use Codex" },
              ],
              multiSelect: false,
            },
          ],
          answers: { "Which provider should I use?": "Use both" },
        },
        updatedPermissions: undefined,
      });
    } finally {
      await session.close();
    }
  });
});

describe("ClaudeAgentClient.listImportableSessions", () => {
  async function descriptorFixture(count: number) {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-errors-"));
    const projectDir = path.join(configDir, "projects", "errors");
    await fs.mkdir(projectDir, { recursive: true });
    const files: string[] = [];
    const descriptors: ImportableProviderSession[] = [];
    const logs: unknown[] = [];
    for (let index = 0; index < count; index += 1) {
      const file = path.join(projectDir, `${index}.jsonl`);
      const timestamp = new Date(Date.UTC(2026, 0, 1) + (count - index) * 1000);
      await fs.writeFile(
        file,
        JSON.stringify({
          type: "user",
          sessionId: `session-${index}`,
          cwd: "/errors",
          message: { content: `Prompt ${index}` },
        }),
      );
      await fs.utimes(file, timestamp, timestamp);
      files.push(file);
      descriptors.push({
        providerHandleId: `session-${index}`,
        cwd: "/errors",
        title: `Prompt ${index}`,
        firstPromptPreview: `Prompt ${index}`,
        lastPromptPreview: `Prompt ${index}`,
        lastActivityAt: timestamp,
      });
    }
    const options = {
      logger: pino({ level: "warn" }, { write: (line: string) => logs.push(JSON.parse(line)) }),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
    };
    return {
      files,
      descriptors,
      logs,
      options,
      cleanup: () => fs.rm(configDir, { recursive: true, force: true }),
    };
  }

  const cannotEnforceFilePermissions = process.platform === "win32" || process.getuid?.() === 0;
  const discoveryPermissionCases = [
    { label: "project enumeration", mode: 0, deniedSuffix: "", existingSuffix: "" },
    {
      label: "candidate stat",
      mode: 0o400,
      deniedSuffix: "hidden.jsonl",
      existingSuffix: "0.jsonl",
    },
  ];
  test.skipIf(cannotEnforceFilePermissions).each(discoveryPermissionCases)(
    "logs denied $label while discovering a healthy project",
    async ({ mode, deniedSuffix }) => {
      const fixture = await descriptorFixture(1);
      const projectsRoot = path.dirname(path.dirname(fixture.files[0]!));
      const deniedProject = path.join(projectsRoot, "denied-project");
      await fs.mkdir(deniedProject);
      try {
        await fs.writeFile(path.join(deniedProject, "hidden.jsonl"), '{"type":"user"}');
        await fs.chmod(deniedProject, mode);
        const client = new ClaudeAgentClient(fixture.options);
        await expect(client.listImportableSessions({ limit: 2 })).resolves.toEqual(
          fixture.descriptors,
        );
        expect(fixture.logs).toEqual([
          expect.objectContaining({
            path: path.join(deniedProject, deniedSuffix),
            err: expect.objectContaining({ code: "EACCES" }),
            msg: "Skipping Claude session discovery path with denied access",
          }),
        ]);
      } finally {
        await fs.chmod(deniedProject, 0o700);
        await fixture.cleanup();
      }
    },
  );

  test.skipIf(cannotEnforceFilePermissions).each(discoveryPermissionCases)(
    "surfaces a provider error when $label denies discovery in every project",
    async ({ mode, deniedSuffix, existingSuffix }) => {
      const fixture = await descriptorFixture(1);
      const existingProject = path.dirname(fixture.files[0]!);
      const deniedProject = path.join(path.dirname(existingProject), "denied-project");
      await fs.mkdir(deniedProject);
      try {
        await fs.writeFile(path.join(deniedProject, "hidden.jsonl"), '{"type":"user"}');
        await fs.chmod(existingProject, mode);
        await fs.chmod(deniedProject, mode);
        const client = new ClaudeAgentClient(fixture.options);
        await expect(client.listImportableSessions({ limit: 2 })).rejects.toMatchObject({
          name: "AggregateError",
          message: expect.stringContaining("no transcripts could be discovered"),
          errors: expect.arrayContaining([
            expect.objectContaining({
              code: "EACCES",
              path: path.join(existingProject, existingSuffix),
            }),
            expect.objectContaining({
              code: "EACCES",
              path: path.join(deniedProject, deniedSuffix),
            }),
          ]),
        });
        expect(fixture.logs).toHaveLength(2);
        expect(fixture.logs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: path.join(existingProject, existingSuffix),
              err: expect.objectContaining({ code: "EACCES" }),
            }),
            expect.objectContaining({
              path: path.join(deniedProject, deniedSuffix),
              err: expect.objectContaining({ code: "EACCES" }),
            }),
          ]),
        );
      } finally {
        await fs.chmod(existingProject, 0o700);
        await fs.chmod(deniedProject, 0o700);
        await fixture.cleanup();
      }
    },
  );

  test.skipIf(cannotEnforceFilePermissions)(
    "isolates an actual access-denied transcript while returning a healthy session",
    async () => {
      const fixture = await descriptorFixture(2);
      try {
        await fs.chmod(fixture.files[0]!, 0);
        const client = new ClaudeAgentClient(fixture.options);
        await expect(client.listImportableSessions({ limit: 2 })).resolves.toEqual([
          fixture.descriptors[1],
        ]);
        expect(fixture.logs).toEqual([
          expect.objectContaining({
            path: fixture.files[0],
            err: expect.objectContaining({ code: "EACCES" }),
            msg: "Skipping Claude transcript with unreadable import metadata",
          }),
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  test.skipIf(cannotEnforceFilePermissions)(
    "surfaces a provider error when every actual candidate is access denied",
    async () => {
      const fixture = await descriptorFixture(2);
      try {
        await Promise.all(fixture.files.map((file) => fs.chmod(file, 0)));
        const client = new ClaudeAgentClient(fixture.options);
        await expect(client.listImportableSessions({ limit: 2 })).rejects.toMatchObject({
          name: "AggregateError",
          errors: fixture.files.map((file) =>
            expect.objectContaining({ code: "EACCES", path: file }),
          ),
          message: expect.stringContaining(
            "all 2 candidate transcripts have unreadable import metadata",
          ),
        });
        expect(fixture.logs).toHaveLength(2);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  test("returns an empty listing for readable transcripts without import metadata", async () => {
    const fixture = await descriptorFixture(2);
    try {
      await Promise.all(fixture.files.map((file) => fs.writeFile(file, '{"type":"assistant"}')));
      const client = new ClaudeAgentClient(fixture.options);
      await expect(client.listImportableSessions({ limit: 2 })).resolves.toEqual([]);
      expect(fixture.logs).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  test("refreshes descriptors after append, rewrite, replacement, and deletion", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-cache-"));
    try {
      const projectDir = path.join(configDir, "projects", "changing-transcript");
      await fs.mkdir(projectDir, { recursive: true });
      const sessionFile = path.join(projectDir, "changing.jsonl");
      const initial = `${JSON.stringify({
        type: "user",
        sessionId: "changing-session",
        cwd: "/changing-project",
        message: { content: "First prompt" },
      })}\n`;
      function title(customTitle: string): string {
        return `${JSON.stringify({ type: "custom-title", customTitle })}\n`;
      }
      await fs.writeFile(sessionFile, initial + title("First title"));
      const timestamp = new Date("2026-06-01T12:00:00.000Z");
      await fs.utimes(sessionFile, timestamp, timestamp);

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      });
      const first = await client.listImportableSessions({ limit: 1 });
      expect(first.map((session) => session.title)).toEqual(["First title"]);
      // Callers must not be able to mutate a cached descriptor, including its Date.
      first[0]!.title = "Changed by caller";
      first[0]!.lastActivityAt.setTime(0);
      const repeated = await Promise.all([
        client.listImportableSessions({ limit: 1 }),
        client.listImportableSessions({ limit: 1 }),
      ]);
      expect(repeated.map((sessions) => [sessions[0]!.title, sessions[0]!.lastActivityAt])).toEqual(
        [
          ["First title", timestamp],
          ["First title", timestamp],
        ],
      );

      repeated[0]![0]!.title = "Changed by overlapping caller";
      repeated[0]![0]!.lastActivityAt.setTime(0);
      expect([repeated[1]![0]!.title, repeated[1]![0]!.lastActivityAt]).toEqual([
        "First title",
        timestamp,
      ]);

      await fs.appendFile(sessionFile, title("After append"));
      expect(
        (await client.listImportableSessions({ limit: 1 })).map((session) => session.title),
      ).toEqual(["After append"]);

      // Same-length rewrites with a restored mtime still invalidate the descriptor.
      await fs.writeFile(sessionFile, initial + title("Other title"));
      await fs.utimes(sessionFile, timestamp, timestamp);
      expect(
        (await client.listImportableSessions({ limit: 1 })).map((session) => session.title),
      ).toEqual(["Other title"]);

      const replacement = path.join(projectDir, "replacement.tmp");
      await fs.writeFile(replacement, initial + title("Final title"));
      await fs.utimes(replacement, timestamp, timestamp);
      await fs.rename(replacement, sessionFile);
      expect(
        (await client.listImportableSessions({ limit: 1 })).map((session) => session.title),
      ).toEqual(["Final title"]);

      await fs.unlink(sessionFile);
      await expect(client.listImportableSessions({ limit: 1 })).resolves.toEqual([]);
    } finally {
      await fs.rm(configDir, { recursive: true, force: true });
    }
  });

  test.each([
    { providers: 1, requestsPerProvider: 4 },
    { providers: 5, requestsPerProvider: 3 },
  ])(
    "discovers large histories with $providers providers and $requestsPerProvider requests each",
    async ({ providers, requestsPerProvider }) => {
      const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-heap-"));
      try {
        const projectDir = path.join(configDir, "projects", "large-transcript");
        await fs.mkdir(projectDir, { recursive: true });
        const sessionFile = path.join(projectDir, "large.jsonl");
        const transcript = await fs.open(sessionFile, "w");
        try {
          await transcript.writeFile(
            `${JSON.stringify({
              type: "user",
              sessionId: "large-session",
              cwd: "/large-project",
              message: { content: "First prompt" },
            })}\r\n`,
          );
          const block = `${JSON.stringify({ type: "assistant", text: "x".repeat(1024) })}\n`.repeat(
            1024,
          );
          for (let index = 0; index < 128; index += 1) {
            await transcript.writeFile(block);
          }
          // A malformed record must not hide the final unterminated record.
          await transcript.writeFile(
            `incomplete json\n${JSON.stringify({
              type: "user",
              message: { content: "Last prompt 🐢" },
            })}`,
          );
        } finally {
          await transcript.close();
        }

        const childImports = `
            import { deepStrictEqual } from "node:assert";
            import { ClaudeAgentClient } from ${JSON.stringify(new URL("./agent.ts", import.meta.url).href)};
            import pino from ${JSON.stringify(import.meta.resolve("pino"))};
        `;
        // Cap the listing at its own budget on top of what loading the modules retains. A fixed
        // cap also counted the module graph, which grows with unrelated imports.
        const { stdout: loadedHeap } = await promisify(execFile)(process.execPath, [
          "--expose-gc",
          "--import",
          import.meta.resolve("tsx"),
          "--input-type=module",
          "--eval",
          `${childImports}
            globalThis.gc();
            console.log(process.memoryUsage().heapUsed);
          `,
        ]);
        // Well under the 128 MiB transcript, so loading a whole history still runs out of heap.
        const listingBudgetMiB = 64;
        const heapCapMiB = Math.ceil(Number(loadedHeap) / (1024 * 1024)) + listingBudgetMiB;

        const { stdout } = await promisify(execFile)(
          process.execPath,
          [
            `--max-old-space-size=${heapCapMiB}`,
            "--import",
            import.meta.resolve("tsx"),
            "--input-type=module",
            "--eval",
            `${childImports}
            import { mkdir, symlink } from "node:fs/promises";
            import path from "node:path";
            const clients = [];
            for (let index = 0; index < ${providers}; index++) {
              const providerConfigDir = path.join(${JSON.stringify(configDir)}, "alias-" + index);
              await mkdir(providerConfigDir);
              await symlink(path.join(${JSON.stringify(configDir)}, "projects"), path.join(providerConfigDir, "projects"), "junction");
              clients.push(new ClaudeAgentClient({
                logger: pino({ level: "silent" }),
                runtimeSettings: { env: { CLAUDE_CONFIG_DIR: providerConfigDir } },
              }));
            }
            const listings = await Promise.all(clients.flatMap(client =>
              Array.from({ length: ${requestsPerProvider} }, () => client.listImportableSessions({ limit: 1 }))
            ));
            const sessions = listings[0];
            for (const listing of listings) deepStrictEqual(listing, sessions);
            console.log(JSON.stringify(sessions));
          `,
          ],
          { timeout: 20_000 },
        );

        expect(JSON.parse(stdout)).toEqual([
          {
            providerHandleId: "large-session",
            cwd: "/large-project",
            title: "First prompt",
            firstPromptPreview: "First prompt",
            lastPromptPreview: "Last prompt 🐢",
            lastActivityAt: (await fs.stat(sessionFile)).mtime.toISOString(),
          },
        ]);
      } finally {
        await fs.rm(configDir, { recursive: true, force: true });
      }
    },
  );

  test("keeps metadata and UTF-8 across read chunk boundaries", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-limit-"));
    try {
      const projectDir = path.join(configDir, "projects", "boundary");
      await fs.mkdir(projectDir, { recursive: true });
      const prefix = '{"padding":"';
      // Split the four-byte turtle across a 64 KiB input chunk boundary.
      const padding = "x".repeat(64 * 1024 - Buffer.byteLength(prefix) - 1);
      const suffix =
        '","type":"user","sessionId":"boundary-session","cwd":"/boundary","message":{"content":"Hello 🐢"}}';
      const remaining = 4 * 1024 * 1024 - Buffer.byteLength(prefix + padding + "🐢" + suffix);
      await fs.writeFile(
        path.join(projectDir, "boundary.jsonl"),
        prefix + padding + "🐢" + "x".repeat(remaining) + suffix,
      );
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      });
      expect(
        (await client.listImportableSessions({ limit: 1 })).map((session) => ({
          providerHandleId: session.providerHandleId,
          cwd: session.cwd,
          title: session.title,
          firstPromptPreview: session.firstPromptPreview,
          lastPromptPreview: session.lastPromptPreview,
        })),
      ).toEqual([
        {
          providerHandleId: "boundary-session",
          cwd: "/boundary",
          title: "Hello 🐢",
          firstPromptPreview: "Hello 🐢",
          lastPromptPreview: "Hello 🐢",
        },
      ]);
    } finally {
      await fs.rm(configDir, { recursive: true, force: true });
    }
  });

  test("rejects a cancelled listing before doing filesystem work", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Picker closed"));
    const client = new ClaudeAgentClient({ logger: createTestLogger() });
    await expect(client.listImportableSessions({ signal: controller.signal })).rejects.toThrow(
      "Picker closed",
    );
  });

  test("keeps task notifications out of import titles and prompt previews", async () => {
    const fixture = await descriptorFixture(1);
    try {
      const user = { type: "user", sessionId: "session-0", cwd: "/errors" };
      const notification = {
        ...user,
        origin: { kind: "task-notification" },
        message: {
          content:
            "<task-notification>\n<task-id>bg-1</task-id>\n<status>completed</status>\n</task-notification>",
        },
      };
      const question = "What does <task-notification> mean?";
      const records = [
        notification,
        { ...user, message: { content: question } },
        { ...user, message: { content: "Review the patch" } },
        notification,
      ];
      await fs.writeFile(
        fixture.files[0]!,
        records.map((record) => JSON.stringify(record)).join("\n"),
      );
      const client = new ClaudeAgentClient(fixture.options);
      await expect(client.listImportableSessions({ limit: 1 })).resolves.toMatchObject([
        { title: question, firstPromptPreview: question, lastPromptPreview: "Review the patch" },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  test("uses the latest native custom title and leaves fixture mtimes unchanged", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const projectDir = path.join(tmpConfigDir, "projects", "native-title-fixture");
      await fs.mkdir(projectDir, { recursive: true });
      const sessionFile = path.join(projectDir, "native-title-session.jsonl");
      await fs.copyFile(
        new URL("./test-fixtures/import-session-native-titles.jsonl", import.meta.url),
        sessionFile,
      );
      const olderSessionFile = path.join(projectDir, "older-native-title-session.jsonl");
      await fs.copyFile(
        new URL("./test-fixtures/import-session-native-titles.jsonl", import.meta.url),
        olderSessionFile,
      );
      const timestamp = new Date("2026-08-13T01:53:11.000Z");
      await fs.utimes(sessionFile, timestamp, timestamp);
      const olderTimestamp = new Date("2026-08-12T01:53:11.000Z");
      await fs.utimes(olderSessionFile, olderTimestamp, olderTimestamp);
      const fixtureFiles = [sessionFile, olderSessionFile];
      const mtimesBefore = await Promise.all(
        fixtureFiles.map(async (file) => (await fs.stat(file)).mtimeMs),
      );

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        resolveBinary: async () => "/test/claude/bin",
      });

      await expect(client.listImportableSessions({ limit: 1 })).resolves.toEqual([
        {
          providerHandleId: "native-title-session",
          cwd: "/tmp/paseo-claude-native-title",
          title: "My research session",
          firstPromptPreview: "Review this project",
          lastPromptPreview: "Focus on the import flow",
          lastActivityAt: timestamp,
        },
      ]);
      const mtimesAfter = await Promise.all(
        fixtureFiles.map(async (file) => (await fs.stat(file)).mtimeMs),
      );
      expect(mtimesAfter).toEqual(mtimesBefore);
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("scopes candidates to the requested cwd before applying the limit", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const requestedCwd = path.join(tmpConfigDir, "requested-project");
      const busyCwd = path.join(tmpConfigDir, "busy-project");
      await fs.mkdir(requestedCwd, { recursive: true });
      await fs.mkdir(busyCwd, { recursive: true });
      const requestedProjectDir = claudeProjectDirSync(requestedCwd, { configDir: tmpConfigDir });
      const busyProjectDir = claudeProjectDirSync(busyCwd, { configDir: tmpConfigDir });
      await fs.mkdir(requestedProjectDir, { recursive: true });
      await fs.mkdir(busyProjectDir, { recursive: true });

      const writeSession = async (
        projectDir: string,
        sessionId: string,
        cwd: string,
        day: number,
      ) => {
        const file = path.join(projectDir, `${sessionId}.jsonl`);
        await fs.writeFile(
          file,
          `${JSON.stringify({
            isSidechain: false,
            type: "user",
            message: { role: "user", content: `Prompt for ${sessionId}` },
            cwd,
            sessionId,
          })}\n`,
          "utf-8",
        );
        const timestamp = new Date(`2026-06-${String(day).padStart(2, "0")}T12:00:00.000Z`);
        await fs.utimes(file, timestamp, timestamp);
      };

      await writeSession(requestedProjectDir, "requested-session", requestedCwd, 1);
      await writeSession(busyProjectDir, "newer-session-1", busyCwd, 2);
      await writeSession(busyProjectDir, "newer-session-2", busyCwd, 3);
      await writeSession(busyProjectDir, "newer-session-3", busyCwd, 4);

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        resolveBinary: async () => "/test/claude/bin",
      });

      await expect(client.listImportableSessions({ limit: 1, cwd: requestedCwd })).resolves.toEqual(
        [
          {
            providerHandleId: "requested-session",
            cwd: requestedCwd,
            title: "Prompt for requested-session",
            firstPromptPreview: "Prompt for requested-session",
            lastPromptPreview: "Prompt for requested-session",
            lastActivityAt: new Date("2026-06-01T12:00:00.000Z"),
          },
        ],
      );
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("shows Claude slash command prompts without transcript tags", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-import-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const commandSessionId = "session-command-import";
      const argsSessionId = "session-command-args-import";
      const cwd = "/tmp/paseo-test-claude-import";
      const sanitized = cwd.replace(/[\\/._:]/g, "-");
      const projectDir = path.join(tmpConfigDir, "projects", sanitized);
      await fs.mkdir(projectDir, { recursive: true });
      const commandSessionFile = path.join(projectDir, `${commandSessionId}.jsonl`);
      const argsSessionFile = path.join(projectDir, `${argsSessionId}.jsonl`);
      await fs.writeFile(
        commandSessionFile,
        `${JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          type: "user",
          message: {
            role: "user",
            content:
              "<command-message>caveman:caveman</command-message>\n<command-name>/caveman:caveman</command-name>",
          },
          cwd,
          sessionId: commandSessionId,
        })}\n`,
        "utf-8",
      );
      await fs.writeFile(
        argsSessionFile,
        `${JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          type: "user",
          message: {
            role: "user",
            content:
              "<command-message>diagnose</command-message>\n<command-name>/diagnose</command-name>\n<command-args>recently the PR data does not update</command-args>",
          },
          cwd,
          sessionId: argsSessionId,
        })}\n`,
        "utf-8",
      );
      await fs.utimes(
        commandSessionFile,
        new Date("2026-06-12T10:00:00.000Z"),
        new Date("2026-06-12T10:00:00.000Z"),
      );
      await fs.utimes(
        argsSessionFile,
        new Date("2026-06-12T11:00:00.000Z"),
        new Date("2026-06-12T11:00:00.000Z"),
      );

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        resolveBinary: async () => "/test/claude/bin",
      });

      await expect(client.listImportableSessions({ limit: 2 })).resolves.toEqual([
        {
          providerHandleId: argsSessionId,
          cwd,
          title: "/diagnose recently the PR data does not update",
          firstPromptPreview: "/diagnose recently the PR data does not update",
          lastPromptPreview: "/diagnose recently the PR data does not update",
          lastActivityAt: new Date("2026-06-12T11:00:00.000Z"),
        },
        {
          providerHandleId: commandSessionId,
          cwd,
          title: "/caveman:caveman",
          firstPromptPreview: "/caveman:caveman",
          lastPromptPreview: "/caveman:caveman",
          lastActivityAt: new Date("2026-06-12T10:00:00.000Z"),
        },
      ]);
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("lists and imports a forked Claude session when its parent is already imported", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-fork-active-"));
    const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-fork-storage-"));
    try {
      const cwd = "/tmp/paseo-claude-fork-project";
      const parentId = "11111111-2222-4333-8444-555555555555";
      const forkId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const projectDir = claudeProjectDirSync(cwd, { configDir });
      await fs.mkdir(projectDir, { recursive: true });

      const parentFile = path.join(projectDir, `${parentId}.jsonl`);
      await fs.writeFile(
        parentFile,
        [
          {
            type: "user",
            isSidechain: false,
            sessionId: parentId,
            cwd,
            message: { role: "user", content: "Parent initial prompt" },
          },
          {
            type: "custom-title",
            customTitle: "Parent session",
            sessionId: parentId,
          },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );

      const forkFile = path.join(projectDir, `${forkId}.jsonl`);
      await fs.writeFile(
        forkFile,
        [
          {
            type: "queue-operation",
            operation: "enqueue",
            timestamp: "2026-06-12T10:00:00.000Z",
            sessionId: parentId,
            content: "Parent initial prompt",
          },
          {
            type: "user",
            isSidechain: false,
            sessionId: parentId,
            cwd,
            message: { role: "user", content: "Parent initial prompt" },
          },
          {
            type: "user",
            isSidechain: false,
            sessionId: forkId,
            cwd,
            message: { role: "user", content: "Fork follow-up prompt" },
          },
          {
            type: "custom-title",
            customTitle: "Parent session (fork)",
            sessionId: forkId,
          },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );

      const parentTime = new Date("2026-06-12T10:00:00.000Z");
      const forkTime = new Date("2026-06-12T11:00:00.000Z");
      await fs.utimes(parentFile, parentTime, parentTime);
      await fs.utimes(forkFile, forkTime, forkTime);

      const logger = createTestLogger();
      const storage = new AgentStorage(storageRoot, logger);
      const now = "2026-06-12T10:05:00.000Z";
      await storage.upsert({
        id: "agent-parent",
        provider: "claude",
        cwd,
        workspaceId: "ws-1",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        labels: {},
        config: { provider: "claude", cwd, title: "Parent session" },
        persistence: {
          provider: "claude",
          sessionId: parentId,
          nativeHandle: parentId,
          metadata: { provider: "claude", cwd },
        },
        lastStatus: "closed",
      });

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      });

      const listing = await listImportableProviderSessions({
        request: {
          type: "fetch_recent_provider_sessions_request",
          requestId: "req-fork",
          cwd,
          providers: ["claude"],
        },
        agentManager: {
          listAgents: () => [],
          listImportableSessions: async (options) => ({
            sessions: (await client.listImportableSessions(options)).map((session) =>
              Object.assign(session, { provider: "claude" as const }),
            ),
            providerErrors: [],
          }),
        },
        agentStorage: storage,
        providerSnapshotManager: { getProviderLabel: () => "Claude" },
      });

      expect(listing.filteredAlreadyImportedCount).toBe(1);
      expect(listing.entries).toEqual([
        expect.objectContaining({
          providerId: "claude",
          providerHandleId: forkId,
          cwd,
          title: "Parent session (fork)",
          firstPromptPreview: "Parent initial prompt",
          lastPromptPreview: "Fork follow-up prompt",
        }),
      ]);
    } finally {
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(storageRoot, { recursive: true, force: true });
    }
  });

  test("imports a forked Claude session's own transcript rather than its unimported parent", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-fork-import-"));
    try {
      const cwd = "/tmp/paseo-claude-fork-import";
      const parentId = "22222222-3333-4444-8555-666666666666";
      const forkId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
      const projectDir = claudeProjectDirSync(cwd, { configDir });
      await fs.mkdir(projectDir, { recursive: true });

      const parentFile = path.join(projectDir, `${parentId}.jsonl`);
      await fs.writeFile(
        parentFile,
        [
          {
            type: "user",
            isSidechain: false,
            sessionId: parentId,
            cwd,
            message: { role: "user", content: "Shared parent prompt" },
          },
          {
            type: "user",
            isSidechain: false,
            sessionId: parentId,
            cwd,
            message: { role: "user", content: "Parent-only later turn" },
          },
          {
            type: "custom-title",
            customTitle: "Parent session",
            sessionId: parentId,
          },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );

      const forkFile = path.join(projectDir, `${forkId}.jsonl`);
      await fs.writeFile(
        forkFile,
        [
          {
            type: "queue-operation",
            operation: "enqueue",
            timestamp: "2026-06-12T10:00:00.000Z",
            sessionId: parentId,
            content: "Shared parent prompt",
          },
          {
            type: "user",
            isSidechain: false,
            sessionId: parentId,
            cwd,
            message: { role: "user", content: "Shared parent prompt" },
          },
          {
            type: "user",
            isSidechain: false,
            sessionId: forkId,
            cwd,
            message: { role: "user", content: "Fork-specific prompt" },
          },
          {
            type: "custom-title",
            customTitle: "Forked session",
            sessionId: forkId,
          },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );

      await fs.utimes(
        parentFile,
        new Date("2026-06-12T10:00:00.000Z"),
        new Date("2026-06-12T10:00:00.000Z"),
      );
      await fs.utimes(
        forkFile,
        new Date("2026-06-12T11:00:00.000Z"),
        new Date("2026-06-12T11:00:00.000Z"),
      );

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
        resolveBinary: async () => "/test/claude/bin",
      });

      const sessions = await client.listImportableSessions({ cwd, limit: 10 });
      const forkSession = sessions.find((session) => session.title === "Forked session");
      expect(forkSession).toBeDefined();
      expect(forkSession?.providerHandleId).toBe(forkId);

      const imported = await client.importSession(
        { providerHandleId: forkSession!.providerHandleId, cwd },
        {
          config: { provider: "claude", cwd },
          storedConfig: { provider: "claude", cwd },
        },
      );

      expect(imported.persistence?.sessionId).toBe(forkId);
      expect(imported.config.title).toBe("Forked session");
      const importedTexts = imported.timeline.map((entry) =>
        entry.item.type === "user_message" ? entry.item.text : null,
      );
      expect(importedTexts).toContain("Fork-specific prompt");
      expect(importedTexts).not.toContain("Parent-only later turn");
    } finally {
      await fs.rm(configDir, { recursive: true, force: true });
    }
  });

  test("derives providerHandleId from UUID filename even when all transcript entries carry parent sessionId, and falls back on non-UUID filenames", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-fork-edge-"));
    try {
      const cwd = "/tmp/paseo-claude-fork-edge";
      const parentId = "33333333-4444-4555-8666-777777777777";
      const forkId = "cccccccc-dddd-4eee-8fff-000000000000";
      const projectDir = claudeProjectDirSync(cwd, { configDir });
      await fs.mkdir(projectDir, { recursive: true });

      const uuidForkFile = path.join(projectDir, `${forkId}.jsonl`);
      await fs.writeFile(
        uuidForkFile,
        [
          {
            type: "user",
            isSidechain: false,
            sessionId: parentId,
            cwd,
            message: { role: "user", content: "Copied parent prompt" },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );

      const customForkFile = path.join(projectDir, "custom-fork.jsonl");
      await fs.writeFile(
        customForkFile,
        [
          {
            type: "queue-operation",
            operation: "enqueue",
            sessionId: "custom-parent-id",
          },
          {
            type: "user",
            isSidechain: false,
            sessionId: "custom-parent-id",
            cwd,
            message: { role: "user", content: "Custom fork prompt" },
          },
          {
            type: "assistant",
            isSidechain: false,
            sessionId: "custom-fork-id",
            cwd,
            message: { role: "assistant", content: [{ type: "text", text: "Custom fork reply" }] },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );

      await fs.utimes(
        uuidForkFile,
        new Date("2026-06-12T12:00:00.000Z"),
        new Date("2026-06-12T12:00:00.000Z"),
      );
      await fs.utimes(
        customForkFile,
        new Date("2026-06-12T11:00:00.000Z"),
        new Date("2026-06-12T11:00:00.000Z"),
      );

      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      });

      const sessions = await client.listImportableSessions({ cwd, limit: 10 });
      expect(sessions.map((session) => session.providerHandleId)).toEqual([
        forkId,
        "custom-fork-id",
      ]);
    } finally {
      await fs.rm(configDir, { recursive: true, force: true });
    }
  });
});

describe("ClaudeAgentSession context window usage", () => {
  const logger = createTestLogger();

  async function createSessionForTest(): Promise<TestClaudeSession> {
    const client = new ClaudeAgentClient({ logger, resolveBinary: async () => "/test/claude/bin" });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });
    return session as unknown as TestClaudeSession;
  }

  async function createSessionForTurns(
    turns: Array<Array<Record<string, unknown>>>,
    options?: QueryFactoryForTurnsOptions,
  ): Promise<AgentSession> {
    const client = new ClaudeAgentClient({
      logger,
      queryFactory: createQueryFactoryForTurns(turns, options),
      resolveBinary: async () => "/test/claude/bin",
    });
    return await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: options?.model,
    });
  }

  test("emits canonical task snapshots from Claude TaskCreate results", async () => {
    const session = await createSessionForTest();
    try {
      await session.translateMessageToEvents({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "task-create-1",
              name: "TaskCreate",
              input: { subject: "Inspect provider", activeForm: "Inspecting provider" },
            },
          ],
        },
      } as unknown as SDKMessage);

      const events = await session.translateMessageToEvents({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "task-create-1", content: "created" }],
        },
        toolUseResult: { task: { id: "1", subject: "Inspect provider" } },
      } as unknown as SDKMessage);

      expect(events).toContainEqual({
        type: "timeline",
        provider: "claude",
        item: {
          type: "todo",
          items: [
            {
              id: "1",
              text: "Inspect provider",
              activeForm: "Inspecting provider",
              status: "pending",
              completed: false,
            },
          ],
        },
      });
    } finally {
      await session.close();
    }
  });

  test("maps a WebSearch result from the structured Output on the SDK user message", async () => {
    const session = await createSessionForTest();
    try {
      await session.translateMessageToEvents({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "srvtoolu_web",
              name: "WebSearch",
              input: { query: "react native onLayout nativeEvent" },
            },
          ],
        },
      } as unknown as SDKMessage);

      const events = await session.translateMessageToEvents({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "srvtoolu_web",
              content:
                'Web search results for query: "react native onLayout nativeEvent"\n\nLinks: [{"title":"From the text","url":"https://example.com/text"}]',
            },
          ],
        },
        parent_tool_use_id: null,
        tool_use_result: {
          query: "react native onLayout nativeEvent",
          results: [
            {
              tool_use_id: "srvtoolu_01",
              content: [
                { title: "Improved width measurement", url: "https://example.com/onlayout" },
              ],
            },
            "Here's what the search found.",
          ],
          durationSeconds: 3.1,
        },
      } as unknown as SDKMessage);

      const toolCall = events.find(
        (event) => event.type === "timeline" && event.item.type === "tool_call",
      );
      expect(toolCall).toMatchObject({
        item: {
          callId: "srvtoolu_web",
          status: "completed",
          detail: {
            type: "search",
            query: "react native onLayout nativeEvent",
            toolName: "web_search",
            webResults: [
              { title: "Improved width measurement", url: "https://example.com/onlayout" },
            ],
            annotations: ["Here's what the search found."],
            durationSeconds: 3.1,
          },
        },
      });
    } finally {
      await session.close();
    }
  });

  async function collectStreamEvents(session: AgentSession, prompt = "turn") {
    const events: AgentStreamEvent[] = [];
    for await (const event of streamSession(session, prompt)) {
      events.push(event);
    }
    return events;
  }

  function createMessageStartEvent(
    usage: Record<string, unknown> = {
      input_tokens: 100,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 30,
    },
  ): Record<string, unknown> {
    return {
      type: "stream_event",
      event: {
        type: "message_start",
        message: { usage },
      },
      session_id: "session-1",
    };
  }

  function createMessageDeltaEvent(outputTokens: number): Record<string, unknown> {
    return createMessageDeltaUsageEvent({ output_tokens: outputTokens });
  }

  function createMessageDeltaUsageEvent(usage: Record<string, unknown>): Record<string, unknown> {
    return {
      type: "stream_event",
      event: {
        type: "message_delta",
        usage,
      },
      session_id: "session-1",
    };
  }

  function createAgentToolStartEvent(): Record<string, unknown> {
    return {
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "toolu-agent-1",
          name: "Agent",
          input: {
            description: "Check something in a subagent",
            prompt: "Return a short answer",
          },
        },
      },
      session_id: "session-1",
    };
  }

  function createSubagentTaskNotification(): Record<string, unknown> {
    return {
      type: "system",
      subtype: "task_notification",
      uuid: "task-note-1",
      task_id: "task-1",
      tool_use_id: "toolu-agent-1",
      status: "running",
      summary: "Subagent is working",
      usage: {
        total_tokens: 18_876,
        tool_uses: 1,
        duration_ms: 50,
        input_tokens: 12_000,
        cache_read_input_tokens: 6_000,
        output_tokens: 876,
      },
      session_id: "session-1",
    };
  }

  function createCompactBoundary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: {
        trigger: "manual",
        pre_tokens: 14_990,
        post_tokens: 704,
      },
      uuid: "compact-boundary-1",
      session_id: "session-1",
      ...overrides,
    };
  }

  function createCompactingStatus(): Record<string, unknown> {
    return {
      type: "system",
      subtype: "status",
      status: "compacting",
      session_id: "session-1",
    };
  }

  test("emits turn_started before the submitted user message", async () => {
    const session = await createSessionForTurns([[]]);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.startTurn("turn", { clientMessageId: "client-message-1" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const started = events.findIndex((event) => event.type === "turn_started");
    const userMessage = events.findIndex(
      (event) => event.type === "timeline" && event.item.type === "user_message",
    );
    expect(started).toBeGreaterThanOrEqual(0);
    expect(userMessage).toBeGreaterThan(started);
    expect(events[userMessage]).toMatchObject({
      type: "timeline",
      item: { type: "user_message", clientMessageId: "client-message-1" },
    });
    await session.close();
  });

  test("passes persistSession through to the Claude SDK query options", async () => {
    const createResultTurn = (sessionId: string) => [
      {
        type: "system",
        subtype: "init",
        session_id: sessionId,
        permissionMode: "default",
      },
      {
        type: "result",
        subtype: "success",
        duration_ms: 10,
        duration_api_ms: 8,
        is_error: false,
        num_turns: 1,
        result: "done",
        stop_reason: null,
        total_cost_usd: 0,
        usage: {},
        permission_denials: [],
        uuid: `${sessionId}-result`,
        session_id: sessionId,
      },
    ];

    const nonPersistedQueryFactory = createQueryFactoryForTurns([createResultTurn("session-1")]);
    const nonPersistedClient = new ClaudeAgentClient({
      logger,
      queryFactory: nonPersistedQueryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const nonPersistedSession = await nonPersistedClient.createSession(
      {
        provider: "claude",
        cwd: process.cwd(),
      },
      undefined,
      { persistSession: false },
    );
    await nonPersistedSession.run("turn");
    await nonPersistedSession.close();

    expect(nonPersistedQueryFactory.mock.calls[0]?.[0].options.persistSession).toBe(false);

    const persistedQueryFactory = createQueryFactoryForTurns([createResultTurn("session-2")]);
    const persistedClient = new ClaudeAgentClient({
      logger,
      queryFactory: persistedQueryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const persistedSession = await persistedClient.createSession(
      {
        provider: "claude",
        cwd: process.cwd(),
      },
      undefined,
      { persistSession: true },
    );
    await persistedSession.run("turn");
    await persistedSession.close();

    expect(persistedQueryFactory.mock.calls[0]?.[0].options.persistSession).toBe(true);
  });

  test("classifies Claude root-only commands separately from inline skills and hides internal ones", async () => {
    const queryFactory = vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      void prompt;
      return {
        next: async () => ({ done: true, value: undefined }),
        interrupt: async () => undefined,
        return: async () => undefined,
        close: () => undefined,
        setPermissionMode: async () => undefined,
        setModel: async () => undefined,
        getContextUsage: async () => undefined,
        supportedModels: async () => [],
        supportedCommands: async () => [
          {
            name: "taste",
            description: "Use when another skill needs the shared standard. (user)",
            argumentHint: "",
          },
          {
            name: "claude-api",
            description: "Build, debug, and optimize Claude API apps with this skill.",
            argumentHint: "",
          },
          {
            name: "usage",
            description: "Show the total cost and duration of the current session",
            argumentHint: "",
          },
          {
            name: "clear",
            description: "Start a new session with empty context",
            argumentHint: "",
          },
          {
            name: "__remote-workflow",
            description: "Run a remote workflow (server-launched sessions only)",
            argumentHint: "",
          },
        ],
        rewindFiles: async () => ({ canRewind: true }),
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    });
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    const commands = await session.listCommands();
    await session.close();

    expect(commands).toEqual([
      {
        name: "claude-api",
        description: "Build, debug, and optimize Claude API apps with this skill.",
        argumentHint: "",
        kind: "skill",
      },
      {
        name: "clear",
        description: "Start a new session with empty context",
        argumentHint: "",
        kind: "command",
      },
      {
        name: "rewind",
        description: "Rewind tracked files to a previous user message",
        argumentHint: "[user_message_uuid]",
      },
      {
        name: "taste",
        description: "Use when another skill needs the shared standard. (user)",
        argumentHint: "",
        kind: "skill",
      },
      {
        name: "usage",
        description: "Show the total cost and duration of the current session",
        argumentHint: "",
        kind: "command",
      },
    ]);
  });

  test("deletes the persisted session jsonl on close when persistSession=false", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-persist-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const sessionId = "session-ephemeral";
      const cwd = "/tmp/paseo-test-claude";
      const sanitized = cwd.replace(/[\\/._:]/g, "-");
      const projectDir = path.join(tmpConfigDir, "projects", sanitized);
      await fs.mkdir(projectDir, { recursive: true });
      const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);

      const queryFactory = createQueryFactoryForTurns([
        [
          {
            type: "system",
            subtype: "init",
            session_id: sessionId,
            permissionMode: "default",
          },
          {
            type: "result",
            subtype: "success",
            duration_ms: 10,
            duration_api_ms: 8,
            is_error: false,
            num_turns: 1,
            result: "done",
            stop_reason: null,
            total_cost_usd: 0,
            usage: {},
            permission_denials: [],
            uuid: `${sessionId}-result`,
            session_id: sessionId,
          },
        ],
      ]);
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({ provider: "claude", cwd }, undefined, {
        persistSession: false,
      });
      await session.run("turn");

      // Simulate the claude binary writing a session transcript even though we
      // asked the SDK for ephemeral mode (the CLI ignores --no-session-persistence
      // outside --print, see issue context).
      await fs.writeFile(sessionFile, '{"type":"summary"}\n', "utf-8");

      await session.close();

      await expect(fs.access(sessionFile)).rejects.toThrow();
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("preserves the persisted session jsonl on close when persistSession is undefined", async () => {
    const tmpConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-persist-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmpConfigDir;

    try {
      const sessionId = "session-persistent";
      const cwd = "/tmp/paseo-test-claude";
      const sanitized = cwd.replace(/[\\/._:]/g, "-");
      const projectDir = path.join(tmpConfigDir, "projects", sanitized);
      await fs.mkdir(projectDir, { recursive: true });
      const sessionFile = path.join(projectDir, `${sessionId}.jsonl`);

      const queryFactory = createQueryFactoryForTurns([
        [
          {
            type: "system",
            subtype: "init",
            session_id: sessionId,
            permissionMode: "default",
          },
          {
            type: "result",
            subtype: "success",
            duration_ms: 10,
            duration_api_ms: 8,
            is_error: false,
            num_turns: 1,
            result: "done",
            stop_reason: null,
            total_cost_usd: 0,
            usage: {},
            permission_denials: [],
            uuid: `${sessionId}-result`,
            session_id: sessionId,
          },
        ],
      ]);
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({ provider: "claude", cwd });
      await session.run("turn");

      await fs.writeFile(sessionFile, '{"type":"summary"}\n', "utf-8");

      await session.close();

      await expect(fs.access(sessionFile)).resolves.toBeUndefined();
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      await fs.rm(tmpConfigDir, { recursive: true, force: true });
    }
  });

  test("does not probe current context usage after an Agent subagent runs", async () => {
    const getContextUsage = vi.fn(async () => {
      throw new Error("getContextUsage should not be called during result handling");
    });
    const session = await createSessionForTurns(
      [
        [
          createInitMessage(),
          createMessageStartEvent(),
          createAgentToolStartEvent(),
          createSubagentTaskNotification(),
          createMessageDeltaEvent(25),
          createSuccessResult({
            usage: {
              input_tokens: 9_000,
              cache_creation_input_tokens: 300,
              cache_read_input_tokens: 700,
              output_tokens: 400,
            },
          }),
        ],
      ],
      { getContextUsage },
    );

    try {
      const result = await session.run("turn");

      expect(getContextUsage).not.toHaveBeenCalled();
      expect(result.usage).toEqual({
        inputTokens: 9_000,
        cachedInputTokens: 700,
        outputTokens: 400,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 175,
      });
    } finally {
      await session.close();
    }
  });

  test("does not report task notification tokens as parent context usage", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createAgentToolStartEvent(),
        createSubagentTaskNotification(),
        {
          type: "system",
          subtype: "task_progress",
          task_id: "task-1",
          description: "Subagent progress",
          usage: {
            total_tokens: 9_999,
            tool_uses: 1,
            duration_ms: 50,
          },
          uuid: "task-progress-1",
          session_id: "session-1",
        },
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
    ]);

    try {
      const result = await session.run("turn");

      expect(result.usage).toEqual({
        inputTokens: 10,
        cachedInputTokens: 5,
        outputTokens: 7,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 175,
      });
    } finally {
      await session.close();
    }
  });

  test("uses parent request usage after a real subagent tool result", async () => {
    const getContextUsage = vi.fn(async () => {
      throw new Error("getContextUsage should not be called during result handling");
    });
    const session = await createSessionForTurns(
      [
        [
          createInitMessage(),
          createMessageStartEvent({
            input_tokens: 3,
            cache_creation_input_tokens: 16_999,
            cache_read_input_tokens: 0,
          }),
          createAgentToolStartEvent(),
          createMessageDeltaEvent(163),
          {
            type: "assistant",
            parent_tool_use_id: "toolu-agent-1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "SUBAGENT_OK" }],
              usage: {
                input_tokens: 3,
                cache_creation_input_tokens: 1_182,
                cache_read_input_tokens: 0,
                output_tokens: 8,
              },
            },
            uuid: "subagent-assistant-1",
            session_id: "session-1",
          },
          {
            ...createSubagentTaskNotification(),
            status: "completed",
            summary: "Probe subagent test",
            usage: {
              total_tokens: 1_193,
              tool_uses: 0,
            },
          },
          {
            type: "user",
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "toolu-agent-1",
                  content: [
                    { type: "text", text: "SUBAGENT_OK" },
                    {
                      type: "text",
                      text: "agentId: subagent-1\n<usage>subagent_tokens: 1194\ntool_uses: 0</usage>",
                    },
                  ],
                },
              ],
            },
            uuid: "subagent-tool-result-1",
            session_id: "session-1",
          },
          createMessageStartEvent({
            input_tokens: 1,
            cache_creation_input_tokens: 253,
            cache_read_input_tokens: 16_999,
          }),
          createMessageDeltaEvent(8),
          createSuccessResult({
            usage: {
              input_tokens: 4,
              cache_creation_input_tokens: 17_252,
              cache_read_input_tokens: 16_999,
              output_tokens: 171,
              iterations: [
                {
                  input_tokens: 1,
                  cache_creation_input_tokens: 253,
                  cache_read_input_tokens: 16_999,
                  output_tokens: 8,
                },
              ],
            },
            modelUsage: {
              "claude-sonnet-4-6": {
                inputTokens: 7,
                outputTokens: 180,
                cacheReadInputTokens: 16_999,
                cacheCreationInputTokens: 18_434,
                contextWindow: 200_000,
              },
            },
          }),
        ],
      ],
      { getContextUsage },
    );

    try {
      const result = await session.run("turn");

      expect(getContextUsage).not.toHaveBeenCalled();
      expect(result.usage).toEqual({
        inputTokens: 4,
        cachedInputTokens: 16_999,
        outputTokens: 171,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 17_261,
      });
    } finally {
      await session.close();
    }
  });

  test("falls back to the active result iteration when current and stream usage are unavailable", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createSuccessResult({
          usage: {
            input_tokens: 5_000,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 600,
            output_tokens: 700,
            iterations: [
              {
                input_tokens: 100,
                cache_creation_input_tokens: 10,
                cache_read_input_tokens: 20,
                output_tokens: 30,
              },
              {
                input_tokens: 2,
                cache_creation_input_tokens: 10,
                cache_read_input_tokens: 100,
                output_tokens: 5,
              },
            ],
          },
        }),
      ],
    ]);

    try {
      const result = await session.run("turn");

      expect(result.usage).toEqual({
        inputTokens: 5_000,
        cachedInputTokens: 600,
        outputTokens: 700,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 117,
      });
    } finally {
      await session.close();
    }
  });

  test("does not use aggregate result totals after the first result turn", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
      [
        createSuccessResult({
          total_cost_usd: 0.1,
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 200,
            output_tokens: 300,
          },
          uuid: "result-2",
        }),
      ],
    ]);

    try {
      const firstTurn = await session.run("turn 1");
      const secondTurn = await session.run("turn 2");

      expect(firstTurn.usage).toEqual({
        inputTokens: 10,
        cachedInputTokens: 5,
        outputTokens: 7,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 175,
      });
      expect(secondTurn.usage).toEqual({
        inputTokens: 1_000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 0.1,
        contextWindowMaxTokens: 200_000,
      });
    } finally {
      await session.close();
    }
  });

  test("zero input counters on message_delta keep the message_start usage on a later turn", async () => {
    // Claude Code only takes delta input counters above zero, so its result keeps the
    // message_start counts that an Anthropic-compatible gateway zeroes on message_delta.
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
      [
        createMessageStartEvent({
          input_tokens: 61_489,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 266_816,
        }),
        createMessageDeltaUsageEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 4_790,
        }),
        createSuccessResult({
          usage: {
            input_tokens: 61_489,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 266_816,
            output_tokens: 4_790,
            iterations: [],
          },
          modelUsage: {
            "glm-5.2": { contextWindow: 1_000_000 },
          },
          uuid: "result-2",
        }),
      ],
    ]);

    try {
      await collectStreamEvents(session, "turn 1");
      const events = await collectStreamEvents(session, "turn 2");

      const usedTokens = events
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.contextWindowUsedTokens);
      expect(usedTokens).toEqual([328_305, 333_095]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          usage: expect.objectContaining({ contextWindowUsedTokens: 333_095 }),
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("a later single-request result supplies the context its stream left empty", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
      [
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaEvent(4_790),
        createSuccessResult({
          total_cost_usd: 0.1,
          usage: {
            input_tokens: 61_489,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 266_816,
            output_tokens: 4_790,
            iterations: [],
          },
          modelUsage: {
            "glm-5.2": { contextWindow: 1_000_000 },
          },
          uuid: "result-2",
        }),
      ],
    ]);

    try {
      await collectStreamEvents(session, "turn 1");
      const events = await collectStreamEvents(session, "turn 2");

      expect(events.filter((event) => event.type === "usage_updated")).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          usage: expect.objectContaining({ contextWindowUsedTokens: 333_095 }),
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("keeps the last request context when empty iterations totals several requests", async () => {
    // Real Claude Code 2.1.310 sums both requests even with iterations: [].
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent({
          input_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 20,
        }),
        createMessageDeltaEvent(10),
        createMessageStartEvent({
          input_tokens: 200,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 40,
        }),
        createMessageDeltaEvent(15),
        createSuccessResult({
          usage: {
            input_tokens: 300,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 60,
            output_tokens: 25,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const result = await session.run("read a file and reply");

      expect(result.usage?.contextWindowUsedTokens).toBe(255);
    } finally {
      await session.close();
    }
  });

  test("does not report the result total of several requests whose stream input was empty", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaEvent(10),
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaEvent(15),
        createSuccessResult({
          usage: {
            input_tokens: 300,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 60,
            output_tokens: 25,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session, "read a file and reply");

      expect(events.filter((event) => event.type === "usage_updated")).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          usage: {
            inputTokens: 300,
            cachedInputTokens: 60,
            outputTokens: 25,
            totalCostUsd: 0.25,
            contextWindowMaxTokens: 200_000,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("uses the last result iteration when the stream input was empty", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
      [
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaEvent(15),
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaEvent(8),
        createSuccessResult({
          usage: {
            input_tokens: 4,
            cache_creation_input_tokens: 17_252,
            cache_read_input_tokens: 16_999,
            output_tokens: 23,
            iterations: [
              {
                input_tokens: 1,
                cache_creation_input_tokens: 253,
                cache_read_input_tokens: 16_999,
                output_tokens: 8,
              },
            ],
          },
          uuid: "result-2",
        }),
      ],
    ]);

    try {
      await session.run("turn 1");
      const secondTurn = await session.run("turn 2");

      expect(secondTurn.usage?.contextWindowUsedTokens).toBe(17_261);
    } finally {
      await session.close();
    }
  });

  test("a later compaction keeps post tokens over a single request's result total", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
      [
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaEvent(300),
        createCompactBoundary(),
        createSuccessResult({
          usage: {
            input_tokens: 14_000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 990,
            output_tokens: 300,
            iterations: [],
          },
          uuid: "result-2",
        }),
      ],
    ]);

    try {
      await session.run("turn 1");
      const secondTurn = await session.run("/compact");

      expect(secondTurn.usage?.contextWindowUsedTokens).toBe(704);
    } finally {
      await session.close();
    }
  });

  test("message_start stream events emit usage_updated with per-request usage", async () => {
    const session = await createSessionForTurns([
      [createInitMessage(), createMessageStartEvent(), createSuccessResult()],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 150,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("selected Claude models seed active context window usage with max tokens", async () => {
    const session = await createSessionForTurns(
      [[createInitMessage(), createMessageStartEvent(), createSuccessResult()]],
      { model: "claude-sonnet-4-6" },
    );

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 150,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("selected 1M Claude models seed active context window usage from the catalog", async () => {
    const session = await createSessionForTurns(
      [
        [
          { ...createInitMessage(), model: "claude-sonnet-5[1m]" },
          createMessageStartEvent(),
          createSuccessResult(),
        ],
      ],
      { model: "claude-sonnet-5[1m]" },
    );

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 1_000_000,
            contextWindowUsedTokens: 150,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("message_delta stream events update per-request usage", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 175,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("message_delta input usage replaces an empty message_start count", async () => {
    // Translating gateways (LiteLLM in front of an OpenAI-compatible backend) do not know the
    // prompt size when message_start is emitted, so they report input_tokens: 0 there and send
    // the cumulative counts on message_delta, as the Anthropic Messages API allows.
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaUsageEvent({ input_tokens: 20_236, output_tokens: 64 }),
        createSuccessResult({
          usage: {
            input_tokens: 20_236,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 64,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 20_300,
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          usage: expect.objectContaining({
            inputTokens: 20_236,
            outputTokens: 64,
            contextWindowUsedTokens: 20_300,
          }),
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("message_delta without cache counters keeps the message_start cache usage", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent({
          input_tokens: 5,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 1_000,
        }),
        createMessageDeltaUsageEvent({ input_tokens: 5, output_tokens: 64 }),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 1_069,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("message_delta before this request's message_start does not seed usage", async () => {
    // A canceled request can leave its terminal message_delta queued behind the next turn.
    // Nothing is known about the new request until its message_start, so that straggler
    // must not produce a usage_updated event or leak into the next request's counters.
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageDeltaUsageEvent({ input_tokens: 20_236, output_tokens: 64 }),
        createMessageStartEvent({
          input_tokens: 40,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 10,
        }),
        createMessageDeltaEvent(7),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      const usedTokens = events
        .filter((event) => event.type === "usage_updated")
        .map((event) => event.usage.contextWindowUsedTokens);
      expect(usedTokens).toEqual([55, 62]);
    } finally {
      await session.close();
    }
  });

  test("per-request stream usage is not cumulative across API calls in a turn", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createMessageStartEvent({
          input_tokens: 40,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 10,
        }),
        createMessageDeltaEvent(7),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 55,
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 62,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("manual compact boundary updates context usage from post tokens", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createCompactBoundary(),
        createSuccessResult({
          total_cost_usd: 0.04,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session, "/compact");

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 704,
          },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          provider: "claude",
          usage: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0.04,
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 704,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("zero-token stream events after compact keep post-token usage", async () => {
    const session = await createSessionForTurns([
      [
        createInitMessage(),
        createMessageStartEvent(),
        createMessageDeltaEvent(25),
        createCompactBoundary(),
        createMessageStartEvent({
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        createMessageDeltaEvent(0),
        createSuccessResult({
          total_cost_usd: 0.04,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session, "/compact");

      expect(
        events.filter(
          (event) => event.type === "usage_updated" && event.usage.contextWindowUsedTokens === 0,
        ),
      ).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          provider: "claude",
          usage: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0.04,
            contextWindowMaxTokens: 200_000,
            contextWindowUsedTokens: 704,
          },
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("starting a new turn clears interrupted compact usage", async () => {
    const session = await createSessionForTurns([
      [
        createSuccessResult({
          total_cost_usd: 0.04,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
            iterations: [],
          },
        }),
      ],
    ]);

    try {
      const compactEvents = await (
        session as unknown as TestClaudeSession
      ).translateMessageToEvents(createCompactBoundary());
      expect(compactEvents).toContainEqual(
        expect.objectContaining({
          type: "usage_updated",
          provider: "claude",
          usage: {
            contextWindowUsedTokens: 704,
          },
        }),
      );

      const events = await collectStreamEvents(session, "next turn");

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_completed",
          provider: "claude",
          usage: expect.objectContaining({
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0.04,
          }),
        }),
      );
      expect(
        events.some(
          (event) =>
            event.type === "turn_completed" && event.usage.contextWindowUsedTokens !== undefined,
        ),
      ).toBe(false);
    } finally {
      await session.close();
    }
  });

  test("repeated compacting statuses open a single compaction marker", async () => {
    const session = await createSessionForTurns([
      [
        createCompactingStatus(),
        createCompactingStatus(),
        createCompactingStatus(),
        createCompactBoundary(),
        createCompactingStatus(),
        createCompactingStatus(),
        createCompactBoundary(),
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session, "compact twice");
      const compactions = events.flatMap((event) =>
        event.type === "timeline" && event.item.type === "compaction" ? [event.item.status] : [],
      );
      expect(compactions).toEqual(["loading", "completed", "loading", "completed"]);
    } finally {
      await session.close();
    }
  });

  test("setMode updates cached runtime info and persistence metadata", async () => {
    const client = new ClaudeAgentClient({
      logger,
      queryFactory: createQueryFactoryForTurns([
        [{ ...createInitMessage(), permissionMode: "acceptEdits" }, createSuccessResult()],
      ]),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      modeId: "acceptEdits",
    });
    try {
      await collectStreamEvents(session, "initialize");
      // Prime both caches with the mode before the change.
      expect((await session.getRuntimeInfo()).modeId).toBe("acceptEdits");
      expect(session.describePersistence()?.metadata?.modeId).toBe("acceptEdits");

      await session.setMode?.("bypassPermissions");

      expect(await session.getCurrentMode()).toBe("bypassPermissions");
      expect((await session.getRuntimeInfo()).modeId).toBe("bypassPermissions");
      expect(session.describePersistence()?.metadata?.modeId).toBe("bypassPermissions");
    } finally {
      await session.close();
    }
  });

  test("settles the first tool call after a compaction whose summary is synthetic", async () => {
    // Claude Code 2.1.330 sends the compaction summary as a user message marked isSynthetic
    // (seen live after /compact), so it is skipped before it can consume the compaction state.
    const session = await createSessionForTurns([
      [
        createCompactingStatus(),
        createCompactBoundary({ compact_metadata: { trigger: "auto", pre_tokens: 167_000 } }),
        {
          type: "user",
          parent_tool_use_id: null,
          isSynthetic: true,
          message: {
            role: "user",
            content: "This session is being continued from a previous conversation.",
          },
          uuid: "compact-summary-1",
          session_id: "session-1",
        },
        {
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu-after-compact",
                name: "Bash",
                input: { command: "ls" },
              },
            ],
          },
          uuid: "assistant-after-compact",
          session_id: "session-1",
        },
        {
          type: "user",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu-after-compact", content: "a.go" }],
          },
          uuid: "tool-result-after-compact",
          session_id: "session-1",
        },
        createSuccessResult(),
      ],
    ]);

    try {
      const events = await collectStreamEvents(session, "keep working");
      const statuses = events.flatMap((event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.callId === "toolu-after-compact"
          ? [event.item.status]
          : [],
      );
      expect(statuses).toEqual(["running", "completed"]);
    } finally {
      await session.close();
    }
  });

  test("reports the plan mode Claude enters on its own with EnterPlanMode", async () => {
    // Claude Code announces a mode it switched to itself as a status message
    // carrying the new permissionMode, right after the EnterPlanMode tool call.
    const client = new ClaudeAgentClient({
      logger,
      queryFactory: createQueryFactoryForTurns([
        [
          { ...createInitMessage(), permissionMode: "acceptEdits" },
          {
            type: "system",
            subtype: "status",
            status: null,
            permissionMode: "plan",
            session_id: "session-1",
          },
          createSuccessResult(),
        ],
      ]),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      modeId: "acceptEdits",
    });

    try {
      const events = await collectStreamEvents(session, "enter plan mode");

      expect(events).toContainEqual(
        expect.objectContaining({ type: "mode_changed", currentModeId: "plan" }),
      );
      expect(await session.getCurrentMode()).toBe("plan");
      expect(session.describePersistence()?.metadata?.modeId).toBe("plan");
    } finally {
      await session.close();
    }
  });

  test("a compaction abandoned mid-turn does not suppress the next compaction marker", async () => {
    // The first turn starts compacting and then ends without ever reaching a
    // compact_boundary, so the marker it opened is never resolved.
    const session = await createSessionForTurns([
      [createCompactingStatus(), createSuccessResult()],
      [createCompactingStatus(), createSuccessResult()],
    ]);

    try {
      const abandonedTurn = await collectStreamEvents(session, "abandoned compaction");
      expect(abandonedTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);

      const nextTurn = await collectStreamEvents(session, "next compaction");
      expect(nextTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("shows Claude Code system notifications in the timeline and daemon log", async () => {
    const logs: Array<{ level: number; msg: string; key?: string; text?: string }> = [];
    const notification = (key: string, text: string, priority: string) => ({
      type: "system",
      subtype: "notification",
      key,
      text,
      priority,
      timeout_ms: 8000,
      uuid: `uuid-${key}`,
      session_id: "session-1",
    });
    const client = new ClaudeAgentClient({
      logger: pino({}, { write: (line: string) => logs.push(JSON.parse(line)) }),
      queryFactory: createQueryFactoryForTurns([
        [
          notification("code-mode-opt-in", "Code Mode isn't available.", "medium"),
          notification("urgent", "Something needs attention.", "immediate"),
          notification("stop-hook-error", "stop hook problem · ctrl+o to see", "immediate"),
          createSuccessResult(),
        ],
      ]),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    try {
      const events = await collectStreamEvents(session, "turn");

      expect(
        events.flatMap((event) =>
          event.type === "timeline" && event.item.type === "notification" ? [event.item] : [],
        ),
      ).toEqual([
        { type: "notification", level: "info", message: "Code Mode isn't available." },
        { type: "notification", level: "warning", message: "Something needs attention." },
        { type: "notification", level: "warning", message: "stop hook problem" },
      ]);
      expect(
        logs
          .filter((entry) => entry.msg === "claude.notification")
          .map(({ level, key, text }) => ({ level, key, text })),
      ).toEqual([
        { level: 30, key: "code-mode-opt-in", text: "Code Mode isn't available." },
        { level: 40, key: "urgent", text: "Something needs attention." },
        { level: 40, key: "stop-hook-error", text: "stop hook problem · ctrl+o to see" },
      ]);
    } finally {
      await session.close();
    }
  });

  test("deduplicates repeated same-key Claude notifications between turns while logging every raw event", async () => {
    const logs: Array<{ level: number; msg: string; key?: string; text?: string }> = [];
    let counter = 0;
    const notification = (key: string, text: string, priority = "high") => ({
      type: "system",
      subtype: "notification",
      key,
      text,
      priority,
      timeout_ms: 8000,
      uuid: `uuid-${key}-${++counter}`,
      session_id: "session-1",
    });
    const client = new ClaudeAgentClient({
      logger: pino({}, { write: (line: string) => logs.push(JSON.parse(line)) }),
      queryFactory: createQueryFactoryForTurns([
        [
          notification("mcp-reconnect-failed-github", 'MCP server "github" failed (attempt 1)'),
          notification("mcp-reconnect-failed-github", 'MCP server "github" failed (attempt 2)'),
          notification("mcp-reconnect-failed-github", 'MCP server "github" failed (attempt 3)'),
          notification("mcp-reconnect-failed-linear", 'MCP server "linear" failed (attempt 1)'),
          notification("mcp-reconnect-failed-linear", 'MCP server "linear" failed (attempt 2)'),
          createSuccessResult(),
        ],
        [
          notification("mcp-reconnect-failed-github", 'MCP server "github" failed (attempt 4)'),
          notification("mcp-reconnect-failed-github", 'MCP server "github" failed (attempt 5)'),
          createSuccessResult(),
        ],
      ]),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    try {
      const turn1 = await collectStreamEvents(session, "turn 1");
      const turn2 = await collectStreamEvents(session, "turn 2");

      const turn1Notifs = turn1.flatMap((event) =>
        event.type === "timeline" && event.item.type === "notification" ? [event.item] : [],
      );
      const turn2Notifs = turn2.flatMap((event) =>
        event.type === "timeline" && event.item.type === "notification" ? [event.item] : [],
      );

      expect(turn1Notifs).toEqual([
        {
          type: "notification",
          level: "warning",
          message: 'MCP server "github" failed (attempt 1)',
        },
        {
          type: "notification",
          level: "warning",
          message: 'MCP server "linear" failed (attempt 1)',
        },
      ]);
      // Starting turn 2 resets the notice window so the key records once again,
      // while suppressing the immediate repeat within turn 2.
      expect(turn2Notifs).toEqual([
        {
          type: "notification",
          level: "warning",
          message: 'MCP server "github" failed (attempt 4)',
        },
      ]);

      // Every raw occurrence must still reach daemon logs.
      const logged = logs.filter((entry) => entry.msg === "claude.notification");
      expect(logged).toHaveLength(7);
    } finally {
      await session.close();
    }
  });

  test("routes keyed Claude notifications through AgentTimeline delivery and clears them on rewind", async () => {
    let counter = 0;
    const notification = (key: string, text: string) => ({
      type: "system",
      subtype: "notification",
      key,
      text,
      priority: "high",
      timeout_ms: 8000,
      uuid: `uuid-tl-${++counter}`,
      session_id: "session-tl",
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory: createQueryFactoryForTurns([
        [
          notification("mcp-reconnect-failed-github", 'MCP server "github" failed (attempt 1)'),
          notification("mcp-reconnect-failed-github", 'MCP server "github" failed (attempt 2)'),
          createSuccessResult(),
        ],
        [
          notification("mcp-reconnect-failed-github", 'MCP server "github" failed (attempt 3)'),
          createSuccessResult(),
        ],
      ]),
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const timeline = new AgentTimeline();
    const scope = { agentId: "claude-key-rewind" };
    await timeline.create(scope);

    const writes: Promise<unknown>[] = [];
    let turnResolved!: () => void;
    let turnDone = new Promise<void>((resolve) => {
      turnResolved = resolve;
    });
    const unsubscribe = session.subscribe(
      (event, delivery) => {
        if (event.type === "timeline") {
          writes.push(
            timeline.ingest(
              scope,
              { provider: "claude", item: event.item, turnId: event.turnId },
              { delivery },
            ),
          );
        }
        if (event.type === "turn_completed" || event.type === "turn_failed") {
          turnResolved();
        }
      },
      { timelineOwner: true },
    );

    const observerNotifications: string[] = [];
    const unsubscribeObserver = session.subscribe((event) => {
      if (event.type === "timeline" && event.item.type === "notification") {
        observerNotifications.push(event.item.message);
      }
    });

    try {
      await timeline.ingest(scope, {
        provider: "claude",
        item: { type: "user_message", messageId: "u1", text: "turn 1" },
      });
      await session.startTurn("turn 1");
      await turnDone;
      await Promise.all(writes.splice(0));

      const afterTurn1 = (await timeline.fetch(scope)).rows
        .map((row) => row.item)
        .filter((item) => item.type === "notification");
      expect(afterTurn1).toEqual([
        {
          type: "notification",
          level: "warning",
          message: 'MCP server "github" failed (attempt 1)',
        },
      ]);
      // Direct observers attached alongside a timeline owner still see every raw occurrence.
      expect(observerNotifications).toEqual([
        'MCP server "github" failed (attempt 1)',
        'MCP server "github" failed (attempt 2)',
      ]);

      // Rewind to before u1 so the recorded claude-key is retired.
      const intent = await timeline.beginRewind(scope, "u1");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
      await timeline.completeRewind(scope, intent.id);

      // Next turn with the same key must record again after rewind.
      turnDone = new Promise<void>((resolve) => {
        turnResolved = resolve;
      });
      await session.startTurn("turn 2");
      await turnDone;
      await Promise.all(writes.splice(0));

      const afterRewind = (await timeline.fetch(scope)).rows
        .map((row) => row.item)
        .filter((item) => item.type === "notification");
      expect(afterRewind).toEqual([
        {
          type: "notification",
          level: "warning",
          message: 'MCP server "github" failed (attempt 3)',
        },
      ]);
    } finally {
      unsubscribeObserver();
      unsubscribe();
      await session.close();
    }
  });

  test("an interrupted compaction does not suppress the next compaction marker", async () => {
    // The first turn starts compacting and is then interrupted, so it never reaches a
    // compact_boundary and the marker it opened is never resolved.
    const session = await createSessionForTurns([
      [createCompactingStatus()],
      [createCompactingStatus(), createSuccessResult()],
    ]);

    try {
      const interruptedTurn: AgentStreamEvent[] = [];
      const streaming = (async () => {
        for await (const event of streamSession(session, "interrupted compaction")) {
          interruptedTurn.push(event);
        }
      })();

      await vi.waitFor(() => {
        expect(interruptedTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);
      });
      await session.interrupt();
      await streaming;

      expect(interruptedTurn).toContainEqual(
        expect.objectContaining({ type: "turn_canceled", provider: "claude" }),
      );

      const nextTurn = await collectStreamEvents(session, "next compaction");
      expect(nextTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a compaction abandoned in an autonomous turn does not suppress the next marker", async () => {
    // Claude starts a turn of its own after the foreground result, which starts compacting and is
    // then ended by the next foreground turn, never reaching a boundary.
    const session = await createSessionForTurns([
      [
        createSuccessResult(),
        createInitMessage(),
        createMessageStartEvent(),
        createCompactingStatus(),
      ],
      [createInitMessage(), createCompactingStatus(), createSuccessResult()],
    ]);

    try {
      const observed: AgentStreamEvent[] = [];
      const unsubscribe = session.subscribe((event) => {
        observed.push(event);
      });

      await collectStreamEvents(session, "foreground turn");
      await vi.waitFor(() => {
        expect(observed.filter(isLoadingCompactionEvent)).toHaveLength(1);
      });
      unsubscribe();

      const nextTurn = await collectStreamEvents(session, "next compaction");
      expect(nextTurn.filter(isLoadingCompactionEvent)).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("result.result is surfaced as an assistant message when no model output was produced", async () => {
    const session = await createSessionForTest();

    const events = await session.translateMessageToEvents({
      type: "result",
      subtype: "success",
      result: "Unknown command: /foo-doesnt-exist",
      is_error: false,
      duration_ms: 2,
      duration_api_ms: 0,
      num_turns: 0,
      stop_reason: null,
      total_cost_usd: 0,
      usage: {
        input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
      },
      permission_denials: [],
      uuid: "result-unknown-1",
      session_id: "session-1",
    } as unknown as SDKMessage);

    expect(events).toContainEqual({
      type: "timeline",
      provider: "claude",
      item: {
        type: "assistant_message",
        text: "Unknown command: /foo-doesnt-exist",
        messageId: "result-unknown-1",
      },
    });
    expect(events.some((event) => event.type === "turn_completed")).toBe(true);
  });

  test("result.result is not duplicated when the model produced output during the turn", async () => {
    const session = await createSessionForTest();

    const events = await session.translateMessageToEvents({
      type: "result",
      subtype: "success",
      result: "Here is the answer.",
      is_error: false,
      duration_ms: 100,
      duration_api_ms: 80,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0.01,
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 0,
        output_tokens: 42,
      },
      permission_denials: [],
      uuid: "result-normal-1",
      session_id: "session-1",
    } as unknown as SDKMessage);

    const timelineEvents = events.filter((event) => event.type === "timeline");
    expect(timelineEvents).toEqual([]);
    expect(events.some((event) => event.type === "turn_completed")).toBe(true);
  });

  test("result.result is not duplicated when assistant text already streamed with zero token usage", async () => {
    const queryFactory = createQueryFactoryForTurns([
      [
        {
          type: "system",
          subtype: "init",
          session_id: "session-third-party",
          permissionMode: "default",
        },
        {
          type: "assistant",
          message: {
            id: "assistant-third-party-1",
            role: "assistant",
            content: [{ type: "text", text: "Here is the answer." }],
            usage: {
              input_tokens: 0,
              output_tokens: 0,
            },
          },
          session_id: "session-third-party",
          uuid: "assistant-third-party-event-1",
        },
        {
          type: "result",
          subtype: "success",
          result: "Here is the answer.",
          is_error: false,
          duration_ms: 100,
          duration_api_ms: 80,
          num_turns: 1,
          stop_reason: null,
          total_cost_usd: 0.01,
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
          permission_denials: [],
          uuid: "result-third-party-1",
          session_id: "session-third-party",
        },
      ],
    ]);
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    const result = await session.run("turn");
    await session.close();

    expect(result.timeline).toEqual([
      {
        type: "assistant_message",
        text: "Here is the answer.",
        messageId: "assistant-third-party-1",
      },
    ]);
  });
});

describe("toClaudeSdkMcpConfig", () => {
  test("preserves alwaysLoad on stdio servers", () => {
    expect(
      toClaudeSdkMcpConfig({
        type: "stdio",
        command: "npx",
        args: ["-y", "chrome-devtools-mcp@latest"],
        alwaysLoad: true,
      }),
    ).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@latest"],
      env: undefined,
      alwaysLoad: true,
    });
  });

  test("preserves alwaysLoad on http servers", () => {
    expect(
      toClaudeSdkMcpConfig({
        type: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer x" },
        alwaysLoad: true,
      }),
    ).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer x" },
      alwaysLoad: true,
    });
  });

  test("preserves alwaysLoad on sse servers", () => {
    expect(
      toClaudeSdkMcpConfig({
        type: "sse",
        url: "https://example.com/sse",
        alwaysLoad: true,
      }),
    ).toEqual({
      type: "sse",
      url: "https://example.com/sse",
      headers: undefined,
      alwaysLoad: true,
    });
  });

  test("leaves alwaysLoad undefined when not provided (preserves default deferral)", () => {
    const result = toClaudeSdkMcpConfig({
      type: "stdio",
      command: "uvx",
      args: ["markitdown-mcp"],
    });
    expect(result.type).toBe("stdio");
    expect(result.alwaysLoad).toBeUndefined();
  });
});

describe("Claude question permission notifications", () => {
  // Regression for #2612: the attention notification serialized the raw
  // AskUserQuestion input, so both the iOS push and the desktop app showed
  // JSON instead of the question.
  async function requestPermission(
    toolName: string,
    input: unknown,
    options: Record<string, unknown> = {},
  ): Promise<Extract<AgentStreamEvent, { type: "permission_requested" }>["request"]> {
    let endQuery: (() => void) | null = null;
    const queryEnded = new Promise<void>((resolve) => {
      endQuery = resolve;
    });
    const finishQuery = () => {
      endQuery?.();
    };
    const queryFactory = vi.fn((_launch: { options?: { canUseTool?: unknown } }) => ({
      close: vi.fn(finishQuery),
      return: vi.fn(async () => finishQuery()),
      applyFlagSettings: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      getContextUsage: vi.fn(async () => undefined),
      supportedCommands: vi.fn(async () => []),
      [Symbol.asyncIterator](): AsyncIterator<SDKMessage, void> {
        return {
          next: async () => {
            await queryEnded;
            return { value: undefined, done: true };
          },
        };
      },
    }));
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      modeId: "default",
    });
    let resolveRequested:
      | ((request: Extract<AgentStreamEvent, { type: "permission_requested" }>["request"]) => void)
      | undefined;
    const requested = new Promise<
      Extract<AgentStreamEvent, { type: "permission_requested" }>["request"]
    >((resolve) => {
      resolveRequested = resolve;
    });
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "permission_requested") {
        resolveRequested?.(event.request);
      }
    });

    try {
      await session.startTurn("run the tool");
      const canUseTool = queryFactory.mock.calls[0]?.[0]?.options?.canUseTool as
        | ((toolName: string, input: unknown, options: Record<string, unknown>) => Promise<unknown>)
        | undefined;
      if (!canUseTool) {
        throw new Error(`Expected canUseTool callback for ${toolName}`);
      }
      void canUseTool(toolName, input, options).catch(() => undefined);
      return await requested;
    } finally {
      unsubscribe();
      await session.close();
    }
  }

  test("renders the notification as the question and its options", async () => {
    const request = await requestPermission("AskUserQuestion", {
      questions: [
        {
          question: "Which library should we use?",
          header: "Library",
          options: [{ label: "date-fns" }, { label: "Luxon" }],
          multiSelect: false,
        },
      ],
    });

    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv-2612",
      workspaceId: "workspace-2612",
      agentId: "agent-2612",
      permissionRequest: request,
    });

    expect(payload.body).toBe("Which library should we use? - date-fns / Luxon");
    expect(payload.body).not.toContain('"questions"');
  });

  test("keeps the full question payload for the permission UI", async () => {
    const request = await requestPermission("AskUserQuestion", {
      questions: [
        {
          question: "Which library should we use?",
          header: "Library",
          options: [{ label: "date-fns" }, { label: "Luxon" }],
          multiSelect: false,
        },
      ],
    });

    expect(request.input).toEqual(
      normalizeClaudeAskUserQuestionRequestInput("AskUserQuestion", {
        questions: [
          {
            question: "Which library should we use?",
            header: "Library",
            options: [{ label: "date-fns" }, { label: "Luxon" }],
            multiSelect: false,
          },
        ],
      }),
    );
  });

  test("falls back to the question alone when it has no options", async () => {
    const request = await requestPermission("AskUserQuestion", {
      questions: [{ question: "Ready to deploy?", header: "Deploy", options: [] }],
    });

    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv-2612",
      workspaceId: "workspace-2612",
      agentId: "agent-2612",
      permissionRequest: request,
    });

    expect(payload.body).toBe("Ready to deploy?");
  });

  test("names the host when a sandboxed command asks for network access", async () => {
    const request = await requestPermission("SandboxNetworkAccess", { host: "example.com" });

    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv",
      workspaceId: "workspace",
      agentId: "agent",
      permissionRequest: request,
    });

    expect(request.title).toBe("Allow network access to example.com");
    expect(request.input).toEqual({ host: "example.com" });
    expect(payload.body).toBe("Allow network access to example.com");
  });

  test.each([
    {
      label: "trimmed host with numeric port",
      input: { host: "  api.example.com  ", port: 8443 },
      expectedTitle: "Allow network access to api.example.com:8443",
    },
    {
      label: "host with numeric string port",
      input: { host: "api.example.com", port: "8443" },
      expectedTitle: "Allow network access to api.example.com:8443",
    },
    {
      label: "host that already includes a port",
      input: { host: "api.example.com:8443", port: 8443 },
      expectedTitle: "Allow network access to api.example.com:8443",
    },
    {
      label: "bare IPv6 host with port",
      input: { host: "::1", port: 3000 },
      expectedTitle: "Allow network access to [::1]:3000",
    },
    {
      label: "bracketed IPv6 host with port",
      input: { host: "[::1]", port: 3000 },
      expectedTitle: "Allow network access to [::1]:3000",
    },
    {
      label: "bracketed IPv6 host that already includes a port",
      input: { host: "[::1]:3000", port: 3000 },
      expectedTitle: "Allow network access to [::1]:3000",
    },
    {
      label: "host with out-of-range port ignored",
      input: { host: "example.com", port: 70000 },
      expectedTitle: "Allow network access to example.com",
    },
  ])("formats sandbox network destination: $label", async ({ input, expectedTitle }) => {
    const request = await requestPermission("SandboxNetworkAccess", input);
    expect(request.title).toBe(expectedTitle);
  });

  test("preserves decisionReason alongside the sandbox network title", async () => {
    const request = await requestPermission(
      "SandboxNetworkAccess",
      { host: "example.com" },
      { decisionReason: "Host is not in allowedDomains" },
    );

    const payload = buildAgentAttentionNotificationPayload({
      reason: "permission",
      serverId: "srv",
      workspaceId: "workspace",
      agentId: "agent",
      permissionRequest: request,
    });

    expect(request.title).toBe("Allow network access to example.com");
    expect(request.description).toBe("Host is not in allowedDomains");
    expect(payload.body).toBe(
      "Allow network access to example.com - Host is not in allowedDomains",
    );
  });

  test.each([
    { label: "empty object", input: {} },
    { label: "whitespace-only host", input: { host: "   " } },
    { label: "numeric host", input: { host: 42 } },
    { label: "null host", input: { host: null } },
    { label: "null input", input: null },
  ])("falls back safely when SandboxNetworkAccess input is $label", async ({ input }) => {
    const request = await requestPermission("SandboxNetworkAccess", input);
    expect(request.title).toBeUndefined();
  });

  test("leaves other tools unsummarised", async () => {
    const request = await requestPermission("Bash", { command: "ls" });

    expect(request.title).toBeUndefined();
    expect(request.description).toBeUndefined();
  });
});

describe("Claude import descriptor scheduling", () => {
  function controlledReads() {
    const started: string[] = [];
    const reads = new Map<
      string,
      { resolve: (value: string) => void; reject: (reason: unknown) => void }
    >();
    const signals = new Map<string, AbortSignal>();
    const sharedScheduler = createImportDescriptorScheduler(
      (candidate: { cacheKey: string }, signal) => {
        started.push(candidate.cacheKey);
        signals.set(candidate.cacheKey, signal);
        return new Promise<string>((resolve, reject) => {
          reads.set(candidate.cacheKey, { resolve, reject });
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    );
    function scheduler(candidates: string[], signal: AbortSignal): Promise<string[]> {
      return sharedScheduler(
        candidates.map((cacheKey) => ({ cacheKey })),
        signal,
      );
    }
    return { scheduler, started, reads, signals };
  }

  test("shares a cold read across overlapping listings and leaves capacity for unrelated work", async () => {
    const { scheduler, started, reads } = controlledReads();
    const signal = new AbortController().signal;
    const overlapping = Array.from({ length: 4 }, () => scheduler(["shared"], signal));
    await vi.waitFor(() => expect(started).toEqual(["shared"]));
    const unrelated = scheduler(["unrelated"], signal);
    await vi.waitFor(() => expect(started).toEqual(["shared", "unrelated"]));
    reads.get("unrelated")!.resolve("unrelated descriptor");
    await expect(unrelated).resolves.toEqual(["unrelated descriptor"]);
    reads.get("shared")!.resolve("shared descriptor");
    await expect(Promise.all(overlapping)).resolves.toEqual(
      Array.from({ length: 4 }, () => ["shared descriptor"]),
    );
    // A settled entry must not become an accidental second cache.
    const later = scheduler(["shared"], signal);
    await vi.waitFor(() => expect(started).toEqual(["shared", "unrelated", "shared"]));
    reads.get("shared")!.resolve("updated descriptor");
    await expect(later).resolves.toEqual(["updated descriptor"]);
  });

  test("cancelling the initiating listing keeps its other subscriber alive", async () => {
    const { scheduler, started, reads } = controlledReads();
    const initiator = new AbortController();
    const first = scheduler(["shared"], initiator.signal);
    const firstRejected = expect(first).rejects.toThrow("First picker closed");
    const second = scheduler(["shared"], new AbortController().signal);
    await vi.waitFor(() => expect(started).toEqual(["shared"]));
    initiator.abort(new Error("First picker closed"));
    await firstRejected;
    reads.get("shared")!.resolve("shared descriptor");
    await expect(second).resolves.toEqual(["shared descriptor"]);
    expect(started).toEqual(["shared"]);
  });

  test("the final subscriber cancellation aborts the read and allows a fresh subscription", async () => {
    const { scheduler, started, signals } = controlledReads();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = scheduler(["shared"], firstController.signal);
    const second = scheduler(["shared"], secondController.signal);
    const firstRejected = expect(first).rejects.toThrow("First picker closed");
    const secondRejected = expect(second).rejects.toThrow("Final picker closed");
    await vi.waitFor(() => expect(started).toEqual(["shared"]));
    firstController.abort(new Error("First picker closed"));
    await firstRejected;
    expect(signals.get("shared")!.aborted).toEqual(false);
    secondController.abort(new Error("Final picker closed"));
    await secondRejected;
    expect(signals.get("shared")!.aborted).toEqual(true);
    const retryController = new AbortController();
    const retry = scheduler(["shared"], retryController.signal);
    const retryRejected = expect(retry).rejects.toThrow("Retry closed");
    await vi.waitFor(() => expect(started).toEqual(["shared", "shared"]));
    retryController.abort(new Error("Retry closed"));
    await retryRejected;
    expect(signals.get("shared")!.aborted).toEqual(true);
  });

  test("runs four reads per listing and gives a later small listing a bounded turn", async () => {
    const { scheduler, started, reads, signals } = controlledReads();
    const controller = new AbortController();
    const large = scheduler(
      Array.from({ length: 500 }, (_, index) => `large-${index}`),
      controller.signal,
    );
    const largeRejected = expect(large).rejects.toThrow("Fairness check complete");
    await vi.waitFor(() => expect(started).toEqual(["large-0", "large-1", "large-2", "large-3"]));
    const small = scheduler(["small"], new AbortController().signal);
    reads.get("large-0")!.resolve("first descriptor");
    await vi.waitFor(() =>
      expect(started).toEqual(["large-0", "large-1", "large-2", "large-3", "small"]),
    );
    reads.get("small")!.resolve("small descriptor");
    await expect(small).resolves.toEqual(["small descriptor"]);
    controller.abort(new Error("Fairness check complete"));
    await largeRejected;
    expect(signals.get("large-1")!.aborted).toEqual(true);
    expect(signals.get("large-2")!.aborted).toEqual(true);
    expect(signals.get("large-3")!.aborted).toEqual(true);
    expect(started.length).toBeLessThanOrEqual(6);
  });

  test("refills four workers while retaining candidate order after out-of-order completions", async () => {
    const { scheduler, started, reads } = controlledReads();
    const listing = scheduler(["0", "1", "2", "3", "4", "5"], new AbortController().signal);
    await vi.waitFor(() => expect(started).toEqual(["0", "1", "2", "3"]));
    reads.get("3")!.resolve("descriptor-3");
    await vi.waitFor(() => expect(started).toEqual(["0", "1", "2", "3", "4"]));
    reads.get("2")!.resolve("descriptor-2");
    await vi.waitFor(() => expect(started).toEqual(["0", "1", "2", "3", "4", "5"]));
    reads.get("5")!.resolve("descriptor-5");
    reads.get("4")!.resolve("descriptor-4");
    reads.get("1")!.resolve("descriptor-1");
    reads.get("0")!.resolve("descriptor-0");
    await expect(listing).resolves.toEqual([
      "descriptor-0",
      "descriptor-1",
      "descriptor-2",
      "descriptor-3",
      "descriptor-4",
      "descriptor-5",
    ]);
  });

  test("an unexpected read failure cancels sibling workers without starting remaining candidates", async () => {
    const { scheduler, started, reads, signals } = controlledReads();
    const listing = scheduler(["0", "1", "2", "3", "4", "5"], new AbortController().signal);
    const rejected = expect(listing).rejects.toThrow("Unexpected read failure");
    await vi.waitFor(() => expect(started).toEqual(["0", "1", "2", "3"]));
    reads.get("0")!.reject(new TypeError("Unexpected read failure"));
    await rejected;
    expect(signals.get("1")!.aborted).toEqual(true);
    expect(signals.get("2")!.aborted).toEqual(true);
    expect(signals.get("3")!.aborted).toEqual(true);
    expect(started).toEqual(["0", "1", "2", "3"]);
  });

  test("bounds global reads and skips cancelled queued candidates", async () => {
    const { scheduler, started, reads } = controlledReads();
    const controllers = Array.from({ length: 5 }, () => new AbortController());
    const listings = controllers.map((controller, index) =>
      scheduler([`${index}-first`], controller.signal),
    );
    // Attach handlers before aborting any promises.
    function errorMessage(error: Error): string {
      return error.message;
    }
    const settled = listings.map((listing) => listing.catch(errorMessage));
    await vi.waitFor(() => expect(started).toEqual(["0-first", "1-first", "2-first", "3-first"]));
    controllers[4]!.abort(new Error("Queued picker closed"));
    await expect(settled[4]).resolves.toEqual("Queued picker closed");
    controllers[0]!.abort(new Error("Active picker closed"));
    await expect(settled[0]).resolves.toEqual("Active picker closed");
    reads.get("1-first")!.reject(new Error("Stop 1"));
    reads.get("2-first")!.reject(new Error("Stop 2"));
    reads.get("3-first")!.reject(new Error("Stop 3"));
    await expect(Promise.all(settled)).resolves.toEqual([
      "Active picker closed",
      "Stop 1",
      "Stop 2",
      "Stop 3",
      "Queued picker closed",
    ]);
    expect(started).toEqual(["0-first", "1-first", "2-first", "3-first"]);
    // A cancelled queue entry must not consume a later listing's read slot.
    const later = scheduler(["later"], new AbortController().signal);
    await vi.waitFor(() =>
      expect(started).toEqual(["0-first", "1-first", "2-first", "3-first", "later"]),
    );
    reads.get("later")!.resolve("later descriptor");
    await expect(later).resolves.toEqual(["later descriptor"]);
  });
});
