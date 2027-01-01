import { collectTimelineSnapshot } from "./test-utils/v2-timeline.js";
import type { SessionMessageAssistant, SessionMessageUser } from "@opencode/client";
import { V2Timeline } from "./v2/timeline.js";
import { describe, expect, it } from "vitest";

import { translateOpenCodeEvent, type OpenCodeEventTranslationState } from "../opencode-agent.js";

const openCodePermissionActions = [
  {
    id: "deny",
    label: "Deny",
    behavior: "deny",
    variant: "danger",
    intent: "dismiss",
  },
  {
    id: "allow_always",
    label: "Allow always",
    behavior: "allow",
    variant: "secondary",
  },
  {
    id: "allow_once",
    label: "Allow once",
    behavior: "allow",
    variant: "primary",
  },
];

function createState(sessionId = "session-1"): OpenCodeEventTranslationState {
  return {
    sessionId,
    messageRoles: new Map(),
    accumulatedUsage: {},
    materializedParts: new Map(),
    emittedStructuredMessageIds: new Set(),
    compactionSummaryMessageIds: new Set(),
    emittedCompactionPartIds: new Set(),
    partTypes: new Map(),
  };
}

describe("translateOpenCodeEvent", () => {
  it("emits only the missing suffix from a final full text part", () => {
    const state = createState();
    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: { id: "message-1", sessionID: "session-1", role: "assistant" },
        },
      },
      state,
    );
    const first = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "message-1",
          partID: "part-1",
          field: "text",
          delta: "Hello",
        },
      },
      state,
    );
    const incomplete = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-1",
            sessionID: "session-1",
            messageID: "message-1",
            type: "text",
            text: "",
            time: { start: 1 },
          },
        },
      },
      state,
    );
    const second = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "message-1",
          partID: "part-1",
          field: "text",
          delta: " world",
        },
      },
      state,
    );
    const final = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-1",
            sessionID: "session-1",
            messageID: "message-1",
            type: "text",
            text: "Hello world!",
            time: { start: 1, end: 2 },
          },
        },
      },
      state,
    );

    expect(incomplete).toEqual([]);
    expect([first, second, final].flatMap((events) => events)).toMatchObject([
      { item: { text: "Hello" } },
      { item: { text: " world" } },
      { item: { text: "!" } },
    ]);
    expect(
      translateOpenCodeEvent(
        {
          type: "message.part.delta",
          properties: {
            sessionID: "session-1",
            messageID: "message-1",
            partID: "part-1",
            field: "text",
            delta: " delayed",
          },
        },
        state,
      ),
    ).toEqual([]);
  });

  it("diagnoses a non-prefix final text snapshot", () => {
    const diagnostics: unknown[] = [];
    const state = createState();
    state.onMaterializationMismatch = (diagnostic) => diagnostics.push(diagnostic);
    state.materializedParts.set("part-1", {
      messageId: "message-1",
      emittedText: "streamed text",
      closed: false,
    });

    expect(
      translateOpenCodeEvent(
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part-1",
              sessionID: "session-1",
              messageID: "message-1",
              type: "text",
              text: "mutated text",
              time: { start: 1, end: 2 },
            },
          },
        },
        state,
      ),
    ).toEqual([]);
    expect(diagnostics).toEqual([{ partId: "part-1", messageId: "message-1", kind: "text" }]);
  });

  it("resolves context window max tokens from assistant message.updated model metadata", () => {
    const resolvedContextWindowMaxTokens: number[] = [];
    const state = createState();
    state.modelContextWindowsByModelKey = new Map([["anthropic/claude-sonnet-4", 200_000]]);
    state.onAssistantModelContextWindowResolved = (contextWindowMaxTokens) => {
      resolvedContextWindowMaxTokens.push(contextWindowMaxTokens);
    };

    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: {
            id: "message-model-1",
            sessionID: "session-1",
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude-sonnet-4",
          },
        },
      },
      state,
    );

    expect(resolvedContextWindowMaxTokens).toEqual([200_000]);
  });

  it("does not duplicate assistant output when completed part echoes streamed delta", () => {
    const state = createState();

    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: {
            id: "message-1",
            sessionID: "session-1",
            role: "assistant",
          },
        },
      },
      state,
    );

    const streamed = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          delta: "hey! what can I help with?",
          part: {
            id: "part-1",
            sessionID: "session-1",
            messageID: "message-1",
            type: "text",
            time: { start: 1 },
          },
        },
      },
      state,
    );

    const completed = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-1",
            sessionID: "session-1",
            messageID: "message-1",
            type: "text",
            text: "hey! what can I help with?",
            time: { start: 1, end: 2 },
          },
        },
      },
      state,
    );

    const assistantEvents = [...streamed, ...completed].filter(
      (event) => event.type === "timeline" && event.item.type === "assistant_message",
    );

    expect(assistantEvents).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "assistant_message",
          text: "hey! what can I help with?",
          messageId: "message-1",
        },
      },
    ]);
  });

  it("emits completed assistant text when no delta was streamed", () => {
    const state = createState();

    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: {
            id: "message-2",
            sessionID: "session-1",
            role: "assistant",
          },
        },
      },
      state,
    );

    const completed = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-2",
            sessionID: "session-1",
            messageID: "message-2",
            type: "text",
            text: "final text",
            time: { start: 3, end: 4 },
          },
        },
      },
      state,
    );

    expect(completed).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "assistant_message", text: "final text", messageId: "message-2" },
      },
    ]);
  });

  it("does not duplicate reasoning output when completed part echoes streamed delta", () => {
    const state = createState();

    const streamed = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          delta: "The user said hello.",
          part: {
            id: "reasoning-part-1",
            sessionID: "session-1",
            messageID: "message-3",
            type: "reasoning",
            time: { start: 10 },
          },
        },
      },
      state,
    );

    const completed = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "reasoning-part-1",
            sessionID: "session-1",
            messageID: "message-3",
            type: "reasoning",
            text: "The user said hello.",
            time: { start: 10, end: 11 },
          },
        },
      },
      state,
    );

    const reasoningEvents = [...streamed, ...completed].filter(
      (event) => event.type === "timeline" && event.item.type === "reasoning",
    );

    expect(reasoningEvents).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "reasoning", text: "The user said hello." },
      },
    ]);
  });

  it("emits assistant text from message.part.delta events", () => {
    const state = createState();

    // Register message role
    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: { id: "msg-d1", sessionID: "session-1", role: "assistant" },
        },
      },
      state,
    );

    // OpenCode v2 can send streaming text as message.part.delta
    const delta1 = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "msg-d1",
          partID: "part-d1",
          field: "text",
          delta: "hey! ",
        },
      },
      state,
    );

    const delta2 = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "msg-d1",
          partID: "part-d1",
          field: "text",
          delta: "what's up?",
        },
      },
      state,
    );

    expect([...delta1, ...delta2]).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "assistant_message", text: "hey! ", messageId: "msg-d1" },
      },
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "assistant_message", text: "what's up?", messageId: "msg-d1" },
      },
    ]);
  });

  it("uses the part id when an assistant delta omits its message id", () => {
    const state = createState();

    const events = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          partID: "part-without-message",
          field: "text",
          delta: "still visible",
        },
      },
      state,
    );

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "assistant_message",
          text: "still visible",
          messageId: "part-without-message",
        },
      },
    ]);
  });

  it("suppresses part-id-only assistant deltas by their resolved identity", () => {
    const state = createState();
    state.suppressAssistantMessagesUntilIdle = { active: true };

    const events = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          partID: "compaction-part",
          field: "text",
          delta: "hidden summary",
        },
      },
      state,
    );

    expect(events).toEqual([]);
    expect(state.compactionSummaryMessageIds).toEqual(new Set(["compaction-part"]));
  });

  it("humanizes permission requests and includes shell detail when command metadata exists", () => {
    const state = createState();

    const result = translateOpenCodeEvent(
      {
        type: "permission.asked",
        properties: {
          id: "perm-1",
          sessionID: "session-1",
          permission: "external_directory",
          patterns: ["/home/user/secrets/*"],
          metadata: {
            command: "ls /home/user/secrets",
            reason: "Need to inspect generated files",
          },
          tool: {
            messageID: "message-1",
            callID: "call-1",
          },
        },
      },
      state,
    );

    expect(result).toEqual([
      {
        type: "permission_requested",
        provider: "opencode",
        request: {
          id: "perm-1",
          provider: "opencode",
          name: "external_directory",
          kind: "tool",
          title: "Access external directory",
          description: "Need to inspect generated files - Scope: /home/user/secrets/*",
          input: {
            patterns: ["/home/user/secrets/*"],
            metadata: {
              command: "ls /home/user/secrets",
              reason: "Need to inspect generated files",
            },
            tool: {
              messageID: "message-1",
              callID: "call-1",
            },
            command: "ls /home/user/secrets",
          },
          detail: {
            type: "shell",
            command: "ls /home/user/secrets",
          },
          actions: openCodePermissionActions,
        },
      },
    ]);
  });

  it("falls back to unknown permission detail when command metadata is absent", () => {
    const state = createState();

    const result = translateOpenCodeEvent(
      {
        type: "permission.asked",
        properties: {
          id: "perm-2",
          sessionID: "session-1",
          permission: "external_directory",
          patterns: ["/tmp/outside/*"],
          metadata: {
            reason: "Need to access temporary checkout",
          },
        },
      },
      state,
    );

    expect(result).toEqual([
      {
        type: "permission_requested",
        provider: "opencode",
        request: {
          id: "perm-2",
          provider: "opencode",
          name: "external_directory",
          kind: "tool",
          title: "Access external directory",
          description: "Need to access temporary checkout - Scope: /tmp/outside/*",
          input: {
            patterns: ["/tmp/outside/*"],
            metadata: {
              reason: "Need to access temporary checkout",
            },
          },
          detail: {
            type: "unknown",
            input: {
              permission: "external_directory",
              patterns: ["/tmp/outside/*"],
              metadata: {
                reason: "Need to access temporary checkout",
              },
            },
            output: null,
          },
          actions: openCodePermissionActions,
        },
      },
    ]);
  });

  it("forwards permission requests from linked OpenCode subagent sessions", () => {
    const state = createState();

    translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-subagent",
            sessionID: "session-1",
            messageID: "message-1",
            type: "tool",
            tool: "task",
            callID: "call-subagent",
            state: {
              status: "running",
              input: {
                subagent_type: "explore",
                description: "Explore external config",
              },
            },
          },
        },
      },
      state,
    );
    translateOpenCodeEvent(
      {
        type: "session.created",
        properties: {
          sessionID: "child-session-1",
          info: {
            id: "child-session-1",
            parentID: "session-1",
          },
        },
      },
      state,
    );

    const result = translateOpenCodeEvent(
      {
        type: "permission.asked",
        properties: {
          id: "perm-child-1",
          sessionID: "child-session-1",
          permission: "external_directory",
          patterns: ["/Users/example/.config/nvim"],
          metadata: {
            reason: "Need to inspect the requested config directory",
          },
        },
      },
      state,
    );

    expect(result).toEqual([
      {
        type: "permission_requested",
        provider: "opencode",
        request: {
          id: "perm-child-1",
          provider: "opencode",
          name: "external_directory",
          kind: "tool",
          title: "Access external directory",
          description:
            "Need to inspect the requested config directory - Scope: /Users/example/.config/nvim",
          input: {
            patterns: ["/Users/example/.config/nvim"],
            metadata: {
              reason: "Need to inspect the requested config directory",
            },
          },
          detail: {
            type: "unknown",
            input: {
              permission: "external_directory",
              patterns: ["/Users/example/.config/nvim"],
              metadata: {
                reason: "Need to inspect the requested config directory",
              },
            },
            output: null,
          },
          actions: openCodePermissionActions,
        },
      },
    ]);
  });

  it("emits usage_updated after step-finish parts", () => {
    const state = createState();
    state.accumulatedUsage.contextWindowMaxTokens = 400_000;

    const events = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "step-finish-1",
            sessionID: "session-1",
            messageID: "message-usage-1",
            type: "step-finish",
            reason: "stop",
            cost: 0.25,
            tokens: {
              total: 999_999,
              input: 30_000,
              output: 12_000,
              reasoning: 10_000,
              cache: {
                read: 2_000,
                write: 1_000,
              },
            },
          },
        },
      },
      state,
    );

    expect(events).toEqual([
      {
        type: "usage_updated",
        provider: "opencode",
        usage: {
          contextWindowMaxTokens: 400_000,
          contextWindowUsedTokens: 55_000,
          cachedInputTokens: 2_000,
          inputTokens: 30_000,
          outputTokens: 12_000,
          totalCostUsd: 0.25,
        },
      },
    ]);
    expect(state.accumulatedUsage).toEqual({
      contextWindowMaxTokens: 400_000,
      contextWindowUsedTokens: 55_000,
      cachedInputTokens: 2_000,
      inputTokens: 30_000,
      outputTokens: 12_000,
      totalCostUsd: 0.25,
    });
  });

  it("reports totalCostUsd as cumulative session cost across turns", () => {
    const state = createState();
    state.accumulatedUsage.contextWindowMaxTokens = 400_000;
    state.sessionTotalCostUsd = 0.5;

    const events = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "step-finish-1",
            sessionID: "session-1",
            messageID: "message-usage-1",
            type: "step-finish",
            reason: "stop",
            cost: 0.25,
            tokens: {
              total: 55_000,
              input: 30_000,
              output: 12_000,
              reasoning: 10_000,
              cache: {
                read: 2_000,
                write: 1_000,
              },
            },
          },
        },
      },
      state,
    );

    expect(events).toEqual([
      {
        type: "usage_updated",
        provider: "opencode",
        usage: expect.objectContaining({
          totalCostUsd: 0.75,
        }),
      },
    ]);
    expect(state.sessionTotalCostUsd).toBe(0.75);
    expect(state.accumulatedUsage.totalCostUsd).toBe(0.75);
  });

  it("seeds cumulative session cost from OpenCode session updates", () => {
    const state = createState();

    translateOpenCodeEvent(
      {
        type: "session.updated",
        properties: {
          sessionID: "session-1",
          info: {
            id: "session-1",
            cost: 1.25,
          },
        },
      } as Parameters<typeof translateOpenCodeEvent>[0],
      state,
    );

    expect(state.sessionTotalCostUsd).toBe(1.25);
    expect(state.accumulatedUsage.totalCostUsd).toBe(1.25);
  });

  it("emits normalized todo timeline items from todo.updated", () => {
    const state = createState();

    const events = translateOpenCodeEvent(
      {
        type: "todo.updated",
        properties: {
          sessionID: "session-1",
          todos: [
            { content: "Outline", status: "pending", priority: "high" },
            { content: "Ship", status: "completed", priority: "medium" },
            { content: "   ", status: "completed", priority: "low" },
          ],
        },
      },
      state,
    );

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "todo",
          items: [
            { text: "Outline", status: "pending", completed: false },
            { text: "Ship", status: "completed", completed: true },
          ],
        },
      },
    ]);
  });

  it("suppresses live todowrite tool parts because OpenCode emits todo.updated separately", () => {
    const state = createState();

    const events = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-todowrite",
            sessionID: "session-1",
            messageID: "message-1",
            type: "tool",
            tool: "todowrite",
            callID: "call-todowrite",
            state: {
              status: "running",
              input: {},
            },
          },
        },
      },
      state,
    );

    expect(events).toEqual([]);
  });

  it("maps live OpenCode tool parts through canonical detail branches", () => {
    const state = createState();

    const patchText = [
      "*** Begin Patch",
      "*** Delete File: /tmp/repo/src/App.tsx",
      "*** End Patch",
    ].join("\n");

    const events = [
      {
        id: "part-grep",
        tool: "grep",
        callID: "call-grep",
        state: { status: "completed", input: { pattern: "sendCorrelatedSessionRequest" } },
      },
      {
        id: "part-skill",
        tool: "skill",
        callID: "call-skill",
        state: {
          status: "completed",
          input: { name: "diagnose" },
          output: '<skill_content name="diagnose"># Skill: diagnose</skill_content>',
        },
      },
      {
        id: "part-apply-patch",
        tool: "apply_patch",
        callID: "call-apply-patch",
        state: {
          status: "completed",
          input: { patchText },
          output: "Success. Updated the following files:\nD /tmp/repo/src/App.tsx",
        },
      },
    ].flatMap((part) =>
      translateOpenCodeEvent(
        {
          type: "message.part.updated",
          properties: {
            part: {
              ...part,
              sessionID: "session-1",
              messageID: "message-1",
              type: "tool",
            },
          },
        },
        state,
      ),
    );

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "tool_call",
          callId: "call-grep",
          name: "grep",
          status: "completed",
          detail: {
            type: "search",
            query: "sendCorrelatedSessionRequest",
            toolName: "grep",
          },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "tool_call",
          callId: "call-skill",
          name: "skill",
          status: "completed",
          detail: {
            type: "plain_text",
            label: "diagnose",
            icon: "sparkles",
            text: '<skill_content name="diagnose"># Skill: diagnose</skill_content>',
          },
          error: null,
        },
      },
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "tool_call",
          callId: "call-apply-patch",
          name: "apply_patch",
          status: "completed",
          detail: {
            type: "edit",
            filePath: "/tmp/repo/src/App.tsx",
            unifiedDiff: [
              "diff --git a//tmp/repo/src/App.tsx b//tmp/repo/src/App.tsx",
              "--- a//tmp/repo/src/App.tsx",
              "+++ /dev/null",
            ].join("\n"),
          },
          error: null,
        },
      },
    ]);
  });

  it("emits compaction loading timeline items from compaction parts", () => {
    const state = createState();

    const events = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "compaction-part-1",
            sessionID: "session-1",
            messageID: "message-compaction-1",
            type: "compaction",
            auto: true,
          },
        },
      },
      state,
    );

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "compaction",
          status: "loading",
          trigger: "auto",
        },
      },
    ]);
  });

  it("does not render OpenCode compaction summaries as assistant messages", () => {
    const state = createState();

    const loading = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "compaction-part-1",
            sessionID: "session-1",
            messageID: "message-compaction-user-1",
            type: "compaction",
            auto: true,
          },
        },
      },
      state,
    );

    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: {
            id: "message-compaction-summary-1",
            sessionID: "session-1",
            role: "assistant",
            mode: "compaction",
            agent: "compaction",
            summary: true,
          },
        },
      },
      state,
    );

    const summaryText = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "summary-text-part-1",
            sessionID: "session-1",
            messageID: "message-compaction-summary-1",
            type: "text",
            text: "## Goal\n- Preserve context while continuing the task.",
            time: { start: 1, end: 2 },
          },
        },
      },
      state,
    );

    const duplicateLoading = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "compaction-part-1",
            sessionID: "session-1",
            messageID: "message-compaction-user-1",
            type: "compaction",
            auto: true,
            tail_start_id: "message-tail-1",
          },
        },
      },
      state,
    );

    const completed = translateOpenCodeEvent(
      {
        type: "session.compacted",
        properties: {
          sessionID: "session-1",
        },
      },
      state,
    );

    expect([...loading, ...summaryText, ...duplicateLoading, ...completed]).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "compaction",
          status: "loading",
          trigger: "auto",
        },
      },
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "compaction",
          status: "completed",
        },
      },
    ]);
  });

  it("emits compaction completed timeline items from session.compacted", () => {
    const state = createState();

    const events = translateOpenCodeEvent(
      {
        type: "session.compacted",
        properties: {
          sessionID: "session-1",
        },
      },
      state,
    );

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "compaction",
          status: "completed",
        },
      },
    ]);
  });

  it("emits reasoning from message.part.delta events", () => {
    const state = createState();

    const delta = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "msg-r1",
          partID: "rp-1",
          field: "reasoning",
          delta: "The user said hello.",
        },
      },
      state,
    );

    expect(delta).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "reasoning", text: "The user said hello." },
      },
    ]);
  });

  it("emits reasoning (not assistant_message) when delta field is 'text' for a known reasoning part", () => {
    const state = createState();

    // Part created as reasoning (message.part.updated fires before deltas)
    translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "rp-2",
            sessionID: "session-1",
            messageID: "msg-r2",
            type: "reasoning",
            time: { start: 1 },
          },
        },
      },
      state,
    );

    // Deltas arrive with field="text" (the field name on ReasoningPart)
    const delta1 = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "msg-r2",
          partID: "rp-2",
          field: "text",
          delta: "Thinking about this...",
        },
      },
      state,
    );

    // Completed reasoning part should be deduped
    const completed = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "rp-2",
            sessionID: "session-1",
            messageID: "msg-r2",
            type: "reasoning",
            text: "Thinking about this...",
            time: { start: 1, end: 2 },
          },
        },
      },
      state,
    );

    const allEvents = [...delta1, ...completed];

    expect(allEvents).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "reasoning", text: "Thinking about this..." },
      },
    ]);
  });

  it("deduplicates when message.part.delta is followed by completed message.part.updated", () => {
    const state = createState();

    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: { id: "msg-dd1", sessionID: "session-1", role: "assistant" },
        },
      },
      state,
    );

    // Stream via delta event
    const streamed = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "msg-dd1",
          partID: "part-dd1",
          field: "text",
          delta: "hello there",
        },
      },
      state,
    );

    // Completed part echoes the same text
    const completed = translateOpenCodeEvent(
      {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-dd1",
            sessionID: "session-1",
            messageID: "msg-dd1",
            type: "text",
            text: "hello there",
            time: { start: 1, end: 2 },
          },
        },
      },
      state,
    );

    const all = [...streamed, ...completed].filter(
      (e) => e.type === "timeline" && e.item.type === "assistant_message",
    );
    // Only the delta, not the completed echo
    expect(all).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "assistant_message", text: "hello there", messageId: "msg-dd1" },
      },
    ]);
  });

  it("ignores message.part.delta for wrong session", () => {
    const state = createState();

    const result = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "other-session",
          messageID: "msg-1",
          partID: "part-1",
          field: "text",
          delta: "should not appear",
        },
      },
      state,
    );

    expect(result).toEqual([]);
  });

  it("shows OpenCode user text parts unless OpenCode marks them synthetic", () => {
    const state = createState();
    const userTextPart = (messageId: string, text: string, synthetic: boolean) => {
      translateOpenCodeEvent(
        {
          type: "message.updated",
          properties: { info: { id: messageId, sessionID: "session-1", role: "user" } },
        },
        state,
      );
      return translateOpenCodeEvent(
        {
          type: "message.part.updated",
          properties: {
            part: {
              id: `part-${messageId}`,
              sessionID: "session-1",
              messageID: messageId,
              type: "text",
              text,
              synthetic,
            },
          },
        },
        state,
      );
    };

    expect(userTextPart("msg-continue", "Continue if you have next steps", true)).toEqual([]);
    expect(userTextPart("msg-user", "Plugin prompt", false)).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "user_message", text: "Plugin prompt", messageId: "msg-user" },
      },
    ]);
  });

  it("ignores message.part.delta for user messages", () => {
    const state = createState();

    // Register as user message
    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: { id: "msg-u1", sessionID: "session-1", role: "user" },
        },
      },
      state,
    );

    const result = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "msg-u1",
          partID: "part-u1",
          field: "text",
          delta: "user typing",
        },
      },
      state,
    );

    expect(result).toEqual([]);
  });

  it("emits turn_completed from session.status idle", () => {
    const state = createState();
    state.materializedParts.set("part-1", {
      messageId: "message-1",
      emittedText: "partial",
      closed: false,
    });
    state.partTypes.set("part-1", "text");

    const result = translateOpenCodeEvent(
      {
        type: "session.status",
        properties: {
          sessionID: "session-1",
          status: { type: "idle" },
        },
      },
      state,
    );

    expect(result).toEqual([
      {
        type: "turn_completed",
        provider: "opencode",
        usage: undefined,
      },
    ]);
    expect(state.materializedParts.size).toBe(1);
    expect(state.partTypes.size).toBe(0);
  });

  it("forwards session.status retry as a non-terminal timeline error item", () => {
    const state = createState();
    state.materializedParts.set("part-1", {
      messageId: "message-1",
      emittedText: "partial",
      closed: false,
    });
    state.partTypes.set("part-1", "text");

    const result = translateOpenCodeEvent(
      {
        type: "session.status",
        properties: {
          sessionID: "session-1",
          status: {
            type: "retry",
            attempt: 3,
            message: "Internal server error",
            next: Date.now() + 1000,
          },
        },
      },
      state,
    );

    expect(result).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: expect.objectContaining({
          type: "tool_call",
          name: "opencode_retry",
          status: "running",
          error: null,
          detail: {
            type: "plain_text",
            label: "Provider retry (attempt 3): Internal server error",
            icon: "sparkles",
          },
          metadata: { synthetic: true, source: "opencode_stream_retry" },
        }),
      },
    ]);
    // Streaming state must NOT be reset — the turn is still alive, opencode
    // will eventually either succeed or emit session.idle / session.error.
    expect(state.materializedParts.size).toBe(1);
    expect(state.partTypes.size).toBe(1);
  });

  it("updates one in-place retry status row across repeated retry attempts and settles on recovery or failure", () => {
    const state = createState();

    const attempt1 = translateOpenCodeEvent(
      {
        type: "session.status",
        properties: {
          sessionID: "session-1",
          status: { type: "retry", attempt: 1, message: "Network down", next: Date.now() + 1000 },
        },
      },
      state,
    );
    // Transient busy between retries must not open a second retry row.
    const busyBetween = translateOpenCodeEvent(
      {
        type: "session.status",
        properties: { sessionID: "session-1", status: { type: "busy" } },
      },
      state,
    );
    const attempt2 = translateOpenCodeEvent(
      {
        type: "session.status",
        properties: {
          sessionID: "session-1",
          status: { type: "retry", attempt: 2, message: "Still down", next: Date.now() + 2000 },
        },
      },
      state,
    );

    expect(busyBetween).toEqual([]);
    const item1 = attempt1[0]?.type === "timeline" ? attempt1[0].item : null;
    const item2 = attempt2[0]?.type === "timeline" ? attempt2[0].item : null;
    expect(item1?.type).toBe("tool_call");
    expect(item2?.type).toBe("tool_call");
    if (item1?.type !== "tool_call" || item2?.type !== "tool_call") return;
    expect(item2.callId).toBe(item1.callId);
    expect(item2.detail).toEqual({
      type: "plain_text",
      label: "Provider retry (attempt 2): Still down",
      icon: "sparkles",
    });

    // When assistant output resumes, the single retry row settles as Reconnected.
    translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: { id: "msg-1", sessionID: "session-1", role: "assistant" } as never,
        },
      },
      state,
    );
    const resumed = translateOpenCodeEvent(
      {
        type: "message.part.delta",
        properties: {
          sessionID: "session-1",
          messageID: "msg-1",
          partID: "part-1",
          field: "text",
          delta: "Back online",
        },
      },
      state,
    );
    expect(resumed).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "tool_call",
          callId: item1.callId,
          name: "opencode_retry",
          status: "completed",
          error: null,
          detail: { type: "plain_text", label: "Reconnected", icon: "sparkles" },
          metadata: { synthetic: true, source: "opencode_stream_retry" },
        },
      },
      {
        type: "timeline",
        provider: "opencode",
        item: { type: "assistant_message", text: "Back online", messageId: "msg-1" },
      },
    ]);

    // A later retry that ends in session.error settles as failed on its single row.
    const nextRetry = translateOpenCodeEvent(
      {
        type: "session.status",
        properties: {
          sessionID: "session-1",
          status: { type: "retry", attempt: 1, message: "Upstream 503", next: Date.now() + 1000 },
        },
      },
      state,
    );
    const nextItem = nextRetry[0]?.type === "timeline" ? nextRetry[0].item : null;
    expect(nextItem?.type).toBe("tool_call");
    if (nextItem?.type !== "tool_call") return;
    expect(nextItem.callId).not.toBe(item1.callId);

    const failed = translateOpenCodeEvent(
      {
        type: "session.error",
        properties: {
          sessionID: "session-1",
          error: { name: "APIError", data: { message: "Exhausted retries" } },
        },
      },
      state,
    );
    expect(failed[0]).toEqual({
      type: "timeline",
      provider: "opencode",
      item: {
        type: "tool_call",
        callId: nextItem.callId,
        name: "opencode_retry",
        status: "failed",
        error: '{"name":"APIError","data":{"message":"Exhausted retries"}}',
        detail: {
          type: "plain_text",
          label: "Provider retry (attempt 1): Upstream 503",
          icon: "sparkles",
        },
        metadata: { synthetic: true, source: "opencode_stream_retry" },
      },
    });
    expect(failed[1]).toEqual({
      type: "turn_failed",
      provider: "opencode",
      error: '{"name":"APIError","data":{"message":"Exhausted retries"}}',
    });
  });

  it("forwards retry without a message using just the attempt number", () => {
    const state = createState();

    const result = translateOpenCodeEvent(
      {
        type: "session.status",
        properties: {
          sessionID: "session-1",
          status: {
            type: "retry",
            attempt: 1,
            message: "",
            next: Date.now() + 1000,
          },
        },
      },
      state,
    );

    expect(result).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: expect.objectContaining({
          type: "tool_call",
          name: "opencode_retry",
          status: "running",
          error: null,
          detail: {
            type: "plain_text",
            label: "Provider retry (attempt 1)",
            icon: "sparkles",
          },
          metadata: { synthetic: true, source: "opencode_stream_retry" },
        }),
      },
    ]);
  });

  it("ignores transient session.status busy updates", () => {
    const state = createState();

    const busy = translateOpenCodeEvent(
      {
        type: "session.status",
        properties: {
          sessionID: "session-1",
          status: { type: "busy" },
        },
      },
      state,
    );

    expect(busy).toEqual([]);
  });

  it("emits structured assistant output when schema mode completes without text parts", () => {
    const state = createState();

    const first = translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: {
            id: "message-structured-1",
            sessionID: "session-1",
            role: "assistant",
            time: { created: 1, completed: 2 },
            structured: { summary: "hello" },
          },
        },
      },
      state,
    );

    const second = translateOpenCodeEvent(
      {
        type: "message.updated",
        properties: {
          info: {
            id: "message-structured-1",
            sessionID: "session-1",
            role: "assistant",
            time: { created: 1, completed: 2 },
            structured: { summary: "hello" },
          },
        },
      },
      state,
    );

    expect(first).toEqual([
      {
        type: "timeline",
        provider: "opencode",
        item: {
          type: "assistant_message",
          text: '{"summary":"hello"}',
          messageId: "message-structured-1",
        },
      },
    ]);
    expect(second).toEqual([]);
  });

  it("translates session.error with MessageAbortedError as turn_canceled, not turn_failed", () => {
    const state = createState();

    const events = translateOpenCodeEvent(
      {
        type: "session.error",
        properties: {
          sessionID: "session-1",
          error: {
            name: "MessageAbortedError",
            data: { message: "aborted" },
          },
        },
      },
      state,
    );

    expect(events).toEqual([
      { type: "turn_canceled", provider: "opencode", reason: "interrupted" },
    ]);
  });

  it("translates session.error with a real error as turn_failed", () => {
    const state = createState();

    const events = translateOpenCodeEvent(
      {
        type: "session.error",
        properties: {
          sessionID: "session-1",
          error: {
            name: "UnknownError",
            data: { message: "something broke" },
          },
        },
      },
      state,
    );

    expect(events).toEqual([
      {
        type: "turn_failed",
        provider: "opencode",
        error: '{"name":"UnknownError","data":{"message":"something broke"}}',
      },
    ]);
  });
});

