import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { runPluginClientBundle, type PluginClientRuntime } from "@/plugins/evaluate";
import { transformTimelineItem, type TimelineItemTransform } from "@/plugins/timeline/model";
import type { InstalledPlugin } from "@/plugins/types";
import {
  applyStreamEvent,
  getStreamItemMessageId,
  hydrateStreamState,
  type StreamItem,
  type ToolCallItem,
  type UserMessageItem,
} from "@/types/stream";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { buildAgentStreamRenderModel } from "./model";
import { layoutStream } from "./layout";
import { createStreamPresentation } from "./presentation";
import { createReadingAnchor } from "./reading-anchor";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import { continuesTurn } from "./turn-membership";

const runtime = {
  paseo: {},
  async rpc() {},
  openSettings() {},
  openSurface() {},
  openPanel() {},
  addHeaderButton() {
    return { update() {}, remove() {} };
  },
  addComposerPill() {
    return { update() {}, remove() {} };
  },
} as unknown as PluginClientRuntime;

function installProbe(
  itemType: "user_message" | "assistant_message" | "tool_call" | "reasoning",
  condition = "true",
  cards = 1,
): InstalledPlugin {
  const clientBundle = `(function() {
    return { default: function(client) {
      client.addTimelineTransformer({
        id: "probe",
        query: { itemType: ${JSON.stringify(itemType)} },
        transform: function({ item, phase }) {
          if (!(${condition})) return undefined;
          return {
            items: Array.from({ length: ${cards} }, () => ({
              type: "plugin",
              kind: "probe",
              version: 1,
              data: item.type === "tool_call"
                ? { callId: item.callId, name: item.name, status: item.status,
                    detail: item.detail, ...(item.metadata ? { metadata: item.metadata } : {}), error: item.error, phase: phase }
                : { text: item.text, phase: phase }
            }))
          };
        }
      });
      return function() {};
    } };
  })`;
  const evaluated = runPluginClientBundle(
    { serverId: "test-host", pluginId: "probe-plugin" },
    clientBundle,
    runtime,
  );
  return {
    ...evaluated,
    serverId: "host-1",
    clientBundle,
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
  };
}

function installedTransform(plugin: InstalledPlugin): TimelineItemTransform {
  return (input) => transformTimelineItem({ ...input, plugins: [plugin] });
}

function toolCall(callId: string, name: string): ToolCallItem {
  return {
    kind: "tool_call",
    id: `tool-${callId}`,
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId,
        name,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { callId }, output: { callId } },
      },
    },
  };
}

function pluginData(items: StreamItem[]): unknown[] {
  return items.flatMap((item) => (item.kind === "plugin" ? [item.data] : []));
}

const presentationOptions = {
  display: "collapseToolCalls" as const,
  expandedTurnHostIds: new Set<string>(),
  isTurnActive: true,
};

function streamHarness(transform?: TimelineItemTransform) {
  let state: { tail: StreamItem[]; head: StreamItem[] } = { tail: [], head: [] };
  const present = createStreamPresentation();
  return {
    send(event: AgentStreamEventPayload) {
      state = applyStreamEvent({ ...state, event, timestamp: new Date(1000) });
      return this.render();
    },
    render(nextTransform = transform) {
      return present({ ...presentationOptions, ...state, transform: nextTransform });
    },
    source: () => state,
  };
}

function assistant(text: string, messageId = "message-1"): AgentStreamEventPayload {
  return {
    type: "timeline",
    provider: "claude",
    item: { type: "assistant_message", messageId, text },
  };
}

function rows(result: { tail: StreamItem[]; head: StreamItem[] }): StreamItem[] {
  return [...result.tail, ...result.head];
}

describe("whole-message Markdown presentation", () => {
  it("keeps paragraphs, fences and quotes in one progressively updated row", () => {
    const present = createStreamPresentation();
    const text = "First paragraph.\n\nSecond paragraph.\n\n```ts\nconst n = 1;\n```\n\n> Quote";
    for (const length of [10, 30, text.length]) {
      const source = hydrateStreamState([
        { event: assistant(text.slice(0, length)), timestamp: new Date(1000) },
      ]);
      const result = present({
        ...presentationOptions,
        tail: [],
        head: source,
        transform: undefined,
      });
      expect(rows(result)).toEqual(source);
    }
  });
});

