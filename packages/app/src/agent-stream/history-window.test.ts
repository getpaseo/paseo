import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import { findMountedWindowStart, findViewportTailWindowStart } from "./history-window";
import { estimateInitialStreamItemHeight } from "./initial-row-estimate";

const COLUMN_WIDTH = 390;
// A phone's chat viewport with the margin the list adds on top.
const TARGET_HEIGHT = 980;

const timestamp = new Date("2026-04-20T00:00:00.000Z");

function prompt(id: string): StreamItem {
  return { kind: "user_message", id, text: id, timestamp };
}

function reply(id: string, text = id): StreamItem {
  return { kind: "assistant_message", id, text, timestamp };
}

function toolCall(id: string): StreamItem {
  return {
    kind: "tool_call",
    id,
    timestamp,
    payload: {
      source: "orchestrator",
      data: { toolCallId: id, toolName: "read", arguments: {}, status: "completed" },
    },
  };
}

// A row kind the height estimate knows nothing about.
function compaction(id: string): StreamItem {
  return { kind: "compaction", id, timestamp, status: "completed" };
}

function turns(count: number): StreamItem[] {
  return Array.from({ length: count }, (_, turn) => [prompt(`u${turn}`), reply(`a${turn}`)]).flat();
}

function sliceStart(items: StreamItem[]): number {
  const floorStart = findMountedWindowStart({ items, minMountedCount: 20 });
  return findViewportTailWindowStart({
    items,
    floorStart,
    targetHeight: TARGET_HEIGHT,
    columnWidth: COLUMN_WIDTH,
  });
}

function estimatedHeight(items: StreamItem[]): number {
  return items.reduce(
    (total, item) => total + (estimateInitialStreamItemHeight(item, COLUMN_WIDTH) ?? 0),
    0,
  );
}

describe("findViewportTailWindowStart", () => {
  it("opens on only the rows that fill the target height", () => {
    const items = turns(10);

    const start = sliceStart(items);

    expect(estimatedHeight(items.slice(start))).toBeGreaterThanOrEqual(TARGET_HEIGHT);
    // One row fewer would leave the target unfilled.
    expect(estimatedHeight(items.slice(start + 1))).toBeLessThan(TARGET_HEIGHT);
  });

  it("stops at the last two rows when the last message is taller than the viewport", () => {
    const items = [...turns(10), prompt("ask"), reply("essay", "line\n".repeat(200))];

    expect(items.slice(sliceStart(items)).map((item) => item.id)).toEqual(["ask", "essay"]);
  });

  it("keeps the whole window of a chat that does not fill the viewport", () => {
    expect(sliceStart(turns(2))).toBe(0);
  });

  it("opens an empty chat at the start", () => {
    expect(sliceStart([])).toBe(0);
  });

  it("mounts as many compact tool calls as it takes to fill the target height", () => {
    const items = [prompt("ask"), ...Array.from({ length: 60 }, (_, i) => toolCall(`t${i}`))];
    // The mounted window is turn aligned, so it is the whole turn.
    const start = sliceStart(items);

    expect(estimatedHeight(items.slice(start))).toBeGreaterThanOrEqual(TARGET_HEIGHT);
    expect(items.length - start).toBeGreaterThan(20);
  });

  it("takes one more row when the top edge falls inside a run of one kind", () => {
    const tall = "line\n".repeat(200);
    const items = [...turns(10), reply("first", tall), prompt("p1"), prompt("p2"), prompt("p3")];
    const height = estimatedHeight(items.slice(-2));

    const start = findViewportTailWindowStart({
      items,
      floorStart: 0,
      targetHeight: height,
      columnWidth: COLUMN_WIDTH,
    });

    expect(items.slice(start).map((item) => item.id)).toEqual(["p1", "p2", "p3"]);
  });

  it("counts a link as the label it draws, not as its target", () => {
    const url = "file:///home/dev/worktrees/a1b2c3d4/feature-branch/packages/app/app/h/[serverId]";
    const labels = Array.from({ length: 8 }, (_, i) => `[id]/(tabs)/index-${i}.tsx:12`);
    const linked = labels.map((label) => `- [${label}](${url}/(tabs)/index.tsx#L12)`).join("\n");
    const plain = labels.map((label) => `- ${label}`).join("\n");

    const start = sliceStart([...turns(10), reply("links", linked)]);

    expect(start).toBe(sliceStart([...turns(10), reply("links", plain)]));
  });

  it("counts a row without an estimate as a compact row", () => {
    const kinds = [compaction, toolCall];
    const items = Array.from({ length: 12 }, (_, i) => kinds[i % 2](`r${i}`));

    const start = findViewportTailWindowStart({
      items,
      floorStart: 0,
      targetHeight: 32 * 5,
      columnWidth: COLUMN_WIDTH,
    });

    expect(start).toBe(items.length - 5);
  });

  it("never opens before the mounted window", () => {
    const items = turns(30);

    const start = findViewportTailWindowStart({
      items,
      floorStart: 40,
      targetHeight: 100_000,
      columnWidth: COLUMN_WIDTH,
    });

    expect(start).toBe(40);
  });
});
