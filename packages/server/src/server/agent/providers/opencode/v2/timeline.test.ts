import { lastAssistantMessageText } from "../../../assistant-message.js";
import { projectTimelineRows } from "../../../timeline-projection.js";
import { collectTimelineSnapshot } from "../test-utils/v2-timeline.js";
import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { AgentStreamEvent, AgentTimelineItem } from "../../../agent-sdk-types.js";
import { PublishedMessagesSchema, type PublishedMessages } from "./takeover.js";
import { V2Timeline } from "./timeline.js";
import { isolatePaseoHome } from "../../../../../test-utils/isolated-paseo-home.js";

isolatePaseoHome();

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

test("a completed edit carries the replaced and replacement text", async () => {
  // Captured from OpenCode 2.0.18, whose edit tool takes `path` instead of `filePath`.
  const edit = assistant([
    {
      type: "tool",
      id: "call-edit",
      name: "edit",
      executed: false,
      state: {
        status: "completed",
        input: { path: "a.txt", oldString: "beta", newString: "BETA" },
        content: [{ type: "text", text: "Edited a.txt (1 replacement)" }],
        metadata: {
          files: [
            {
              file: "a.txt",
              patch:
                "Index: a.txt\n===================================================================\n--- a.txt\n+++ a.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n",
              status: "modified",
              additions: 1,
              deletions: 1,
            },
          ],
          truncated: false,
        },
      },
      time: { created: 2, ran: 2, completed: 2 },
    },
  ]);

  expect(await collectTimelineSnapshot(new V2Timeline(), [edit])).toMatchObject([
    {
      item: {
        type: "tool_call",
        name: "edit",
        status: "completed",
        detail: { type: "edit", filePath: "a.txt", oldString: "beta", newString: "BETA" },
      },
    },
  ]);
});

test("a tool's image output is shown as an image, not as base64 in the tool output", async () => {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
  const screenshot = assistant([
    {
      type: "tool",
      id: "call-screenshot",
      name: "paseo_browser_screenshot",
      executed: false,
      state: {
        status: "completed",
        input: {},
        content: [
          { type: "text", text: "Captured browser screenshot (1x1)." },
          { type: "file", uri: `data:image/png;base64,${png}`, mime: "image/png" },
        ],
        metadata: {},
      },
      time: { created: 2, ran: 2, completed: 2 },
    },
  ]);
  const timeline = new V2Timeline();

  const events = await collectTimelineSnapshot(timeline, [screenshot]);

  expect(JSON.stringify(events)).not.toContain(png);
  expect(events.map((event) => event.type === "timeline" && event.item)).toMatchObject([
    {
      type: "tool_call",
      name: "paseo_browser_screenshot",
      status: "completed",
      detail: { output: "Captured browser screenshot (1x1).\n[image]" },
    },
    {
      type: "assistant_message",
      text: expect.stringMatching(/^\n\n!\[Image\]\(file:\/\/.*paseo-attachments.*\.png\)\n\n$/),
    },
  ]);
  expect(await collectTimelineSnapshot(timeline, [screenshot])).toEqual([]);
});

test("a completed websearch is a web search with its results", async () => {
  const text =
    "## [Effect](https://effect.website)\nPublished: 2026-07-25T00:00:00.000Z\n\nparallel results\n\n## [Effect Docs](https://effect.website/docs/introduction)";
  const search = assistant([
    {
      type: "tool",
      id: "call-websearch",
      name: "websearch",
      executed: false,
      state: {
        status: "completed",
        input: { query: "effect layers" },
        content: [{ type: "text", text }],
        metadata: { provider: "parallel" },
      },
      time: { created: 2, ran: 2, completed: 2 },
    },
  ]);

  expect(await collectTimelineSnapshot(new V2Timeline(), [search])).toMatchObject([
    {
      item: {
        type: "tool_call",
        name: "websearch",
        status: "completed",
        detail: {
          type: "search",
          query: "effect layers",
          toolName: "web_search",
          content: text,
        },
      },
    },
  ]);
});

test("a surrogate pair split across deltas streams back intact", () => {
  const timeline = new V2Timeline();
  const part = { assistantMessageID: "answer", type: "text" as const, ordinal: 0 };
  timeline.startPart(part);
  const chunks = ["a\uD83D", "\uDE00b"].map((delta) => {
    const event = timeline.delta({ ...part, delta });
    return event?.type === "timeline" && event.item.type === "assistant_message"
      ? event.item.text
      : null;
  });
  expect(chunks).toEqual(["a\uD83D", "\uDE00b"]);
  expect(chunks.join("")).toBe("a😀b");
});