describe("stream presentation through installed plugins", () => {
  it.each([
    { name: "grouped native tools", transform: undefined, arrivals: [3000] },
    {
      name: "plugin tool rows",
      transform: installedTransform(installProbe("tool_call")),
      arrivals: [2000, 3000],
    },
  ])("retains the latest lifecycle boundary through $name", ({ transform, arrivals }) => {
    const read = {
      type: "tool_call",
      name: "Read",
      error: null,
      detail: { type: "read", filePath: "/tmp/read.txt" },
    } as const;
    const source = hydrateStreamState([
      {
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "user_message", text: "Read both", messageId: "user" },
        },
        timestamp: new Date(0),
      },
      { event: assistant("Reading", "assistant"), timestamp: new Date(1000) },
      {
        event: {
          type: "timeline",
          provider: "claude",
          item: { ...read, callId: "first", status: "running" },
        },
        timestamp: new Date(2000),
      },
      {
        event: {
          type: "timeline",
          provider: "claude",
          item: { ...read, callId: "second", status: "running" },
        },
        timestamp: new Date(3000),
      },
      {
        event: {
          type: "timeline",
          provider: "claude",
          item: { ...read, callId: "second", status: "completed" },
        },
        timestamp: new Date(30000),
      },
      {
        event: {
          type: "timeline",
          provider: "claude",
          item: { ...read, callId: "first", status: "canceled" },
        },
        timestamp: new Date(60000),
      },
    ]);
    const presented = createStreamPresentation()({
      ...presentationOptions,
      tail: source,
      head: [],
      transform,
      isTurnActive: false,
    });
    const model = buildAgentStreamRenderModel({
      tail: presented.tail,
      head: presented.head,
      isTurnActive: false,
      activeTurnStartedAt: null,
      platform: "web",
      isMobileBreakpoint: false,
    });
    expect(model.turnTiming.byItemId.get("assistant")).toEqual({
      completedAt: new Date(60000),
      durationMs: 60000,
    });
    expect(
      presented.tail
        .filter((item) => item.kind === "tool_call" || item.kind === "plugin")
        .map((item) => item.timestamp.getTime()),
    ).toEqual(arrivals);
  });

  it("offers every source tool call to an installed transformer in Overview mode", () => {
    const calls = [toolCall("call-1", "bash"), toolCall("call-2", "read")];
    const rendered = createStreamPresentation()({
      ...presentationOptions,
      tail: calls,
      head: [],
      transform: installedTransform(installProbe("tool_call")),
    });
    expect(pluginData([...rendered.tail, ...rendered.head])).toMatchObject([
      { callId: "call-1", name: "bash", phase: "complete" },
      { callId: "call-2", name: "read", phase: "complete" },
    ]);
  });

  it.each([
    { type: "turn_completed", provider: "claude" },
    { type: "turn_canceled", provider: "claude", reason: "test cancellation" },
    { type: "turn_failed", provider: "claude", error: "test failure" },
  ] satisfies AgentStreamEventPayload[])(
    "streams accumulated assistant text with one identity through $type",
    (completion) => {
      const harness = streamHarness(installedTransform(installProbe("assistant_message")));
      const first = rows(harness.send(assistant("Header")));
      const fullText = "Header\n\n\n# Body\n\n```ts\nconst x = 1;\n\nconst y = 2;\n```\n";
      const live = rows(harness.send(assistant(fullText.slice("Header".length))));
      const completed = rows(harness.send(completion));

      expect(pluginData(first)).toEqual([{ text: "Header", phase: "streaming" }]);
      expect(pluginData(live)).toEqual([{ text: fullText, phase: "streaming" }]);
      expect(pluginData(completed)).toEqual([{ text: fullText, phase: "complete" }]);
      expect(live.map((item) => item.id)).toEqual(first.map((item) => item.id));
      expect(completed.map((item) => item.id)).toEqual(first.map((item) => item.id));
      expect(rows(harness.source())).toMatchObject([{ kind: "assistant_message", text: fullText }]);
    },
  );

  it("addresses a prompt a plugin replaced by the prompt's own id", () => {
    const harness = streamHarness(installedTransform(installProbe("user_message")));
    const rendered = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: { type: "user_message", messageId: "prompt-1", text: "Earlier prompt" },
      }),
    );
    const source = rows(harness.source());

    expect(source).toMatchObject([{ kind: "user_message", id: "prompt-1" }]);
    expect(rendered).toMatchObject([
      { kind: "plugin", source: { id: "prompt-1" }, pluginItemId: "prompt-1/0" },
    ]);
    // The chat outline jumps to the source id; the row it lands on is the plugin's.
    expect(rendered.map(getStreamItemMessageId)).toEqual(["prompt-1"]);
  });

  it("finishes one message before streaming a different message ID", () => {
    const harness = streamHarness(installedTransform(installProbe("assistant_message")));
    harness.send(assistant("First\n\nBody", "first"));
    const result = harness.send(assistant("Second", "second"));
    expect(pluginData(rows(result))).toEqual([
      { text: "First\n\nBody", phase: "complete" },
      { text: "Second", phase: "streaming" },
    ]);
    expect(new Set(rows(result).map((item) => item.id)).size).toBe(2);
  });

  it("lets a plugin claim the accumulated message after earlier text used native Markdown", () => {
    const harness = streamHarness();
    harness.send(assistant("Header\n\nBody"));
    const transform = installedTransform(
      installProbe("assistant_message", 'item.text.includes("Body")'),
    );
    expect(pluginData(rows(harness.render(transform)))).toEqual([
      { text: "Header\n\nBody", phase: "streaming" },
    ]);
    expect(rows(harness.render(transform))).toHaveLength(1);
    expect(rows(harness.render()).map((item) => item.kind)).toEqual(["assistant_message"]);
  });

  it("retains the complete message when streaming finishes", () => {
    const harness = streamHarness();
    harness.send(assistant("Intro\n\n![Image](image.png)"));
    const last = harness.send(assistant("\n\nAfter\n- item"));
    const completed = harness.send({ type: "turn_completed", provider: "claude" });
    expect(last.tail).toEqual([]);
    expect(last.head).toMatchObject([{ text: "Intro\n\n![Image](image.png)\n\nAfter\n- item" }]);
    expect(completed.tail).toEqual(last.head);
    expect(completed.head).toEqual([]);
  });

  it("keeps blank lines inside an open native code fence", () => {
    const harness = streamHarness();
    harness.send(assistant("Intro\n\n```ts\nconst a = 1;"));
    const result = harness.send(assistant("\n\nconst b = 2;"));
    expect(result.tail).toEqual([]);
    expect(result.head).toMatchObject([{ text: "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;" }]);
  });

  // Codex streams a line break and the next line's indent as their own chunks.
  it("keeps a line break when a chunk ends in the next line's indent", () => {
    const harness = streamHarness();
    harness.send(assistant("```mermaid\nflowchart TD\n    A[Start] --> B[Review]\n"));
    harness.send(assistant("   "));
    const result = harness.send(assistant(" B --> C[Finish]\n```"));
    expect(result.head).toMatchObject([
      { text: "```mermaid\nflowchart TD\n    A[Start] --> B[Review]\n    B --> C[Finish]\n```" },
    ]);
  });

  // One rendering path: a fetched message is the same block group as a streamed one,
  // which is what lets find, scroll-to-message and history reveal address it by id.
  // A link reference definition stays with the paragraph that uses it, so the split
  // never leaves an empty row behind and the reference still resolves.
  it("preserves source identity through history and the live head", () => {
    const source = hydrateStreamState([
      {
        event: assistant("[Link][docs]\n\n[docs]: https://example.com\n\nClosing paragraph."),
        timestamp: new Date(1000),
      },
    ]);
    const present = (placement: "tail" | "head") =>
      rows(
        createStreamPresentation()({
          ...presentationOptions,
          tail: placement === "tail" ? source : [],
          head: placement === "head" ? source : [],
          transform: undefined,
        }),
      );
    expect(present("tail")).toEqual(source);
    const blocks = (items: StreamItem[]) =>
      items.map((item) => [item.id, item.kind === "assistant_message" ? item.text : null]);
    expect(blocks(present("head"))).toEqual(blocks(present("tail")));
  });

  // Rows are addressed by id from outside presentation, so the same text has to land on
  // the same ids whether the reader watched it arrive or opened the chat afterwards.
  it("gives a streamed message the same id as its hydrated text", () => {
    const text = "Intro paragraph.\n\n# Heading\n\n- first\n- second\n\nClosing paragraph.";
    const harness = streamHarness();
    for (let end = 8; end < text.length; end += 8) {
      harness.send(assistant(text.slice(end - 8, end)));
    }
    harness.send(assistant(text.slice(text.length - (text.length % 8 || 8))));
    const streamed = rows(harness.send({ type: "turn_completed", provider: "claude" }));
    const hydrated = rows(
      createStreamPresentation()({
        ...presentationOptions,
        tail: hydrateStreamState([{ event: assistant(text), timestamp: new Date(1000) }]),
        head: [],
        transform: undefined,
      }),
    );
    expect(streamed.map((item) => item.id)).toEqual(hydrated.map((item) => item.id));
    expect(streamed.map((item) => item.kind === "assistant_message" && item.text)).toEqual(
      hydrated.map((item) => item.kind === "assistant_message" && item.text),
    );
  });

  it("uses the canonical source that replaced the streamed message", () => {
    const harness = streamHarness();
    harness.send(assistant("Streamed answer"));
    const streamed = rows(harness.render());
    expect(streamed[0]).not.toHaveProperty("timelineCursor");
    const source = harness.source();
    const live = source.head[0];
    if (live?.kind !== "assistant_message") throw new Error("Expected a live assistant message");
    const canonical = { ...live, timelineCursor: { epoch: "epoch-1", seq: 42, anchorSeq: 42 } };
    const present = createStreamPresentation();
    present({ ...presentationOptions, tail: [], head: [live], transform: undefined });
    const repointed = rows(
      present({ ...presentationOptions, tail: [], head: [canonical], transform: undefined }),
    );
    expect(repointed).toMatchObject([
      {
        id: streamed[0]!.id,
        text: "Streamed answer",
        timelineCursor: { epoch: "epoch-1", seq: 42, anchorSeq: 42 },
      },
    ]);
  });

  it("keeps a single-paragraph message a one-block group", () => {
    const source = hydrateStreamState([
      { event: assistant("Only one paragraph."), timestamp: new Date(1000) },
    ]);
    const messageId = source[0]!.id;
    const result = createStreamPresentation()({
      ...presentationOptions,
      tail: source,
      head: [],
      transform: undefined,
    });
    expect(result.tail).toEqual(source);
    expect(result.tail[0]!.id).toBe(messageId);
  });

  it("continues to stream inline reasoning with a stable plugin row", () => {
    const harness = streamHarness(installedTransform(installProbe("reasoning")));
    const first = harness.send({
      type: "timeline",
      provider: "claude",
      item: { type: "reasoning", text: "First" },
    });
    const second = harness.send({
      type: "timeline",
      provider: "claude",
      item: { type: "reasoning", text: "\n\nSecond" },
    });
    const done = harness.send({ type: "turn_completed", provider: "claude" });
    expect(pluginData(rows(second))).toEqual([{ text: "First\n\nSecond", phase: "streaming" }]);
    expect(pluginData(rows(done))).toEqual([{ text: "First\n\nSecond", phase: "complete" }]);
    expect(rows(first)[0]?.id).toBe(rows(done)[0]?.id);
  });

  it("groups only unclaimed tools and passes unchanged tool details to the callback", () => {
    const calls = [
      toolCall("call-1", "read"),
      toolCall("call-2", "read"),
      toolCall("call-3", "bash"),
    ];
    const result = createStreamPresentation()({
      ...presentationOptions,
      isTurnActive: false,
      tail: calls,
      head: [],
      transform: installedTransform(installProbe("tool_call", 'item.name === "bash"')),
    });
    expect(result.groupsByHostId.get(result.tail[0]!.id)?.run.calls).toEqual(calls.slice(0, 2));
    expect(pluginData(rows(result))).toEqual([
      {
        callId: "call-3",
        name: "bash",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { callId: "call-3" }, output: { callId: "call-3" } },
        phase: "complete",
      },
    ]);
  });

  it.each([
    { status: "completed", error: null },
    { status: "failed", error: { message: "Command failed" } },
    { status: "canceled", error: null },
  ] as const)("keeps a tool card's identity and full payload through $status", (completion) => {
    const harness = streamHarness(installedTransform(installProbe("tool_call")));
    const source = {
      type: "tool_call" as const,
      callId: "call-1",
      name: "bash",
      detail: { type: "shell" as const, command: "pwd", cwd: "/repo" },
      metadata: { sequence: 1 },
    };
    const running = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: {
          ...source,
          status: "running",
          error: null,
        },
      }),
    );
    const terminalItem = { ...source, ...completion };
    const terminal = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: {
          ...terminalItem,
        },
      }),
    );
    expect(pluginData(running)).toMatchObject([
      { callId: "call-1", status: "running", phase: "streaming" },
    ]);
    expect(pluginData(terminal)).toEqual([
      {
        callId: source.callId,
        name: source.name,
        detail: source.detail,
        metadata: source.metadata,
        phase: "complete",
        status: completion.status,
        error: terminalItem.error,
      },
    ]);
    expect(terminal.map((item) => item.id)).toEqual(running.map((item) => item.id));
  });

  it("offers one complete live source assistant message to an installed transformer", () => {
    const sourceText =
      '[IMPORTANT: User invoked the "diagnose" skill; follow its instructions. Full skill below.]\n\n# Diagnose\n\nFind the root cause.';
    const event = {
      type: "timeline" as const,
      provider: "opencode" as const,
      item: { type: "assistant_message" as const, messageId: "message-1", text: sourceText },
    };
    const timestamp = new Date("2026-01-01T00:00:00.000Z");
    const transform = installedTransform(installProbe("assistant_message"));
    const present = createStreamPresentation();

    const fetched = hydrateStreamState([{ event, timestamp }]);
    const history = present({ ...presentationOptions, tail: fetched, head: [], transform });
    expect(pluginData(history.tail)).toEqual([{ text: sourceText, phase: "complete" }]);

    const stream = applyStreamEvent({
      tail: [],
      head: [],
      event,
      timestamp,
    });

    const rendered = present({ ...presentationOptions, ...stream, transform });
    expect(pluginData([...rendered.tail, ...rendered.head])).toEqual([
      { text: sourceText, phase: "streaming" },
    ]);
  });
});

