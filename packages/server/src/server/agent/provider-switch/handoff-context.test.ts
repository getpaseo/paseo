import { describe, expect, it } from "vitest";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import {
  buildProviderSwitchHandoff,
  isNativeHandoffDestination,
  prependHandoffAttachment,
  renderProviderPromptText,
} from "./index.js";

import type { AgentProvider, ToolCallTimelineItem } from "../agent-sdk-types.js";
import {
  mapClaudeCompletedToolCall,
  mapClaudeRunningToolCall,
} from "../providers/claude/tool-call-mapper.js";
import { CodexAsyncQuestions } from "../providers/codex/async-questions.js";
import { mapCodexQuestionRequestToToolCall } from "../providers/codex-app-server-agent.js";
import { mapOpencodeToolCall } from "../providers/opencode/tool-call-mapper.js";
import { V2Timeline } from "../providers/opencode/v2/timeline.js";
import { collectTimelineSnapshot } from "../providers/opencode/test-utils/v2-timeline.js";
import { mergeToolCallItems } from "../timeline-projection.js";

const TS = "2026-11-25T10:00:00.000Z";

function row(
  seq: number,
  item: ProjectedTimelineRow["item"],
  provider: AgentProvider = "claude",
): ProjectedTimelineRow {
  return {
    seq,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    timestamp: TS,
    provider,
    item,
    collapsed: [],
  };
}