function retainedBytesAfterStreaming(mode: "delta" | "snapshot", chunks: number): number {
  const fixture = fileURLToPath(
    new URL("../test-utils/v2-streamed-text-memory.ts", import.meta.url),
  );
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--import", "tsx", fixture, mode, String(chunks)],
    { encoding: "utf8" },
  );
  return Number(output);
}

test.each(["delta", "snapshot"] as const)(
  "a long %s-streamed part holds memory in proportion to its text",
  (mode) => {
    const chunks = 2000;
    const textBytes = chunks * 64;
    expect(retainedBytesAfterStreaming(mode, chunks)).toBeLessThan(textBytes * 32);
  },
);

function retainedBytesAfterSettled(mode: "timeline" | "children"): number {
  const fixture = fileURLToPath(new URL("../test-utils/v2-settled-memory.ts", import.meta.url));
  const output = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", fixture, mode], {
    encoding: "utf8",
  });
  return Number(output);
}

test.each(["timeline", "children"] as const)(
  "settled %s history releases message payloads from V8 heap",
  (mode) => {
    // Each mode processes ~12.8 MB of settled message text/reasoning/tool payloads.
    // After settlement and GC, retained heap must be bounded well below the processed volume.
    expect(retainedBytesAfterSettled(mode)).toBeLessThan(4 * 1024 * 1024);
  },
  20_000,
);

test.each(["snapshot", "stream"] as const)(
  "empty reasoning between two text parts keeps their paragraphs distinct in %s",
  async (mode) => {
    const timeline = new V2Timeline();
    const message = assistant([
      { type: "text", text: "I checked content search." },
      { type: "reasoning", text: "" },
      { type: "text", text: "The newly named tool works." },
    ]);
    const liveEvents = [];
    if (mode === "stream") {
      const commentary = { assistantMessageID: message.id, type: "text" as const, ordinal: 0 };
      timeline.startPart(commentary);
      liveEvents.push(timeline.delta({ ...commentary, delta: "I checked content search." }));
      const final = { ...commentary, ordinal: 1 };
      timeline.startPart(final);
      liveEvents.push(timeline.delta({ ...final, delta: "The newly" }));
    }
    const replayEvents = await collectTimelineSnapshot(timeline, [message]);
    const rows = [...liveEvents, ...replayEvents].flatMap((event, index) =>
      event?.type === "timeline"
        ? [{ item: event.item, timestamp: event.timestamp, seq: index + 1, turnId: "turn" }]
        : [],
    );
    const replies = projectTimelineRows({ rows, mode: "projected" }).flatMap(({ item }) =>
      item.type === "assistant_message" ? [item.text] : [],
    );

    const expected = "I checked content search.\n\nThe newly named tool works.";
    expect.soft(replies).toEqual([expected]);
    expect.soft(lastAssistantMessageText(rows)).toBe(expected);
  },
);

test("long monotonic delta stream emits exact tokens and deduplicates final snapshot", async () => {
  const timeline = new V2Timeline();
  const part = { assistantMessageID: "answer", type: "text" as const, ordinal: 0 };
  timeline.startPart(part);

  const count = 5000;
  const emitted: string[] = [];
  const expectedChunks: string[] = [];
  for (let i = 0; i < count; i++) {
    const chunk = `tok${i} `;
    expectedChunks.push(chunk);
    const event = timeline.delta({ ...part, delta: chunk });
    if (event?.type === "timeline" && event.item.type === "assistant_message") {
      emitted.push(event.item.text);
    }
  }

  expect(emitted).toEqual(expectedChunks);
  const fullText = expectedChunks.join("");
  const replay = await collectTimelineSnapshot(timeline, [
    assistant([{ type: "text", text: fullText }]),
  ]);
  expect(replay).toEqual([]);
});

test("bufferDelta and flushStreams emit pending deltas once and resync cleanly", async () => {
  const timeline = new V2Timeline();
  const part = { assistantMessageID: "answer", type: "text" as const, ordinal: 0 };
  timeline.startPart(part);
  expect(timeline.bufferDelta({ ...part, delta: "Hel" })).toBe(true);
  expect(timeline.bufferDelta({ ...part, delta: "lo" })).toBe(true);

  // Snapshot registers the assistant as active without advancing text past empty.
  await collectTimelineSnapshot(timeline, [assistant([{ type: "text", text: "" }])]);

  const flushed: string[] = [];
  timeline.flushStreams((event) => {
    if (event.type === "timeline" && event.item.type === "assistant_message") {
      flushed.push(event.item.text);
    }
  });
  expect(flushed).toEqual(["Hello"]);

  // Second flush with no new deltas is a no-op.
  timeline.flushStreams((event) => {
    if (event.type === "timeline" && event.item.type === "assistant_message") {
      flushed.push(event.item.text);
    }
  });
  expect(flushed).toEqual(["Hello"]);

  // Subsequent delta continues monotonically on the fast path.
  expect(timeline.delta({ ...part, delta: "!" })).toMatchObject({
    item: { type: "assistant_message", text: "!" },
  });
});

