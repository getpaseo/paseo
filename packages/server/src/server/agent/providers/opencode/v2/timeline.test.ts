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

type ToolStatus = "pending" | "running" | "completed" | "error";

function shell(status: ToolStatus): SessionMessageAssistant["content"][number] {
  return {
    type: "tool",
    id: "call-shell",
    name: "bash",
    executed: false,
    state: { status, input: { command: "ls" } },
    time: { created: 2 },
  };
}

async function statuses(timeline: V2Timeline, status: ToolStatus, activeTurn?: boolean) {
  const events = await collectTimelineSnapshot(timeline, [assistant([shell(status)])], {
    activeTurn,
  });
  return events
    .filter((event) => event.type === "timeline")
    .map((event) =>
      event.type === "timeline" && event.item.type === "tool_call" ? event.item.status : "?",
    );
}

test.each(["pending", "running"] as const)(
  "a part OpenCode left %s is shown as canceled when no turn is active",
  async (status) => {
    const timeline = new V2Timeline();

    // Published once, while idle.
    expect(await statuses(timeline, status, false)).toEqual(["canceled"]);
    expect(await statuses(timeline, status, false)).toEqual([]);
    // A later turn cannot make the unchanged stale part look live again.
    expect(await statuses(timeline, status, true)).toEqual([]);
    // OpenCode finishing the part is still shown.
    expect(await statuses(timeline, "completed", true)).toEqual(["completed"]);
  },
);

test("a stale part is only ended when no turn is active", async () => {
  const timeline = new V2Timeline();

  expect(await statuses(timeline, "running", true)).toEqual(["running"]);
  // Already seen live: ending it is still published once.
  expect(await statuses(timeline, "running", false)).toEqual(["canceled"]);
  expect(await statuses(timeline, "running", true)).toEqual([]);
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