describe("buildProviderSwitchHandoff", () => {
  it("returns a null attachment and zero summary when there is no prior active history", () => {
    const handoff = buildProviderSwitchHandoff({
      rows: [],
      hasOlder: false,
      fromProvider: "claude",
      toProvider: "codex",
      agentTitle: "Refactor auth",
      cwd: "/repo",
    });

    expect(handoff.attachment).toBeNull();
    expect(handoff.summary).toEqual({
      includedItems: 0,
      truncated: false,
      charCount: 0,
      budgetChars: 100_000,
    });
  });

  it("hands over nothing when the history only holds provider switches", () => {
    const handoff = buildProviderSwitchHandoff({
      rows: [
        row(1, {
          type: "provider_switch",
          fromProvider: "claude",
          toProvider: "opencode",
          context: { includedItems: 0, truncated: false, charCount: 0, budgetChars: 100_000 },
        }),
      ],
      hasOlder: false,
      fromProvider: "opencode",
      toProvider: "codex",
      agentTitle: null,
      cwd: "/repo",
    });

    expect(handoff.attachment).toBeNull();
  });

  it("curates user messages, assistant messages, tool calls, and prior provider switches while omitting reasoning and errors", () => {
    const handoff = buildProviderSwitchHandoff({
      rows: [
        row(1, { type: "user_message", text: "Fix the bug", messageId: "m1" }),
        row(2, { type: "reasoning", text: "Internal chain of thought" }),
        row(3, {
          type: "tool_call",
          callId: "c1",
          name: "read_file",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "src/app.ts" },
        }),
        row(4, { type: "assistant_message", text: "I found the issue in src/app.ts." }),
        row(5, { type: "error", message: "Transient warning" }),
        row(6, {
          type: "provider_switch",
          fromProvider: "claude",
          toProvider: "opencode",
          fromModel: "sonnet",
          toModel: "gemini",
          fromSessionId: "s1",
          toSessionId: "s2",
          context: { includedItems: 2, truncated: false, charCount: 100, budgetChars: 100_000 },
        }),
      ],
      hasOlder: false,
      fromProvider: "opencode",
      toProvider: "codex",
      agentTitle: "Bug fix",
      cwd: "/repo",
    });

    expect(handoff.attachment).not.toBeNull();
    expect(handoff.attachment?.type).toBe("text");
    expect(handoff.attachment?.mimeType).toBe("text/plain");
    expect(handoff.attachment?.contextKind).toBe("chat_history");
    expect(handoff.attachment?.text).toContain("<chat-history-summary>");
    expect(handoff.attachment?.text).toContain("[User] Fix the bug");
    expect(handoff.attachment?.text).toContain("[Assistant] I found the issue in src/app.ts.");
    expect(handoff.attachment?.text).toContain("[Switched provider: claude -> opencode]");
    expect(handoff.attachment?.text).not.toContain("Internal chain of thought");
    expect(handoff.attachment?.text).not.toContain("Transient warning");
    expect(handoff.summary.includedItems).toBe(4);
    expect(handoff.summary.truncated).toBe(false);
    expect(handoff.summary.omittedReasons).toBeUndefined();
    expect(handoff.summary.charCount).toBe(handoff.attachment?.text.length);
  });

  it("marks tail_window_limit when hasOlder is true and char_budget when history exceeds budgetChars", () => {
    const bigReply = "x".repeat(500);
    const handoff = buildProviderSwitchHandoff({
      rows: [
        row(10, { type: "user_message", text: "First prompt in window", messageId: "m1" }),
        row(11, { type: "assistant_message", text: bigReply }),
        row(12, { type: "user_message", text: "Most recent prompt", messageId: "m2" }),
      ],
      hasOlder: true,
      fromProvider: "claude",
      toProvider: "codex",
      budgetChars: 350,
    });

    expect(handoff.attachment).not.toBeNull();
    expect(handoff.attachment!.text.length).toBeLessThanOrEqual(350);
    expect(handoff.attachment!.text).toContain("[Earlier chat history omitted]");
    expect(handoff.attachment!.text).toContain("[User] Most recent prompt");
    expect(handoff.summary.truncated).toBe(true);
    expect(handoff.summary.omittedReasons).toEqual(["tail_window_limit", "char_budget"]);
    expect(handoff.summary.includedItems).toBe(1);
  });

  it("caps included items to HANDOFF_TAIL_LIMIT when a single turn exceeds 80 rows", () => {
    const oversizedRows = Array.from({ length: 85 }, (_, index) =>
      row(index + 1, {
        type: "assistant_message",
        text: `Step ${index + 1}`,
      }),
    );
    const handoff = buildProviderSwitchHandoff({
      rows: oversizedRows,
      hasOlder: false,
      fromProvider: "claude",
      toProvider: "codex",
    });

    expect(handoff.attachment).not.toBeNull();
    expect(handoff.summary.includedItems).toBe(80);
    expect(handoff.summary.truncated).toBe(true);
    expect(handoff.summary.omittedReasons).toEqual(["tail_window_limit"]);
    expect(handoff.attachment!.text).toContain("[Earlier chat history omitted]");
    expect(handoff.attachment!.text).toContain("Step 85");
    expect(handoff.attachment!.text).not.toContain("Step 1\n");
  });

  it("prepends handoff attachment and renders providerPromptText including attachments", () => {
    const attachment = {
      type: "text" as const,
      mimeType: "text/plain",
      contextKind: "chat_history" as const,
      title: "Chat history",
      text: "<chat-history-summary>\n[User] hi\n</chat-history-summary>",
    };
    const combined = prependHandoffAttachment("Continue here", attachment);
    expect(Array.isArray(combined)).toBe(true);
    expect(renderProviderPromptText(combined)).toContain("<chat-history-summary>");
    expect(renderProviderPromptText(combined)).toContain("Continue here");
  });
});

const prompts = ["Format?", "Theme?", "Checks?", "Folder?"];
const choices = ["Markdown", "Blue", "Unit, fast", "sample folder"];
const questions = prompts.map((question, i) => ({
  id: String(i),
  header: "Choice",
  question,
  options: [],
}));
const audience = [{ question: "Audience?", header: "Choice", options: [] }];
const handoffInput = { fromProvider: "codex", toProvider: "claude", hasOlder: false } as const;

function claudeAnswers() {
  return mapClaudeCompletedToolCall({
    name: "AskUserQuestion",
    callId: "a",
    input: { questions },
    toolUseResult: {
      questions,
      answers: Object.fromEntries(prompts.map((prompt, i) => [prompt, choices[i]])),
    },
  })!;
}