describe("OpenCode v2 history reconciliation", () => {
  it("keeps client message identity on live echoes but omits it from history", async () => {
    const user: SessionMessageUser = {
      id: "native-message",
      type: "user",
      text: "hello",
      time: { created: 1 },
      metadata: { paseoClientMessageId: "client-message" },
    };
    expect(await collectTimelineSnapshot(new V2Timeline(), [user])).toMatchObject([
      { item: { clientMessageId: "client-message", messageId: "native-message" } },
    ]);
    expect(await collectTimelineSnapshot(new V2Timeline(false), [user])).toMatchObject([
      { item: { type: "user_message", messageId: "native-message" } },
    ]);
    const [event] = await collectTimelineSnapshot(new V2Timeline(false), [user]);
    expect(event && "item" in event && event.item).not.toHaveProperty("clientMessageId");
  });
  function assistant(text: string): SessionMessageAssistant {
    return {
      id: "message",
      type: "assistant",
      agent: "build",
      model: { id: "model", providerID: "provider" },
      time: { created: 1 },
      content: [{ type: "text", text }],
    };
  }
  it("emits only the missing suffix after reconnect, even if an intermediate snapshot lags", async () => {
    const timeline = new V2Timeline();
    const text = (messages: Awaited<ReturnType<typeof collectTimelineSnapshot>>) =>
      messages.flatMap((event) =>
        event.type === "timeline" && event.item.type === "assistant_message"
          ? [event.item.text]
          : [],
      );
    expect(text(await collectTimelineSnapshot(timeline, [assistant("hello")]))).toEqual(["hello"]);
    expect(await collectTimelineSnapshot(timeline, [assistant("hel")])).toEqual([]);
    expect(text(await collectTimelineSnapshot(timeline, [assistant("hello world")]))).toEqual([
      " world",
    ]);
    expect(await collectTimelineSnapshot(timeline, [assistant("hello world")])).toEqual([]);
  });
  it("keeps reasoning separate from assistant output", async () => {
    const timeline = new V2Timeline();
    const message = assistant("answer");
    message.content.unshift({ type: "reasoning", text: "thinking" });
    expect(
      (await collectTimelineSnapshot(timeline, [message])).map((event) =>
        event.type === "timeline" ? event.item : null,
      ),
    ).toEqual([
      { type: "reasoning", text: "thinking" },
      { type: "assistant_message", text: "answer", messageId: "message" },
    ]);
  });
  it("emits tool state transitions once and keeps their call identity", async () => {
    const timeline = new V2Timeline();
    const message = assistant("");
    message.content = [
      {
        type: "tool",
        id: "call",
        name: "bash",
        time: { created: 1 },
        state: { status: "running", input: { command: "pwd" }, metadata: {} },
      },
    ];
    expect(await collectTimelineSnapshot(timeline, [message])).toMatchObject([
      { item: { type: "tool_call", callId: "call", status: "running" } },
    ]);
    message.content = [
      {
        type: "tool",
        id: "call",
        name: "bash",
        time: { created: 1, completed: 2 },
        state: {
          status: "completed",
          input: { command: "pwd" },
          content: [{ type: "text", text: "/workspace" }],
        },
      },
    ];
    expect(await collectTimelineSnapshot(timeline, [message])).toMatchObject([
      { item: { type: "tool_call", callId: "call", status: "completed" } },
    ]);
    expect(await collectTimelineSnapshot(timeline, [message])).toEqual([]);
  });
});