function createTimestamp(seed: number): Date {
  return new Date(`2026-01-01T00:00:${seed.toString().padStart(2, "0")}.000Z`);
}

function userMessage(id: string, seed: number): UserMessageItem {
  return {
    kind: "user_message",
    id,
    text: id,
    timestamp: createTimestamp(seed),
  };
}

function assistantMessage(
  id: string,
  seed: number,
): Extract<StreamItem, { kind: "assistant_message" }> {
  return {
    kind: "assistant_message",
    id,
    text: id,
    timestamp: createTimestamp(seed),
  };
}

describe("timeline presentation", () => {
  const present = createStreamPresentation();
  function projectTimelineItems(items: StreamItem[], transform?: TimelineItemTransform) {
    return present({ ...presentationOptions, tail: items, head: [], transform }).tail;
  }
  const envelope =
    "<spoken-input>\nPlease fix the voice chat.\n</spoken-input>\n<instruction>This message was spoken by the user. Respond using the speak tool only, not normal messages, because the user may not be looking at the chat.</instruction>";

  it.each(["live", "history"])(
    "shows only spoken words from a %s user message without mutating its source",
    (source) => {
      const item: UserMessageItem = Object.freeze({
        ...userMessage(source, 1),
        text: envelope,
        messageId: "provider-message",
        clientMessageId: "client-message",
        turnId: "turn-1",
        timelineCursor: { epoch: "epoch", seq: 12, anchorSeq: 12 },
      });
      const presentMessage = () =>
        present({
          ...presentationOptions,
          tail: source === "history" ? [item] : [],
          head: source === "live" ? [item] : [],
          transform: undefined,
        });
      const projected = rows(presentMessage());
      expect(projected).toEqual([{ ...item, text: "Please fix the voice chat." }]);
      const model = buildAgentStreamRenderModel({
        tail: source === "history" ? projected : [],
        head: source === "live" ? projected : [],
        isTurnActive: source === "live",
        activeTurnStartedAt: item.timestamp,
        platform: "native",
        isMobileBreakpoint: true,
      });
      const rendered = [...model.history, ...model.segments.liveHead];
      expect(rendered).toContainEqual({ ...item, text: "Please fix the voice chat." });
      expect(item.text).toBe(envelope);
      expect(rows(presentMessage())[0]).toBe(projected[0]);
    },
  );

  it("supports older envelopes and preserves multiline spoken content", () => {
    const item = {
      ...userMessage("legacy", 1),
      text: "<spoken-input>\nFirst line.\nSecond line with <example>XML</example>.\n</spoken-input>",
    };
    expect(projectTimelineItems([item])).toEqual([
      { ...item, text: "First line.\nSecond line with <example>XML</example>." },
    ]);
  });

  it("leaves ordinary messages, assistant examples and incomplete wrappers unchanged", () => {
    const items: StreamItem[] = [
      userMessage("ordinary", 1),
      { ...assistantMessage("example", 2), text: envelope },
      { ...userMessage("incomplete", 3), text: "<spoken-input>unfinished" },
      { ...userMessage("quoted", 4), text: "Explain this example: " + envelope },
      {
        ...userMessage("xml", 5),
        text: "<spoken-input>Example</spoken-input><instruction>Explain this XML.</instruction>",
      },
    ];
    expect(projectTimelineItems(items)).toEqual(items);
    expect(projectTimelineItems(items)[0]).toBe(items[0]);
  });

  it("keeps plugin transforms on the original source and respects replacements", () => {
    const source: StreamItem = { ...userMessage("spoken", 1), text: envelope };
    const inputs: string[] = [];
    const transformed = projectTimelineItems([source], ({ item, sourceId }) => {
      if (item.type === "user_message") inputs.push(item.text);
      return [
        {
          type: "plugin",
          pluginId: "test",
          id: sourceId,
          kind: "voice",
          version: 1,
          data: { text: "Custom voice row" },
        },
      ];
    });
    expect(inputs).toEqual([envelope]);
    expect(transformed).toMatchObject([{ kind: "plugin", data: { text: "Custom voice row" } }]);
    expect(projectTimelineItems([source], () => undefined)).toEqual([
      { ...source, text: "Please fix the voice chat." },
    ]);
    expect(projectTimelineItems([source], () => [])).toEqual([]);
  });
});