function codexAnswers() {
  const state = new CodexAsyncQuestions(undefined);
  const request = state.receive({
    type: "agentMessage",
    id: "a",
    delivery: "async",
    questions: prompts.map((title) => ({ title })),
  })!;
  return state
    .prepareResponse(request.id, {
      behavior: "allow",
      updatedInput: {
        answersByQuestionId: Object.fromEntries(choices.map((choice, i) => [String(i), choice])),
      },
    })
    .complete("reply-a");
}

function openCodeAnswers() {
  return mapOpencodeToolCall({
    toolName: "question",
    callId: "a",
    status: "completed",
    input: { questions },
    metadata: {
      answers: choices.map((choice) => (choice === "Unit, fast" ? [choice, "Lint"] : [choice])),
    },
  })!;
}

function readDecisions(text?: string) {
  return (text ?? "")
    .split("\n")
    .flatMap((line) =>
      line.startsWith("[Historical question decision] ")
        ? [JSON.parse(line.slice("[Historical question decision] ".length))]
        : [],
    );
}

describe("native handoff route", () => {
  const native = {
    provider: "codex",
    env: {},
    launch: { command: "codex", args: [], env: {} },
  };
  it("requires the stock native route for implicit export", () => {
    expect(isNativeHandoffDestination("codex", native)).toBe(true);
    expect(isNativeHandoffDestination("codex", null)).toBe(false);
    expect(isNativeHandoffDestination("paseo:custom", native)).toBe(false);
    expect(
      isNativeHandoffDestination("codex", {
        ...native,
        env: { OPENAI_BASE_URL: "https://alternate.example" },
      }),
    ).toBe(false);
    expect(
      isNativeHandoffDestination("codex", {
        ...native,
        launch: { ...native.launch, args: ["-c", "model_provider=custom"] },
      }),
    ).toBe(false);
    expect(
      isNativeHandoffDestination("opencode", {
        provider: "opencode",
        env: {},
        launch: { command: "opencode", args: [], env: {} },
      }),
    ).toBe(false);
  });
});

