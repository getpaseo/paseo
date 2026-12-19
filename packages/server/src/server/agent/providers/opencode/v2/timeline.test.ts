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

test("a completed websearch lists its hits as web results", async () => {
  // OpenCode 2.x websearch (packages/core/src/tool/plugin/websearch.ts) sends clients only the
  // formatted text; its structured hits never reach the session message.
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
          webResults: [
            { title: "Effect", url: "https://effect.website" },
            { title: "Effect Docs", url: "https://effect.website/docs/introduction" },
          ],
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