it.each([
  { ids: "absent", trigger: "user_message", cards: 1 },
  { ids: "distinct", trigger: "user_message", cards: 1 },
  { ids: "absent", trigger: "tool_call", cards: 1 },
  { ids: "distinct", trigger: "tool_call", cards: 1 },
  { ids: "absent", trigger: "user_message", cards: 2 },
  { ids: "distinct", trigger: "user_message", cards: 2 },
  { ids: "shared", trigger: "user_message", cards: 2 },
  { ids: "shared", trigger: "tool_call", cards: 1 },
  { ids: "shared", trigger: "tool_call", cards: 2 },
] as const)(
  "keeps replies visible and folds work with a replaced $trigger prompt (turn IDs: $ids, cards: $cards)",
  ({ ids, trigger, cards }) => {
    const firstTurn = [
      userMessage("first-prompt", 1),
      toolCall("first-work", "Bash"),
      assistantMessage("first-reply", 3),
    ];
    const message = {
      ...toolCall("second-prompt", "agent_message"),
      timestamp: createTimestamp(4),
    };
    if (message.payload.source !== "agent") throw new Error("Expected agent tool");
    message.payload.data.agentMessage = {
      event: "message",
      sender: { id: "sender" },
      text: "second-prompt",
    };
    const secondPrompt = trigger === "tool_call" ? message : userMessage("second-prompt", 4);
    const secondTurn = [
      secondPrompt,
      toolCall("second-work", "Bash"),
      assistantMessage("second-reply", 6),
    ];
    const tail =
      ids !== "absent"
        ? [
            ...firstTurn.map((item) => ({ ...item, turnId: "first" })),
            ...secondTurn.map((item) => ({
              ...item,
              turnId: ids === "shared" ? "first" : "second",
            })),
          ]
        : [...firstTurn, ...secondTurn];
    const present = createStreamPresentation();
    const input = {
      ...presentationOptions,
      tail,
      head: [],
      display: "collapseTurns" as const,
      isTurnActive: false,
    };
    const firstHostIdByMode = {
      distinct: "turn:first",
      shared: "turn:first:first-reply",
      absent: "first-reply",
    } as const;
    const secondHostIdByMode = {
      distinct: "turn:second",
      shared: "turn:first",
      absent: "second-reply",
    } as const;
    const firstHostId = firstHostIdByMode[ids];
    const secondHostId = secondHostIdByMode[ids];
    const original = present({ ...input, transform: undefined });
    expect(original.tail).toMatchObject([
      { id: "first-prompt" },
      { kind: "turn_summary", hostId: firstHostId },
      { id: "first-reply" },
      { id: secondPrompt.id },
      { kind: "turn_summary", hostId: secondHostId },
      { id: "second-reply" },
    ]);

    const transformed = present({
      ...input,
      transform: installedTransform(
        installProbe(
          trigger,
          trigger === "tool_call"
            ? 'item.name === "agent_message"'
            : 'item.text === "second-prompt"',
          cards,
        ),
      ),
    });
    const promptCards = transformed.tail.filter((item) => item.kind === "plugin");
    expect(promptCards).toHaveLength(cards);
    expect(transformed.tail).toMatchObject([
      { id: "first-prompt" },
      { kind: "turn_summary", hostId: firstHostId },
      { id: "first-reply" },
      ...promptCards.map(() => ({ kind: "plugin", source: { id: secondPrompt.id } })),
      { kind: "turn_summary", hostId: secondHostId },
      { id: "second-reply" },
    ]);
    const starts = promptCards.filter(
      (card, index) => !continuesTurn(promptCards[index - 1] ?? transformed.tail[2]!, card),
    );
    expect(starts).toEqual([promptCards[0]]);
  },
);