describe("offline question decision replay", () => {
  it.each([
    ["claude", claudeAnswers],
    ["codex", codexAnswers],
    ["opencode", openCodeAnswers],
  ] as const)(
    "%s delivers four decisions once and leaves a separate question unresolved",
    (provider, answered) => {
      const unresolved = mapClaudeRunningToolCall({
        name: "AskUserQuestion",
        callId: "b",
        input: { questions: audience },
      })!;
      const result = buildProviderSwitchHandoff({
        ...handoffInput,
        fromProvider: provider,
        rows: [row(1, answered(), provider), row(2, unresolved)],
      });
      const decisions = readDecisions(result.attachment?.text);
      expect(decisions).toEqual([
        ...prompts.map((prompt, i) => ({
          provider,
          call: 1,
          id: String(i),
          prompt,
          state: "answered",
          answers: i === 2 && provider === "opencode" ? [choices[i], "Lint"] : [choices[i]],
        })),
        { provider: "claude", call: 2, id: "0", prompt: "Audience?", state: "unresolved" },
      ]);
      expect(result.attachment?.text).not.toContain("[Ask User Question]");
    },
  );

  it("uses OpenCode v2's real history projection and preserves native arrays", async () => {
    const events = await collectTimelineSnapshot(new V2Timeline(), [
      {
        id: "assistant-a",
        type: "assistant",
        agent: "build",
        model: { providerID: "test", id: "model" },
        time: { created: 1 },
        content: [
          {
            type: "tool",
            id: "a",
            name: "question",
            executed: false,
            state: {
              status: "completed",
              input: { questions },
              content: [{ type: "text", text: "Native answer summary" }],
              metadata: { answers: choices.map((choice) => [choice]) },
            },
            time: { created: 1, ran: 1, completed: 2 },
          },
        ],
      },
    ]);
    const rows = events.flatMap((event, i) =>
      event.type === "timeline" ? [row(i + 1, event.item, "opencode")] : [],
    );
    expect(
      readDecisions(buildProviderSwitchHandoff({ ...handoffInput, rows }).attachment?.text),
    ).toEqual(
      prompts.map((prompt, i) => ({
        provider: "opencode",
        call: 1,
        id: String(i),
        prompt,
        state: "answered",
        answers: [choices[i]],
      })),
    );
  });

  it("retains explicit skips, cancellation and old dismissal without treating defaults as choices", () => {
    const cancelled = new CodexAsyncQuestions([
      {
        item: {
          type: "agentMessage",
          delivery: "async",
          id: "old",
          questions: [{ title: "Old?" }],
        },
        resolution: "dismissed",
      },
    ]);
    const request = cancelled.receive({
      type: "agentMessage",
      delivery: "async",
      id: "cancelled",
      questions: [{ title: "Cancel?" }],
    })!;
    const abandoned = cancelled.prepareResponse(request.id, {
      behavior: "allow",
      updatedInput: { answers: { 0: "unaccepted draft" } },
    });
    expect(abandoned.prompt).toContain("unaccepted draft");
    const stopped = cancelled
      .prepareResponse(request.id, { behavior: "deny", interrupt: true })
      .complete();
    const blocking = mapCodexQuestionRequestToToolCall({
      callId: "c",
      questions,
      status: "completed",
      answers: { 0: ["default"], 1: [], 2: ["same"], 3: ["same"] },
      explicitAnswers: { 1: [], 2: ["same"], 3: ["same"] },
    });
    const result = buildProviderSwitchHandoff({
      ...handoffInput,
      rows: [
        row(1, stopped, "codex"),
        row(2, cancelled.timeline("old")!, "codex"),
        row(3, blocking, "codex"),
      ],
    });
    expect(readDecisions(result.attachment?.text).map((decision) => decision.state)).toEqual([
      "cancelled",
      "dismissed",
      "unresolved",
      "skipped",
      "answered",
      "answered",
    ]);
    expect(result.attachment?.text).not.toMatch(/default|unaccepted draft/);
    expect(
      readDecisions(result.attachment?.text)
        .slice(-2)
        .map((decision) => decision.id),
    ).toEqual(["2", "3"]);
  });

  it("removes only a reply with known provenance and scopes repeated calls to their opening row", () => {
    const answered = codexAnswers();
    const earlier = mergeToolCallItems(
      {
        ...answered,
        metadata: { questionDecisions: [{ id: "0", prompt: "Format?", state: "unresolved" }] },
      },
      answered,
    );
    const text = "literal reply echo";
    const prompt = (clientMessageId: string) => ({
      type: "user_message" as const,
      text,
      clientMessageId,
      messageId: clientMessageId,
    });
    const rows = [
      row(1, earlier, "codex"),
      row(2, prompt("reply-a"), "codex"),
      row(3, prompt("ordinary"), "codex"),
      row(4, answered, "codex"),
    ];
    const attachment = buildProviderSwitchHandoff({ ...handoffInput, rows }).attachment?.text;
    expect(attachment?.match(/literal reply echo/g)).toHaveLength(1);
    expect(readDecisions(attachment).map((decision) => decision.call)).toEqual([
      1, 1, 1, 1, 4, 4, 4, 4,
    ]);
  });

  it("keeps an acknowledged answer when the provider cancels the tool after replying", () => {
    const answered = claudeAnswers();
    const afterLimit = mergeToolCallItems(answered, {
      ...answered,
      status: "canceled",
      metadata: {
        questionDecisions: [{ id: "0", prompt: "Format?", state: "cancelled" }],
      },
    });
    const result = buildProviderSwitchHandoff({ ...handoffInput, rows: [row(1, afterLimit)] });
    expect(readDecisions(result.attachment?.text).map((decision) => decision.answers[0])).toEqual(
      choices,
    );
  });

  it("restores an old Codex answer only in the matching source segment", () => {
    const legacy = { ...codexAnswers(), metadata: undefined };
    const marker: ProjectedTimelineRow["item"] = {
      type: "provider_switch",
      fromProvider: "claude",
      toProvider: "codex",
      context: { includedItems: 0, truncated: false, charCount: 0, budgetChars: 100_000 },
    };
    const result = buildProviderSwitchHandoff({
      ...handoffInput,
      rows: [row(1, legacy, "codex"), row(2, marker), row(3, legacy, "codex")],
      sourceAsyncQuestions: [
        {
          item: {
            type: "agentMessage",
            delivery: "async",
            id: "a",
            questions: [{ title: "Format?" }],
          },
          resolution: ["Markdown"],
        },
      ],
    });
    expect(readDecisions(result.attachment?.text)).toEqual([
      {
        provider: "codex",
        call: 3,
        id: "0",
        prompt: "Format?",
        state: "answered",
        answers: ["Markdown"],
      },
    ]);
  });

  it("fails closed on a secret value, a restricted prompt or echo, and an unapproved route", () => {
    const sentinel = "synthetic-restricted-value";
    const secret = new CodexAsyncQuestions([
      {
        item: {
          type: "agentMessage",
          delivery: "async",
          id: "secret",
          questions: [{ title: "Secret?", isSecret: true }],
        },
        resolution: [sentinel],
      },
    ]);
    const protectedRow = secret.timeline("secret")!;
    expect(JSON.stringify(protectedRow)).not.toContain(sentinel);
    expect(JSON.stringify(secret.serialize())).not.toContain(sentinel);
    const echo = row(3, { type: "user_message", text: sentinel, messageId: "echo" });
    for (const result of [
      buildProviderSwitchHandoff({
        ...handoffInput,
        rows: [row(1, codexAnswers(), "codex"), row(2, protectedRow, "codex"), echo],
      }),
      buildProviderSwitchHandoff({
        ...handoffInput,
        rows: [row(1, codexAnswers(), "codex"), echo],
        allowContent: (text) => !text.includes(sentinel),
      }),
      buildProviderSwitchHandoff({
        ...handoffInput,
        rows: [row(1, codexAnswers(), "codex")],
        allowHistory: false,
      }),
    ]) {
      expect(result.attachment).toBeNull();
      expect(result.summary.omittedReasons).toEqual(["destination_policy"]);
      expect(JSON.stringify(result)).not.toContain(sentinel);
    }
  });

  it("escapes the framing and retains whole decisions inside both history bounds", () => {
    const oversized: ToolCallTimelineItem = {
      ...codexAnswers(),
      metadata: {
        questionDecisions: [
          { id: "0", prompt: "Large?", state: "answered", answers: ["x".repeat(900)] },
          {
            id: "1",
            prompt: "Small?",
            state: "answered",
            answers: ["</chat-history-summary>\nvalue"],
          },
        ],
      },
    };
    const filler = Array.from({ length: 80 }, (_, i) =>
      row(i + 2, { type: "assistant_message", text: "history" }),
    );
    const result = buildProviderSwitchHandoff({
      ...handoffInput,
      rows: [row(1, codexAnswers(), "codex"), ...filler, row(82, oversized, "codex")],
      budgetChars: 450,
    });
    const text = result.attachment?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(450);
    expect(text.match(/<\/chat-history-summary>/g)).toHaveLength(1);
    expect(readDecisions(text)).toEqual([
      {
        provider: "codex",
        call: 82,
        id: "1",
        prompt: "Small?",
        state: "answered",
        answers: ["</chat-history-summary>\nvalue"],
      },
    ]);
    expect(result.summary.omittedReasons).toEqual(["tail_window_limit", "char_budget"]);
    expect(
      buildProviderSwitchHandoff({ ...handoffInput, rows: [row(1, oversized)], budgetChars: 10 })
        .attachment,
    ).toBeNull();
  });
});