test("non-monotonic snapshot updates throw and monotonic catch-up resyncs", async () => {
  // Diverging snapshot after live delta throws.
  const divergingSnapshot = new V2Timeline();
  const part = { assistantMessageID: "answer", type: "text" as const, ordinal: 0 };
  divergingSnapshot.startPart(part);
  expect(divergingSnapshot.delta({ ...part, delta: "Hello" })).toMatchObject({
    item: { text: "Hello" },
  });
  await expect(
    collectTimelineSnapshot(divergingSnapshot, [assistant([{ type: "text", text: "Goodbye!" }])]),
  ).rejects.toThrow("OpenCode changed previously emitted message content");

  // Snapshot ahead of stream, then straddling delta resyncs and subsequent deltas stay monotonic.
  const catchUp = new V2Timeline();
  catchUp.startPart(part);
  expect(catchUp.delta({ ...part, delta: "Hel" })).toMatchObject({ item: { text: "Hel" } });
  expect(
    await collectTimelineSnapshot(catchUp, [assistant([{ type: "text", text: "Hello" }])]),
  ).toMatchObject([{ item: { text: "lo" } }]);
  expect(catchUp.delta({ ...part, delta: "lo world" })).toMatchObject({
    item: { text: " world" },
  });
  expect(catchUp.delta({ ...part, delta: "!" })).toMatchObject({ item: { text: "!" } });

  // Diverging late delta after snapshot advance throws.
  const divergingDelta = new V2Timeline();
  divergingDelta.startPart(part);
  expect(divergingDelta.delta({ ...part, delta: "Hel" })).toMatchObject({ item: { text: "Hel" } });
  await collectTimelineSnapshot(divergingDelta, [assistant([{ type: "text", text: "Hello" }])]);
  expect(() => divergingDelta.delta({ ...part, delta: "p!!" })).toThrow(
    "OpenCode changed previously emitted message content",
  );
});

test("repeated tool-part snapshot polls deduplicate unchanged parts and detect nested mutations", async () => {
  const timeline = new V2Timeline();
  const makeToolSnapshot = (overrides?: {
    status?: "running" | "completed";
    command?: string;
    output?: string;
    progress?: number;
    ran?: number;
    extraUndefined?: boolean;
  }): SessionMessageAssistant => {
    const status = overrides?.status ?? "running";
    const metadata: Record<string, unknown> = {
      ["__proto__"]: { value: "kept" },
      nested: { progress: overrides?.progress ?? 10, tags: ["a", "b"] },
    };
    if (overrides?.extraUndefined) {
      metadata.optional = undefined;
    }
    return assistant([
      {
        type: "tool",
        id: "call-bash",
        name: "bash",
        executed: false,
        state:
          status === "completed"
            ? {
                status: "completed",
                input: { command: overrides?.command ?? "ls -la" },
                content: [{ type: "text", text: overrides?.output ?? "file.ts" }],
                metadata,
              }
            : {
                status: "running",
                input: { command: overrides?.command ?? "ls -la" },
                content: [{ type: "text", text: overrides?.output ?? "running..." }],
                metadata,
              },
        time: { created: 2, ran: overrides?.ran ?? 3 },
      },
    ]);
  };

  // First poll emits the tool call.
  const first = await collectTimelineSnapshot(timeline, [makeToolSnapshot()]);
  expect(first).toHaveLength(1);

  // Repeated polls with fresh equal objects (including explicit undefined keys) emit nothing.
  for (let i = 0; i < 20; i++) {
    expect(
      await collectTimelineSnapshot(timeline, [makeToolSnapshot({ extraUndefined: i % 2 === 1 })]),
    ).toEqual([]);
  }

  // Nested metadata mutation triggers emission.
  expect(
    await collectTimelineSnapshot(timeline, [makeToolSnapshot({ progress: 50 })]),
  ).toHaveLength(1);
  expect(await collectTimelineSnapshot(timeline, [makeToolSnapshot({ progress: 50 })])).toEqual([]);

  // Output content mutation triggers emission.
  expect(
    await collectTimelineSnapshot(timeline, [
      makeToolSnapshot({ progress: 50, output: "running... 50%" }),
    ]),
  ).toHaveLength(1);

  // Input mutation triggers emission.
  expect(
    await collectTimelineSnapshot(timeline, [
      makeToolSnapshot({ progress: 50, output: "running... 50%", command: "ls -la src" }),
    ]),
  ).toHaveLength(1);

  // Time field mutation triggers emission.
  expect(
    await collectTimelineSnapshot(timeline, [
      makeToolSnapshot({ progress: 50, output: "running... 50%", command: "ls -la src", ran: 4 }),
    ]),
  ).toHaveLength(1);

  // In-place mutation of a previously polled object is still detected.
  const mutable = makeToolSnapshot({
    progress: 50,
    output: "running... 50%",
    command: "ls -la src",
    ran: 4,
  });
  expect(await collectTimelineSnapshot(timeline, [mutable])).toEqual([]);
  const tool = mutable.content[0];
  if (tool?.type === "tool" && "metadata" in tool.state && tool.state.metadata) {
    (tool.state.metadata.nested as { progress: number }).progress = 99;
  }
  expect(await collectTimelineSnapshot(timeline, [mutable])).toHaveLength(1);
  expect(await collectTimelineSnapshot(timeline, [mutable])).toEqual([]);

  // Status transition to completed triggers emission.
  expect(
    await collectTimelineSnapshot(timeline, [
      makeToolSnapshot({
        status: "completed",
        progress: 99,
        output: "running... 50%",
        command: "ls -la src",
        ran: 4,
      }),
    ]),
  ).toMatchObject([{ item: { type: "tool_call", status: "completed" } }]);
});