it("folds work before a plugin-rendered reply and leaves the reply visible", () => {
  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Calculate", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "$$x^2$$", timestamp },
  ];
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: installedTransform(installProbe("assistant_message", "phase === 'complete'")),
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: false,
  });
  expect(result.tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:reply",
    JSON.stringify(["probe-plugin", "reply", "reply/0"]),
  ]);
  expect(pluginData(result.tail)).toEqual([{ text: "$$x^2$$", phase: "complete" }]);
});

it("keeps streaming replies native, then folds work without losing manual expansion", () => {
  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  const work: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Calculate", timestamp },
    toolCall("one", "Bash"),
  ];
  const reply: StreamItem = {
    kind: "assistant_message",
    id: "reply",
    text: "$$x^2$$",
    timestamp,
  };
  const input = {
    ...presentationOptions,
    transform: installedTransform(installProbe("assistant_message", "phase === 'complete'")),
    display: "collapseTurns" as const,
  };
  const present = createStreamPresentation();
  const live = present({ ...input, tail: work, head: [reply], isTurnActive: true });
  expect(rows(live).map((item) => item.id)).toEqual(["prompt", "tool-one", "reply"]);
  expect(live.turns.nestedItemIds.size).toBe(0);
  expect(live.turns.liveTurn).toEqual({ segmentKey: "prompt", callIds: ["tool-one"] });

  const completed = { ...input, tail: [...work, reply], head: [], isTurnActive: false };
  expect(present(completed).tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:reply",
    JSON.stringify(["probe-plugin", "reply", "reply/0"]),
  ]);
  const expandedTurnHostIds = new Set(["reply"]);
  const opened = present({ ...completed, expandedTurnHostIds });
  expect(opened.tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:reply",
    "tool-one",
    JSON.stringify(["probe-plugin", "reply", "reply/0"]),
  ]);
  expect(opened.turns.nestedItemIds.has(JSON.stringify(["probe-plugin", "reply", "reply/0"]))).toBe(
    false,
  );
  expect(present({ ...completed, expandedTurnHostIds }).tail).toEqual(opened.tail);
  expect(present(completed).tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:reply",
    JSON.stringify(["probe-plugin", "reply", "reply/0"]),
  ]);
});

