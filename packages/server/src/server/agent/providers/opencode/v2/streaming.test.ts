import { collectTimelineSnapshot } from "../test-utils/v2-timeline.js";
import { V2Timeline } from "./timeline.js";
import type { SessionMessageAssistant } from "@opencode/client";
import { describe, expect, test } from "vitest";
import { OpenCodeV2AgentClient } from "./agent.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { isolatePaseoHome } from "../../../../../test-utils/isolated-paseo-home.js";

isolatePaseoHome();

function collectAssistantText(session: {
  subscribe: (cb: (e: AgentStreamEvent) => void) => () => void;
}) {
  const chunks: string[] = [];
  session.subscribe((event) => {
    if (event.type === "timeline" && event.item.type === "assistant_message")
      chunks.push(event.item.text);
  });
  return chunks;
}

function assistant(content: SessionMessageAssistant["content"]): SessionMessageAssistant {
  return {
    id: "answer",
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "model" },
    time: { created: 2 },
    content,
  };
}

describe("OpenCode v2 token streaming", () => {
  test("emits text and reasoning deltas as they arrive", async () => {
    const harness = new V2Harness();
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    const text = collectAssistantText(session);
    const reasoning: string[] = [];
    session.subscribe((event) => {
      if (event.type === "timeline" && event.item.type === "reasoning")
        reasoning.push(event.item.text);
    });
    try {
      harness.push({
        id: "rs",
        created: 2,
        type: "session.reasoning.started",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0 },
      });
      harness.push({
        id: "r1",
        created: 3,
        type: "session.reasoning.delta",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0, delta: "think" },
      });
      harness.push({
        id: "ts",
        created: 2,
        type: "session.text.started",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0 },
      });
      harness.push({
        id: "t1",
        created: 4,
        type: "session.text.delta",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0, delta: "Hel" },
      });
      harness.push({
        id: "t2",
        created: 5,
        type: "session.text.delta",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0, delta: "lo" },
      });
      await expect.poll(() => text).toEqual(["Hel", "lo"]);
      expect(reasoning).toEqual(["think"]);
    } finally {
      await session.close();
    }
  });

  test("deduplicates snapshots before and after deltas using per-type ordinals", async () => {
    const timeline = new V2Timeline();
    const text = { assistantMessageID: "answer", type: "text", ordinal: 0 } as const;
    const reasoning = { ...text, type: "reasoning" } as const;
    timeline.startPart(text);
    timeline.startPart(reasoning);
    expect(timeline.delta({ ...text, delta: "Hel" })).toMatchObject({ item: { text: "Hel" } });
    expect(timeline.delta({ ...reasoning, delta: "think" })).toMatchObject({
      item: { text: "think" },
    });
    const snapshot = assistant([
      {
        type: "reasoning",
        text: "think",
        state: { reasoningField: "reasoning_content" },
        time: { created: 2, completed: 2 },
      },
      { type: "text", text: "Hello" },
    ]);
    expect(await collectTimelineSnapshot(timeline, [snapshot])).toMatchObject([
      { item: { text: "lo" } },
    ]);
    expect(timeline.delta({ ...text, delta: "lo" })).toBeNull();
    expect(await collectTimelineSnapshot(timeline, [snapshot])).toEqual([]);
    expect(timeline.delta({ ...text, delta: "!" })).toMatchObject({ item: { text: "!" } });
    expect(await collectTimelineSnapshot(timeline, [snapshot])).toEqual([]);
  });

  test("recovers missed fragments from snapshots after reconnect", async () => {
    const timeline = new V2Timeline();
    const part = { assistantMessageID: "answer", type: "text", ordinal: 0 } as const;
    timeline.startPart(part);
    expect(timeline.delta({ ...part, delta: "Hel" })).toMatchObject({ item: { text: "Hel" } });
    timeline.resetStreams();
    expect(timeline.delta({ ...part, delta: "!" })).toBeNull();
    expect(
      await collectTimelineSnapshot(timeline, [assistant([{ type: "text", text: "Hello!" }])]),
    ).toMatchObject([{ item: { text: "lo!" } }]);
    expect(
      await collectTimelineSnapshot(timeline, [assistant([{ type: "text", text: "Hello!" }])]),
    ).toEqual([]);
  });

  test("withholds streamed prose during a structured-output turn", async () => {
    const harness = new V2Harness();
    harness.autoComplete = false;
    const settle = () => harness.finishExecution();
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    const text = collectAssistantText(session);
    const reasoning: string[] = [];
    session.subscribe((event) => {
      if (event.type === "timeline" && event.item.type === "reasoning")
        reasoning.push(event.item.text);
    });
    const failures: AgentStreamEvent[] = [];
    session.subscribe((event) => {
      if (event.type === "turn_failed") failures.push(event);
    });
    try {
      await session.startTurn("answer", {
        outputSchema: { type: "object", properties: { answer: { type: "integer" } } },
      });
      await expect.poll(() => harness.prompts).toEqual(["answer"]);
      harness.push({
        id: "ts",
        created: 2,
        type: "session.text.started",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0 },
      });
      harness.push({
        id: "t1",
        created: 3,
        type: "session.text.delta",
        data: {
          sessionID: "session",
          assistantMessageID: "answer",
          ordinal: 0,
          delta: "ignore me",
        },
      });
      // A following reasoning delta is still delivered, so its arrival proves
      // the text delta was seen and suppressed rather than merely not yet read.
      harness.push({
        id: "rs",
        created: 2,
        type: "session.reasoning.started",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0 },
      });
      harness.push({
        id: "r1",
        created: 4,
        type: "session.reasoning.delta",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0, delta: "thought" },
      });
      await expect.poll(() => reasoning).toEqual(["thought"]);
      expect(text).toEqual([]);
      // A late delta after the structured turn failed must remain suppressed.
      settle();
      await expect.poll(() => failures.length).toBe(1);
      harness.push({
        id: "late",
        created: 5,
        type: "session.text.delta",
        data: {
          sessionID: "session",
          assistantMessageID: "answer",
          ordinal: 0,
          delta: "still hidden",
        },
      });
      harness.push({
        id: "r2",
        created: 6,
        type: "session.reasoning.delta",
        data: { sessionID: "session", assistantMessageID: "answer", ordinal: 0, delta: "done" },
      });
      await expect.poll(() => reasoning).toEqual(["thought", "done"]);
      expect(text).toEqual([]);
    } finally {
      await session.close();
    }
  });
});

