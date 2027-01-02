import { lastAssistantMessageText } from "../../../assistant-message.js";
import { projectTimelineRows } from "../../../timeline-projection.js";
import { collectTimelineSnapshot } from "../test-utils/v2-timeline.js";
import type { SessionMessageAssistant } from "@opencode/client";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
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

test("a tool's image output attaches onto tool_call.images without base64 or synthetic placeholders", async () => {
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
      callId: "call-screenshot",
      name: "paseo_browser_screenshot",
      status: "completed",
      detail: { output: "Captured browser screenshot (1x1)." },
      images: [
        {
          source: expect.stringMatching(/paseo-attachments[\\/][0-9a-f]{64}\.png$/),
          mimeType: "image/png",
        },
      ],
    },
  ]);
  expect(await collectTimelineSnapshot(timeline, [screenshot])).toEqual([]);
});

test("multi-image tool output omits [image] placeholders and stays ordered before following text", async () => {
  const pngOne = Buffer.from("first v2 screenshot").toString("base64");
  const pngTwo = Buffer.from("second v2 screenshot").toString("base64");
  const message = assistant([
    {
      type: "tool",
      id: "call-multi",
      name: "paseo_browser_screenshot",
      executed: false,
      state: {
        status: "completed",
        input: {},
        content: [
          { type: "file", uri: `data:image/png;base64,${pngOne}`, mime: "image/png" },
          { type: "file", uri: `data:image/webp;base64,${pngTwo}`, mime: "image/webp" },
        ],
        metadata: {},
      },
      time: { created: 2, ran: 2, completed: 2 },
    },
    { type: "text", text: "Both captures are ready." },
  ]);

  const events = await collectTimelineSnapshot(new V2Timeline(), [message]);
  expect(JSON.stringify(events)).not.toContain(pngOne);
  expect(JSON.stringify(events)).not.toContain(pngTwo);
  expect(events.map((event) => event.type === "timeline" && event.item)).toMatchObject([
    {
      type: "tool_call",
      callId: "call-multi",
      status: "completed",
      detail: { output: null },
      images: [
        {
          source: expect.stringMatching(/paseo-attachments[\\/][0-9a-f]{64}\.png$/),
          mimeType: "image/png",
        },
        {
          source: expect.stringMatching(/paseo-attachments[\\/][0-9a-f]{64}\.webp$/),
          mimeType: "image/webp",
        },
      ],
    },
    {
      type: "assistant_message",
      text: "Both captures are ready.",
    },
  ]);
});

test("SVG data URI attachments are rejected from tool_call.images without breaking tool output", async () => {
  const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>").toString("base64");
  const message = assistant([
    {
      type: "tool",
      id: "call-svg",
      name: "paseo_browser_screenshot",
      executed: false,
      state: {
        status: "completed",
        input: {},
        content: [
          { type: "text", text: "Vector output" },
          { type: "file", uri: `data:image/svg+xml;base64,${svg}`, mime: "image/svg+xml" },
        ],
        metadata: {},
      },
      time: { created: 2, ran: 2, completed: 2 },
    },
  ]);

  const events = await collectTimelineSnapshot(new V2Timeline(), [message]);
  expect(JSON.stringify(events)).not.toContain(svg);
  expect(events).toHaveLength(1);
  const item = events[0]?.type === "timeline" ? events[0].item : null;
  expect(item).toMatchObject({
    type: "tool_call",
    callId: "call-svg",
    status: "completed",
    detail: { output: "Vector output\n[image]" },
  });
  if (item?.type === "tool_call") {
    expect(item.images).toBeUndefined();
  }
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