it.each(["full", "collapseToolCalls"] as const)(
  "leaves plugin replies and individual work visible in %s",
  (display) => {
    const timestamp = new Date("2026-01-01T00:00:00.000Z");
    const tail: StreamItem[] = [
      { kind: "user_message", id: "prompt", text: "Calculate", timestamp },
      toolCall("one", "Bash"),
      { kind: "assistant_message", id: "reply", text: "$$x^2$$", timestamp },
    ];
    const result = createStreamPresentation()({
      ...presentationOptions,
      transform: installedTransform(installProbe("assistant_message")),
      tail,
      head: [],
      display,
      isTurnActive: false,
    });
    expect(result.tail.map((item) => item.id)).toEqual([
      "prompt",
      "tool-one",
      JSON.stringify(["probe-plugin", "reply", "reply/0"]),
    ]);
    expect(result.turns.summaryRowsByHostId.size).toBe(0);
  },
);

it("opening a turn reveals individual calls rather than another tool group", () => {
  const present = createStreamPresentation();
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    toolCall("two", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  const result = present({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: false,
    expandedTurnHostIds: new Set(["reply"]),
  });
  expect(result.tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:reply",
    "tool-one",
    "tool-two",
    "reply",
  ]);
  expect(result.groupsByHostId.size).toBe(0);
  expect(result.readingRowReplacements.get("tool-two")).toBeUndefined();
});

it.each(["collapseToolCalls", "collapseTurns"] as const)(
  "preserves the reader when a prepend extends a group in %s",
  (display) => {
    const present = createStreamPresentation();
    const anchor = createReadingAnchor();
    const calls = [toolCall("one", "Bash"), toolCall("two", "Bash")];
    const input = {
      ...presentationOptions,
      transform: undefined,
      display,
      head: [],
      isTurnActive: false,
    };
    const partial = present({ ...input, tail: calls.slice(1) });
    anchor.reconcile(0, [{ id: partial.tail[0]!.id, top: 48, height: 200 }]);
    const completed = present({ ...input, tail: calls });
    const groupId = completed.tail[0]!.id;
    expect(anchor.getRowId(completed.readingRowReplacements)).toBe(groupId);
    expect(
      anchor.reconcile(
        0,
        [{ id: groupId, top: 448, height: 200 }],
        false,
        completed.readingRowReplacements,
      ),
    ).toBe(400);
    expect(anchor.getRowId()).toBe(groupId);
    const timestamp = new Date();
    const folded = present({
      ...input,
      display: "collapseTurns",
      tail: [
        { kind: "user_message", id: "prompt", text: "Work", timestamp },
        ...calls,
        { kind: "assistant_message", id: "reply", text: "Done", timestamp },
      ],
    });
    // Both the original partial group and its replacement resolve directly to the turn's host.
    expect(folded.readingRowReplacements.get(calls[1]!.id)).toBe("prompt");
    expect(anchor.getRowId(folded.readingRowReplacements)).toBe("prompt");
    const opened = present({ ...input, tail: calls, display: "full" });
    expect(opened.readingRowReplacements.get(calls[1]!.id)).toBeUndefined();
  },
);

it("presents received agent messages as attributed bubbles with the original turn identity", () => {
  const call = toolCall("received", "agent_message");
  if (call.payload.source !== "agent") throw new Error("Expected agent tool");
  call.turnId = "turn";
  call.payload.data.agentMessage = {
    event: "message",
    sender: { id: "sender", title: "Reviewer" },
    text: "Ready",
  };
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail: [call],
    head: [],
  });
  expect(result.tail[0]).toMatchObject({
    kind: "user_message",
    id: call.id,
    turnId: "turn",
    text: "Ready",
    sender: { id: "sender", title: "Reviewer" },
  });
});

it("presents a finished notification as a compact tool call, not a received message", () => {
  const call = toolCall("notice", "agent_finished");
  if (call.payload.source !== "agent") throw new Error("Expected agent tool");
  call.payload.data.detail = {
    type: "plain_text",
    label: "Child",
    text: "Agent child (Child) finished.",
    icon: "bot",
  };
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail: [call],
    head: [],
  });
  expect(result.tail).toEqual([call]);
});

// COMPAT(agentNotificationMetadata): rows from daemons that sent notification metadata.
it("presents a legacy notification as the plain tool call current daemons send", () => {
  const call = toolCall("legacy", "agent_message");
  if (call.payload.source !== "agent") throw new Error("Expected agent tool");
  call.turnId = "turn";
  call.payload.data.detail = { type: "plain_text", text: "Done", icon: "bot" };
  call.payload.data.agentMessage = {
    event: "finished",
    sender: { id: "child", title: "Child" },
    text: "Done",
  };
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail: [call],
    head: [],
  });
  expect(result.tail).toHaveLength(1);
  const [presented] = result.tail;
  if (presented?.kind !== "tool_call" || presented.payload.source !== "agent")
    throw new Error("Expected agent tool");
  expect(presented).toMatchObject({ id: call.id, turnId: "turn" });
  expect(presented.payload.data).toEqual({
    provider: "codex",
    callId: "legacy",
    name: "agent_finished",
    status: "completed",
    error: null,
    detail: { type: "plain_text", label: "Child", text: "Done", icon: "bot" },
  });
});

it("does not reopen the previous turn while a new run waits for its first row", () => {
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  for (const item of tail) item.turnId = "completed";
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: true,
    activeTurnId: "new",
  });
  expect(result.tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:turn:completed",
    "reply",
  ]);
});

// A sent prompt counts as activity before the daemon opens its turn, so the only known turn is
// the completed one; it must stay folded until the new turn's rows arrive.
it("keeps the previous turn folded while a sent prompt waits for its turn to open", () => {
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  for (const item of tail) item.turnId = "completed";
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: true,
    activeTurnId: null,
  });
  expect(result.tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:turn:completed",
    "reply",
  ]);
});