test.each(["text", "reasoning"] as const)(
  "publishes snapshot %s before a live suffix during image materialization",
  async (type) => {
    const timeline = new V2Timeline();
    const part = { assistantMessageID: "answer", type, ordinal: 0 };
    timeline.startPart(part);
    const emitted: AgentStreamEvent[] = [];
    let settled = false;
    const snapshot = timeline
      .messages(
        [
          assistant([
            { type, text: "Hello" },
            {
              type: "tool",
              id: "screenshot",
              name: "paseo_browser_screenshot",
              executed: false,
              state: {
                status: "completed",
                input: {},
                content: [
                  { type: "file", uri: "data:image/png;base64,aGVsbG8=", mime: "image/png" },
                ],
                metadata: {},
              },
              time: { created: 2, ran: 2, completed: 2 },
            },
          ]),
        ],
        (event) => {
          emitted.push(event);
        },
      )
      .then(() => {
        settled = true;
        return undefined;
      });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    const delta = timeline.delta({ ...part, delta: "Hello world" });
    if (delta) emitted.push(delta);
    await snapshot;
    const text = emitted.flatMap((event) => {
      if (event.type !== "timeline") return [];
      if (
        type === "text" &&
        event.item.type === "assistant_message" &&
        !event.item.text.includes("![Image]")
      )
        return [event.item.text];
      if (type === "reasoning" && event.item.type === "reasoning") return [event.item.text];
      return [];
    });
    expect(text).toEqual(["Hello", " world"]);
    expect(text.join("")).toBe("Hello world");
  },
);

test("holds live reply text arriving while a screenshot tool awaits image materialization", async () => {
  let releaseImage!: () => void;
  const imageGate = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  let materializationStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    materializationStarted = resolve;
  });
  const timeline = new V2Timeline(true, undefined, {
    materializeImages: async () => {
      materializationStarted();
      await imageGate;
      return [{ source: "/tmp/paseo-attachments/shot.png", mimeType: "image/png" }];
    },
  });
  const emitted: AgentStreamEvent[] = [];
  const snapshot = timeline.messages(
    [
      assistant([
        {
          type: "tool",
          id: "call-shot",
          name: "paseo_browser_screenshot",
          executed: false,
          state: {
            status: "completed",
            input: {},
            content: [{ type: "file", uri: "data:image/png;base64,aGVsbG8=", mime: "image/png" }],
            metadata: {},
          },
          time: { created: 2, ran: 2, completed: 2 },
        },
      ]),
    ],
    (event) => {
      emitted.push(event);
    },
  );
  await started;

  const replyPart = { assistantMessageID: "answer-next", type: "text" as const, ordinal: 0 };
  timeline.startPart(replyPart);
  const held = timeline.delta({ ...replyPart, delta: "Here is the screenshot." });
  expect(held).toBeNull();
  expect(emitted).toEqual([]);

  releaseImage();
  await snapshot;

  expect(emitted.map((event) => (event.type === "timeline" ? event.item : event.type))).toEqual([
    expect.objectContaining({
      type: "tool_call",
      callId: "call-shot",
      status: "completed",
      detail: { type: "unknown", input: {}, output: null },
      images: [{ source: "/tmp/paseo-attachments/shot.png", mimeType: "image/png" }],
    }),
    expect.objectContaining({
      type: "assistant_message",
      text: "Here is the screenshot.",
      messageId: "answer-next",
    }),
  ]);
});
