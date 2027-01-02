import { AgentTimelineItemPayloadSchema } from "@getpaseo/protocol/messages";
import { describe, expect, test } from "vitest";

import type { AgentTimelineItem } from "./agent-sdk-types.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";

function serializedBytes(item: AgentTimelineItem): number {
  return Buffer.byteLength(JSON.stringify(item), "utf8");
}

describe("agent timeline content", () => {
  test("returns an item within budget unchanged", () => {
    const item: AgentTimelineItem = {
      type: "tool_call",
      callId: "small",
      name: "Bash",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "ls", output: "x".repeat(60 * 1024) },
    };
    expect(limitAgentTimelineItemContent(item)).toBe(item);
  });

  test.each([false, true])(
    "cuts oversized shell output and keeps short fields whole (failed=%s)",
    (failed) => {
      const text = "x".repeat(1024 * 1024) + "🙂";
      const item = limitAgentTimelineItemContent({
        type: "tool_call",
        callId: "large-shell",
        name: "Bash",
        status: failed ? "failed" : "completed",
        detail: { type: "shell", command: "echo large", output: text },
        error: failed ? { content: text } : null,
      });
      expect(item).toMatchObject({
        callId: "large-shell",
        name: "Bash",
        detail: { type: "shell", command: "echo large" },
      });
      if (item.type !== "tool_call" || item.detail.type !== "shell") throw new Error("shape");
      expect(item.detail.output).toMatch(/^x+…\[truncated \d{3}\.\d KB\]$/);
      expect(serializedBytes(item)).toBeLessThanOrEqual(64 * 1024);
    },
  );

  test("replaces an oversized data URL in an unknown tool result with a marker", () => {
    const url = `data:image/jpeg;base64,${"A".repeat(14 * 1024 * 1024)}`;
    const item = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "screenshot",
      name: "node_repl.js",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { index: 1 },
        output: { content: [{ type: "image", url }], note: "captured" },
      },
    });
    expect(item).toEqual({
      type: "tool_call",
      callId: "screenshot",
      name: "node_repl.js",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { index: 1 },
        output: { content: [{ type: "image", url: "…[truncated 14.0 MB]" }], note: "captured" },
      },
    });
  });

  test("gives non-tool items a 256 KiB budget", () => {
    const text = "a".repeat(10 * 1024 * 1024);
    const item = limitAgentTimelineItemContent({ type: "assistant_message", text });
    if (item.type !== "assistant_message") throw new Error("shape");
    expect(item.text).toMatch(/^a+…\[truncated 9\.\d MB\]$/);
    expect(item.text.length).toBeGreaterThan(200 * 1024);
    expect(serializedBytes(item)).toBeLessThanOrEqual(256 * 1024);
  });

  test("bounds an item whose structure alone exceeds the budget", () => {
    const item = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "many",
      name: "query",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: Array.from({ length: 1_000_000 }, () => 1) },
    });
    if (item.type !== "tool_call" || item.detail.type !== "unknown") throw new Error("shape");
    const output = item.detail.output as unknown[];
    expect(output.length).toBeLessThan(1_000_000);
    expect(output.every((value) => value === 1)).toBe(true);
    expect(serializedBytes(item)).toBeLessThanOrEqual(64 * 1024);
  });

  test("keeps short strings whole and limits idempotently when an item has many strings", () => {
    const callId = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";
    const item = limitAgentTimelineItemContent({
      type: "tool_call",
      callId,
      name: "mcp__search__files",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { query: "useWorkspaceSomethingVeryDescriptive" },
        output: Array.from(
          { length: 10_000 },
          (_, index) => `${String(index).padStart(5, "0")}${"p".repeat(28)}`,
        ),
      },
    });
    if (item.type !== "tool_call" || item.detail.type !== "unknown") throw new Error("shape");
    expect(item.callId).toBe(callId);
    expect(item.detail.input).toEqual({ query: "useWorkspaceSomethingVeryDescriptive" });
    const output = item.detail.output as string[];
    expect(output.length).toBeLessThan(10_000);
    expect(output.every((path) => path.length === 33)).toBe(true);
    expect(serializedBytes(item)).toBeLessThanOrEqual(64 * 1024);
    expect(limitAgentTimelineItemContent(item)).toBe(item);
  });

  test("keeps a long typed array valid against the wire schema", () => {
    const item = limitAgentTimelineItemContent({
      type: "todo",
      items: Array.from({ length: 20_000 }, (_, index) => ({
        text: `Task ${index}`,
        completed: false,
      })),
    });
    if (item.type !== "todo") throw new Error("shape");
    expect(item.items.length).toBeLessThan(20_000);
    expect(AgentTimelineItemPayloadSchema.safeParse(item).success).toBe(true);
    expect(serializedBytes(item)).toBeLessThanOrEqual(256 * 1024);
  });

  test("is stable on an already-limited item", () => {
    const item = limitAgentTimelineItemContent({
      type: "reasoning",
      text: "r".repeat(1024 * 1024),
    });
    expect(limitAgentTimelineItemContent(item)).toBe(item);
  });

  test("bounds CJK and control characters in real UTF-8 JSON bytes", () => {
    const cases: Array<{ item: AgentTimelineItem; budget: number }> = [
      {
        budget: 64 * 1024,
        item: {
          type: "tool_call",
          callId: "cjk-tool",
          name: "Bash",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "cat", output: "中".repeat(60_000) },
        },
      },
      {
        budget: 64 * 1024,
        item: {
          type: "tool_call",
          callId: "ctrl-tool",
          name: "Bash",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "cat", output: "\u0000".repeat(60_000) },
        },
      },
      {
        budget: 256 * 1024,
        item: { type: "assistant_message", text: "中".repeat(200_000) },
      },
      {
        budget: 256 * 1024,
        item: { type: "assistant_message", text: "\u0000".repeat(200_000) },
      },
      {
        budget: 256 * 1024,
        item: { type: "user_message", text: "中".repeat(200_000), messageId: "u1" },
      },
    ];
    for (const { item, budget } of cases) {
      const limited = limitAgentTimelineItemContent(item);
      expect(serializedBytes(limited)).toBeLessThanOrEqual(budget);
      expect(AgentTimelineItemPayloadSchema.safeParse(limited).success).toBe(true);
      expect(limitAgentTimelineItemContent(limited)).toBe(limited);
    }
  });

  test("does not split surrogate pairs when cutting UTF-8 text", () => {
    const item = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "emoji",
      name: "Bash",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "echo", output: "🙂".repeat(30_000) },
    });
    if (item.type !== "tool_call" || item.detail.type !== "shell") throw new Error("shape");
    expect(serializedBytes(item)).toBeLessThanOrEqual(64 * 1024);
    expect(item.detail.output.isWellFormed()).toBe(true);
    expect(limitAgentTimelineItemContent(item)).toBe(item);
  });

  test("bounds a wide object with 200,000 keys", () => {
    const output: Record<string, string> = {};
    const value = "x".repeat(100);
    for (let index = 0; index < 200_000; index += 1) {
      output[`key_${String(index).padStart(6, "0")}`] = value;
    }
    const item = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "wide",
      name: "query",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output },
    });
    if (item.type !== "tool_call" || item.detail.type !== "unknown") throw new Error("shape");
    expect(serializedBytes(item)).toBeLessThanOrEqual(64 * 1024);
    expect(Object.keys(item.detail.output as Record<string, unknown>).length).toBeLessThan(200_000);
    expect(AgentTimelineItemPayloadSchema.safeParse(item).success).toBe(true);
    expect(limitAgentTimelineItemContent(item)).toBe(item);
  });

  test("keeps required fields when both input and output are wide objects", () => {
    const input: Record<string, string> = {};
    const output: Record<string, string> = {};
    const value = "y".repeat(60);
    for (let index = 0; index < 50_000; index += 1) {
      input[`in_${index}`] = value;
      output[`out_${index}`] = value;
    }
    const item = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "wide-both",
      name: "query",
      status: "completed",
      error: null,
      detail: { type: "unknown", input, output },
    });
    if (item.type !== "tool_call" || item.detail.type !== "unknown") throw new Error("shape");
    expect(serializedBytes(item)).toBeLessThanOrEqual(64 * 1024);
    expect(AgentTimelineItemPayloadSchema.safeParse(item).success).toBe(true);
    expect(item.detail.input).toBeTruthy();
    expect(item.detail.output).toBeTruthy();
    expect(Object.keys(item.detail.input as Record<string, unknown>).length).toBeGreaterThan(0);
    expect(Object.keys(item.detail.output as Record<string, unknown>).length).toBeGreaterThan(0);
    expect(limitAgentTimelineItemContent(item)).toBe(item);
  });

  test("drops an oversized object key and preserves intact entries on dense maps", () => {
    const hugeKeyItem = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "huge-key",
      name: "query",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: { ["k".repeat(100_000)]: 1, ok: true } },
    });
    if (hugeKeyItem.type !== "tool_call" || hugeKeyItem.detail.type !== "unknown") {
      throw new Error("shape");
    }
    expect(serializedBytes(hugeKeyItem)).toBeLessThanOrEqual(64 * 1024);
    expect(hugeKeyItem.detail.output).toEqual({ ok: true });
    expect(AgentTimelineItemPayloadSchema.safeParse(hugeKeyItem).success).toBe(true);

    const denseMap: Record<string, string> = {};
    for (let index = 0; index < 5_000; index += 1) {
      denseMap[`k${index}`] = "v".repeat(50);
    }
    const denseItem = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "dense",
      name: "query",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: denseMap },
    });
    if (denseItem.type !== "tool_call" || denseItem.detail.type !== "unknown") {
      throw new Error("shape");
    }
    expect(serializedBytes(denseItem)).toBeLessThanOrEqual(64 * 1024);
    const kept = Object.entries(denseItem.detail.output as Record<string, string>);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(5_000);
    expect(kept.every(([, val]) => val.length === 50)).toBe(true);
    expect(limitAgentTimelineItemContent(denseItem)).toBe(denseItem);
  });

  test("preserves intact tool_call.images when detail and metadata exceed the 64 KiB budget", () => {
    const images = [
      {
        source: `/tmp/paseo-attachments/${"a".repeat(64)}.png`,
        mimeType: "image/png",
        alt: "Rendered diagram",
      },
      {
        source: `/tmp/paseo-attachments/${"b".repeat(64)}.webp`,
        mimeType: "image/webp",
      },
    ];
    const limited = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "img-budget-1",
      name: "read",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/tmp/diagram.png", content: "x".repeat(90_000) },
      metadata: { trace: "m".repeat(30_000) },
      images,
    });
    if (limited.type !== "tool_call") throw new Error("expected tool_call");
    expect(serializedBytes(limited)).toBeLessThanOrEqual(64 * 1024);
    expect(AgentTimelineItemPayloadSchema.safeParse(limited).success).toBe(true);
    expect(limited.images).toEqual(images);
    expect(limitAgentTimelineItemContent(limited)).toBe(limited);
  });

  test("truncates extreme image alt or drops trailing images whole without slicing source or mimeType", () => {
    const source = `/tmp/paseo-attachments/${"c".repeat(64)}.png`;
    const withHugeAlt = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "img-huge-alt",
      name: "capture",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: source },
      images: [{ source, mimeType: "image/png", alt: "A".repeat(80_000) }],
    });
    if (withHugeAlt.type !== "tool_call") throw new Error("expected tool_call");
    expect(serializedBytes(withHugeAlt)).toBeLessThanOrEqual(64 * 1024);
    expect(AgentTimelineItemPayloadSchema.safeParse(withHugeAlt).success).toBe(true);
    expect(withHugeAlt.images).toHaveLength(1);
    expect(withHugeAlt.images?.[0]?.source).toBe(source);
    expect(withHugeAlt.images?.[0]?.mimeType).toBe("image/png");
    expect(withHugeAlt.images?.[0]?.alt?.length ?? 0).toBeLessThan(80_000);

    const manyImages = Array.from({ length: 1_000 }, (_, index) => ({
      source: `/tmp/paseo-attachments/${String(index).padStart(64, "0")}.png`,
      mimeType: "image/png",
    }));
    const withManyImages = limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "img-many",
      name: "capture",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/tmp/batch" },
      images: manyImages,
    });
    if (withManyImages.type !== "tool_call") throw new Error("expected tool_call");
    expect(serializedBytes(withManyImages)).toBeLessThanOrEqual(64 * 1024);
    expect(AgentTimelineItemPayloadSchema.safeParse(withManyImages).success).toBe(true);
    expect(withManyImages.images && withManyImages.images.length).toBeGreaterThan(0);
    expect(withManyImages.images && withManyImages.images.length).toBeLessThan(1_000);
    for (let i = 0; i < (withManyImages.images?.length ?? 0); i += 1) {
      expect(withManyImages.images?.[i]).toEqual(manyImages[i]);
    }
  });
});