it.each([
  { name: "idle", isTurnActive: false, activeTurnId: null },
  { name: "another turn", isTurnActive: true, activeTurnId: "new" },
])("seals a grouped thought on a directory update to $name", ({ isTurnActive, activeTurnId }) => {
  const metrics = [{ label: "Steps", value: "1" }];
  const call = {
    ...toolCall("read", "read"),
    turnId: "old",
    timelineCursor: { epoch: "e", anchorSeq: 1, seq: 1 },
  };
  const thought: StreamItem = {
    kind: "thought",
    id: "after",
    turnId: "old",
    text: "done",
    status: "loading",
    timestamp: new Date(9000),
    timelineCursor: { epoch: "e", anchorSeq: 2, seq: 2 },
    turnMetrics: metrics,
  };
  const present = createStreamPresentation();
  const open = {
    ...presentationOptions,
    tail: [call],
    head: [thought],
    transform: undefined,
    activeTurnId: "old",
  };
  present(open);
  const closed = present({ ...open, isTurnActive, activeTurnId });
  expect(closed.tail).toMatchObject([
    {
      id: call.id,
      status: "ready",
      timestamp: thought.timestamp,
      timelineCursor: { anchorSeq: 1, seq: 2 },
      turnMetrics: metrics,
    },
  ]);
  expect(closed.head).toEqual([]);
});

it("settles a recovered thought on approval or idle without a new timeline row", () => {
  const present = createStreamPresentation();
  const head: StreamItem[] = [
    {
      kind: "thought",
      id: "thought",
      text: "Thinking",
      status: "loading",
      timestamp: new Date(1),
      turnId: "active",
      timelineCursor: { epoch: "e", anchorSeq: 1, seq: 2 },
    },
  ];
  const open = {
    ...presentationOptions,
    display: "full" as const,
    transform: undefined,
    tail: [],
    head,
    activeTurnId: "active",
  };
  expect(present(open).head).toMatchObject([{ status: "loading" }]);
  expect(present({ ...open, hasPendingPermission: true }).head).toMatchObject([
    { status: "ready" },
  ]);
  expect(present(open).head).toMatchObject([{ status: "loading" }]);
  expect(present({ ...open, isTurnActive: false, activeTurnId: null }).head).toMatchObject([
    { status: "ready" },
  ]);
  const transform = installedTransform(installProbe("reasoning"));
  expect(pluginData(present({ ...open, transform }).head)).toEqual([
    { text: "Thinking", phase: "streaming" },
  ]);
  expect(pluginData(present({ ...open, transform, isTurnActive: false }).head)).toEqual([
    { text: "Thinking", phase: "complete" },
  ]);
  const cached = { ...open, transform, tail: head, head: [] };
  expect(pluginData(present(cached).tail)).toEqual([{ text: "Thinking", phase: "streaming" }]);
  expect(pluginData(present({ ...cached, isTurnActive: false }).tail)).toEqual([
    { text: "Thinking", phase: "complete" },
  ]);
  const followUp: StreamItem = {
    kind: "user_message",
    id: "next",
    text: "next",
    timestamp: new Date(2),
  };
  const submitted = present({ ...cached, activeTurnId: null, tail: [...head, followUp] });
  expect(pluginData(submitted.tail)).toEqual([{ text: "Thinking", phase: "complete" }]);
  expect(head).toMatchObject([{ status: "loading" }]);
  const settled: StreamItem[] = [
    {
      kind: "thought",
      id: "past",
      text: "done",
      timestamp: new Date(1),
      status: "ready",
      turnId: "active",
    },
  ];
  expect(present({ ...open, tail: settled, head: [] }).tail).toMatchObject([{ status: "ready" }]);
});

it("groups reasoning with tools unless Expand thinking is enabled, including setting changes", () => {
  const present = createStreamPresentation();
  const timestamp = new Date();
  const thought: StreamItem = {
    kind: "thought",
    id: "thought",
    text: "Consider this",
    status: "ready",
    timestamp,
  };
  const tail: StreamItem[] = [toolCall("one", "Bash"), thought, toolCall("two", "Bash")];
  for (const item of tail) item.turnId = "run";
  const input = {
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseToolCalls" as const,
    isTurnActive: false,
  };
  const grouped = present({ ...input, autoExpandReasoning: false });
  expect(grouped.tail).toHaveLength(1);
  expect(grouped.groupsByHostId.get("tool-one")?.run.calls).toEqual(tail);
  const separate = present({ ...input, autoExpandReasoning: true });
  expect(separate.tail.map((item) => item.id)).toEqual(["tool-one", "thought", "tool-two"]);
  expect(separate.groupsByHostId.has("thought")).toBe(false);
  const next = { ...thought, id: "next", turnId: "next-run" };
  const bounded = present({ ...input, tail: [...tail, next], autoExpandReasoning: false });
  expect(bounded.tail.map((item) => item.id)).toEqual(["tool-one", "next"]);
});

it.each([false, true])(
  "reveals raw reasoning when opening a turn (Expand thinking %s)",
  (autoExpandReasoning) => {
    const timestamp = new Date();
    const tail: StreamItem[] = [
      { kind: "user_message", id: "prompt", text: "Work", timestamp },
      { kind: "thought", id: "thought", text: "Consider this", status: "ready", timestamp },
      toolCall("one", "Bash"),
      { kind: "assistant_message", id: "reply", text: "Done", timestamp },
    ];
    const input = {
      ...presentationOptions,
      transform: undefined,
      tail,
      head: [],
      display: "collapseTurns" as const,
      isTurnActive: false,
      autoExpandReasoning,
    };
    const present = createStreamPresentation();
    const closed = present(input);
    expect(closed.tail.some((item) => item.id === "thought")).toBe(false);
    const opened = present({ ...input, expandedTurnHostIds: new Set(["reply"]) });
    expect(opened.tail.map((item) => item.id)).toEqual([
      "prompt",
      "turn-summary:reply",
      "thought",
      "tool-one",
      "reply",
    ]);
    expect(opened.turns.nestedItemIds.has("thought")).toBe(true);
    expect(opened.groupsByHostId.size).toBe(0);
  },
);

