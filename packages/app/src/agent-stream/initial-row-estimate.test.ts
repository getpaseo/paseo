import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import { estimateInitialStreamItemHeight } from "./initial-row-estimate";

describe("estimateInitialStreamItemHeight", () => {
  it("scales assistant message height by text length within bounds", () => {
    const shortMsg = { kind: "assistant_message", id: "1", text: "ok" } as StreamItem;
    const longMsg = { kind: "assistant_message", id: "2", text: "a".repeat(2500) } as StreamItem;

    expect(estimateInitialStreamItemHeight(shortMsg)).toBe(80);
    expect(estimateInitialStreamItemHeight(longMsg)).toBe(480);
  });

  it("estimates plugin timeline rows using source length with a sensible floor", () => {
    const pluginWithoutText = {
      kind: "plugin",
      id: "p1",
      source: undefined,
    } as unknown as StreamItem;
    const pluginWithLongSource = {
      kind: "plugin",
      id: "p2",
      source: { kind: "assistant_message", text: "a".repeat(1600) },
    } as unknown as StreamItem;

    expect(estimateInitialStreamItemHeight(pluginWithoutText)).toBe(240);
    expect(estimateInitialStreamItemHeight(pluginWithLongSource)).toBe(400);
  });

  it("uses compact estimates for turn_summary, tool_call, and thought rows", () => {
    const summary = { kind: "turn_summary", id: "ts1" } as StreamItem;
    const tool = { kind: "tool_call", id: "tc1" } as StreamItem;
    const thought = { kind: "thought", id: "t1", text: "hmm" } as StreamItem;
    expect(estimateInitialStreamItemHeight(summary)).toBe(32);
    expect(estimateInitialStreamItemHeight(tool)).toBe(32);
    expect(estimateInitialStreamItemHeight(thought)).toBe(32);
  });
});