function userMessage(id: string): SessionMessageInfo {
  return { id, type: "user", text: `prompt ${id}`, time: { created: 1 } };
}

function toolPart(
  state: Extract<SessionMessageAssistant["content"][number], { type: "tool" }>["state"],
): SessionMessageAssistant["content"][number] {
  return {
    type: "tool",
    id: "call",
    name: "shell",
    executed: false,
    state,
    time: { created: 2, ran: 2 },
  };
}

async function restoredEvents(
  published: PublishedMessages,
  history: SessionMessageInfo[],
): Promise<AgentTimelineItem[]> {
  const items: AgentTimelineItem[] = [];
  await new V2Timeline().restore(history, PublishedMessagesSchema.parse(published), (event) => {
    if (event.type === "timeline") items.push(event.item);
  });
  return items;
}

test("a later timeline publishes exactly what the earlier one did not", async () => {
  const settled = { ...assistant([{ type: "text", text: "Earlier" }]), id: "earlier" };
  settled.time = { created: 1, completed: 1 };
  const input = { command: "build" };
  const open = assistant([
    { type: "text", text: "Hel" },
    toolPart({ status: "running", input }),
    { type: "text", text: "Wor" },
  ]);
  const earlier = new V2Timeline();
  await collectTimelineSnapshot(earlier, [userMessage("one"), settled, userMessage("two"), open]);
  const published = JSON.parse(JSON.stringify(earlier.published())) as PublishedMessages;

  const done = assistant([
    { type: "text", text: "Hello" },
    toolPart({ status: "completed", input, content: [{ type: "text", text: "built" }] }),
    { type: "text", text: "World" },
  ]);
  done.time = { created: 2, completed: 3 };
  const last = { ...assistant([{ type: "text", text: "Bye" }]), id: "last" };
  const history = [userMessage("one"), settled, userMessage("two"), done, last];

  expect(await restoredEvents(published, history)).toMatchObject([
    { type: "assistant_message", messageId: "answer", text: "lo" },
    { type: "tool_call", callId: "call", status: "completed" },
    { type: "assistant_message", messageId: "answer", text: "ld" },
    { type: "assistant_message", messageId: "last", text: "Bye" },
  ]);
});

test("streamed text the snapshot does not have yet is not published again", async () => {
  const earlier = new V2Timeline();
  const part = { assistantMessageID: "answer", type: "text", ordinal: 0 } as const;
  await collectTimelineSnapshot(earlier, [userMessage("one"), assistant([])]);
  earlier.startPart(part);
  expect(earlier.delta({ ...part, delta: "Hello wor" })).not.toBeNull();

  const later = new V2Timeline();
  const items: AgentTimelineItem[] = [];
  const publish = (event: AgentStreamEvent) => {
    if (event.type === "timeline") items.push(event.item);
  };
  const lagging = [userMessage("one"), assistant([{ type: "text", text: "Hello" }])];
  await later.restore(lagging, earlier.published(), publish);
  expect(items).toEqual([]);
  // A daemon that ends before the snapshot catches up leaves the same position to the next one.
  expect(later.published()).toEqual(earlier.published());

  await later.messages(
    [userMessage("one"), assistant([{ type: "text", text: "Hello world" }])],
    publish,
  );
  expect(items).toMatchObject([{ type: "assistant_message", text: "ld" }]);
});

test("a history without the messages Paseo recorded cannot be continued", async () => {
  const earlier = new V2Timeline();
  await collectTimelineSnapshot(earlier, [userMessage("reverted")]);
  await expect(restoredEvents(earlier.published(), [userMessage("other")])).rejects.toThrow(
    "no longer has the messages",
  );
});