it("folds a completed turn whose plugin replaces every tool and reasoning row", () => {
  const present = createStreamPresentation();
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    { kind: "thought", id: "reasoning", text: "Plan", status: "ready", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  const toolPlugin = installedTransform(installProbe("tool_call"));
  const reasoningPlugin = installedTransform(installProbe("reasoning"));
  const input = {
    ...presentationOptions,
    tail,
    head: [],
    display: "collapseTurns" as const,
    isTurnActive: false,
  };
  const transform: TimelineItemTransform = (item) =>
    toolPlugin(item)?.flatMap((card) => [card, { ...card, id: `${card.id}/detail` }]) ??
    reasoningPlugin(item);
  const control = present({ ...input, transform: undefined });
  expect(control.tail.map((item) => item.kind)).toEqual([
    "user_message",
    "turn_summary",
    "assistant_message",
  ]);
  const closed = present({ ...input, transform });
  expect(closed.tail.map((item) => item.kind)).toEqual(control.tail.map((item) => item.kind));
  expect(closed.turns.summaryRowsByHostId.get("reply")?.tools).toEqual(
    control.turns.summaryRowsByHostId.get("reply")?.tools,
  );
  const opened = present({ ...input, transform, expandedTurnHostIds: new Set(["reply"]) });
  expect(opened.tail.map((item) => item.kind)).toEqual([
    "user_message",
    "turn_summary",
    "plugin",
    "plugin",
    "plugin",
    "assistant_message",
  ]);
});

it("keeps one visual-turn footer and copies all kept visible replies in collapsed turns", () => {
  const present = createStreamPresentation();
  const strategy = resolveStreamRenderStrategy({ platform: "web", isMobileBreakpoint: false });
  const t0 = new Date("2026-01-01T00:00:00.000Z");
  const atSec = (s: number) => new Date(t0.getTime() + s * 1000);

  const report =
    "## Workflow Audit\n\n" +
    "Verified every workflow template and runtime blocker across the hub. ".repeat(10);
  const addendum =
    "*(Settlement notification arrived — matches the summary reported above; waiting on your call.)*";

  const heartbeat = toolCall("hb-1", "heartbeat");
  heartbeat.timestamp = atSec(0);
  const workTool = toolCall("work-1", "Bash");
  workTool.timestamp = atSec(5);
  const agentFinished = toolCall("af-1", "agent_finished");
  agentFinished.timestamp = atSec(10);
  const tail: StreamItem[] = [
    heartbeat,
    workTool,
    {
      kind: "assistant_message",
      id: "narration",
      messageId: "narration",
      text: "Checking the child status now.",
      timestamp: atSec(8),
    },
    toolCall("work-2", "Bash"),
    agentFinished,
    {
      kind: "assistant_message",
      id: "step-64",
      messageId: "step-64",
      text: report,
      timestamp: atSec(45),
    },
    {
      kind: "assistant_message",
      id: "step-66",
      messageId: "step-66",
      text: addendum,
      timestamp: atSec(52),
    },
  ];
  for (const item of tail) item.turnId = "acp:run-1";

  const presented = present({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: false,
  });

  expect(presented.tail.map((item) => item.id)).toEqual([
    "tool-hb-1",
    "turn-summary:turn:acp:run-1",
    "tool-af-1",
    "step-64",
    "step-66",
  ]);

  const model = buildAgentStreamRenderModel({
    isTurnActive: false,
    activeTurnStartedAt: null,
    tail: presented.tail,
    head: presented.head,
    platform: "web",
    isMobileBreakpoint: false,
    historyStart: 0,
  });
  const layout = layoutStream({
    strategy,
    isTurnActive: false,
    history: model.history,
    liveHead: model.segments.liveHead,
    timingByItemId: model.turnTiming.byItemId,
  });

  // One visual turn -> one footer on the latest reply, zero intermediate footers.
  expect(layout.history.filter((entry) => entry.completedFooter !== null)).toEqual([]);
  expect(layout.auxiliaryTurnFooter?.itemId).toBe("step-66");

  // Copy walks the mounted visual turn and includes both kept replies without folded narration.
  const copied = strategy.collectAssistantResponseContent(
    layout.auxiliaryTurnFooter!.items,
    layout.auxiliaryTurnFooter!.startIndex,
  );
  expect(copied).toBe(`${report}\n\n${addendum}`);

  // When an interleaved agent_finished splits one assistant messageId, both fragments stay
  // visible and Copy preserves the full message instead of starting at the trailing fragment.
  const splitTail: StreamItem[] = [
    { kind: "user_message", id: "u-split", text: "Run audit", timestamp: atSec(0) },
    toolCall("split-shell", "Bash"),
    {
      kind: "assistant_message",
      id: "m1",
      messageId: "m1",
      text: "The audit chec",
      timestamp: atSec(2),
    },
    toolCall("split-af", "agent_finished"),
    {
      kind: "assistant_message",
      id: "m1:segment:2",
      messageId: "m1",
      text: "ks passed.",
      timestamp: atSec(3),
    },
  ];
  for (const item of splitTail) item.turnId = "acp:split-1";

  const presentedSplit = present({
    ...presentationOptions,
    transform: undefined,
    tail: splitTail,
    head: [],
    display: "collapseTurns",
    isTurnActive: false,
  });
  expect(presentedSplit.tail.map((item) => item.id)).toEqual([
    "u-split",
    "turn-summary:turn:acp:split-1",
    "m1",
    "tool-split-af",
    "m1:segment:2",
  ]);
  const splitCopied = strategy.collectAssistantResponseContent(
    presentedSplit.tail,
    presentedSplit.tail.length - 1,
  );
  expect(splitCopied).toBe("The audit chec\n\nks passed.");
});
