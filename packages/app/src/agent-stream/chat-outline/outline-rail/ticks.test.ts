import { describe, expect, it } from "vitest";
import type { ChatOutlinePrompt } from "../model";
import { buildOutline } from "./ticks";

function makePrompts(count: number): ChatOutlinePrompt[] {
  return Array.from({ length: count }, (_, index) => ({
    seq: (index + 1) * 10,
    timestamp: new Date(Date.UTC(2026, 11, 7, 9, index)).toISOString(),
    preview: `Prompt ${index + 1}`,
  }));
}

describe("buildOutline", () => {
  it("draws one tick per prompt up to 24", () => {
    const outline = buildOutline(makePrompts(24));
    expect(outline.opensList).toBe(false);
    expect(outline.ticks).toHaveLength(24);
    expect(outline.ticks[2]).toEqual({
      index: 2,
      start: 2,
      end: 3,
      label: "3 of 24: Prompt 3",
      testID: "chat-outline-tick-30",
      jumpSeq: 30,
      preview: "Prompt 3",
    });
  });

  it("covers every prompt exactly once with 24 ticks above that", () => {
    for (const count of [25, 40, 150, 500]) {
      const outline = buildOutline(makePrompts(count));
      expect(outline.opensList).toBe(true);
      expect(outline.ticks).toHaveLength(24);
      expect(outline.ticks[0]!.start).toBe(0);
      expect(outline.ticks[23]!.end).toBe(count);
      for (let index = 1; index < 24; index += 1) {
        expect(outline.ticks[index]!.start).toBe(outline.ticks[index - 1]!.end);
        expect(outline.ticks[index]!.end).toBeGreaterThan(outline.ticks[index]!.start);
      }
    }
  });

  it("names a range tick after its prompts and jumps to the ends and the middles", () => {
    const { ticks } = buildOutline(makePrompts(150));
    expect(ticks[5]).toEqual({
      index: 5,
      start: 31,
      end: 37,
      label: "Prompts 32–37 of 150: Prompt 32",
      testID: "chat-outline-range-tick-5",
      jumpSeq: 340,
      preview: null,
    });
    expect(ticks[0]!.jumpSeq).toBe(10);
    expect(ticks[23]!.jumpSeq).toBe(1500);
    expect(buildOutline(makePrompts(25)).ticks[0]!.label).toBe("Prompt 1 of 25: Prompt 1");
  });

  it("finds the prompt being read, and none for a prompt outside the index", () => {
    const outline = buildOutline(makePrompts(150));
    expect(outline.indexOfSeq(1230)).toBe(122);
    expect(outline.indexOfSeq(7)).toBe(-1);
    expect(outline.indexOfSeq(null)).toBe(-1);
  });
});
