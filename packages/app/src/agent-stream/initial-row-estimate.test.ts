import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import { createInitialRowEstimates, estimateInitialStreamItemHeight } from "./initial-row-estimate";

// A 410dp phone column: 49 characters a line.
const PHONE_WIDTH = 410;

const TIMESTAMP = new Date(0);

function assistant(text: string): StreamItem {
  return { kind: "assistant_message", id: "a", text, timestamp: TIMESTAMP };
}

function user(text: string): StreamItem {
  return { kind: "user_message", id: "u", text, timestamp: TIMESTAMP };
}

function estimate(item: StreamItem, width = PHONE_WIDTH) {
  return estimateInitialStreamItemHeight(item, width);
}

describe("estimateInitialStreamItemHeight", () => {
  it("estimates a one-line message as one line and its chrome", () => {
    expect(estimate(assistant("ok"))).toBe(24 + 21);
    expect(estimate(user("ok"))).toBe(80 + 21);
  });

  it("wraps prose to the column, without capping a long message at a screenful", () => {
    const text = "a".repeat(2450);

    expect(estimate(assistant(text))).toBe(24 + 50 * 21);
    expect(estimate(assistant(text), 800)).toBe(24 + 25 * 21);
  });

  it("grows a short prompt line by line and every collapsed prompt to one height", () => {
    const prompt = (lines: number) => estimate(user("line\n".repeat(lines))) ?? 0;

    expect(prompt(11) - prompt(10)).toBe(21);
    expect(prompt(10_000)).toBe(prompt(12));
  });

  it("counts short lines and the gaps between markdown blocks", () => {
    const text = "## Summary\n\n- one\n- two\n- three\n\n\nDone.";

    expect(estimate(assistant(text))).toBe(24 + 5 * 21 + 2 * 12);
  });

  it("does not wrap code or table rows", () => {
    const longLine = "x".repeat(200);
    const code = `\`\`\`ts\n${longLine}\n\n${longLine}\n\`\`\``;
    const table = `| ${longLine} |\n| ${longLine} |`;

    expect(estimate(assistant(code))).toBe(24 + 24 + 3 * 21);
    expect(estimate(assistant(table))).toBe(24 + 2 * 21);
  });

  it("bounds the estimate of a very long message", () => {
    expect(estimate(assistant("line\n".repeat(10_000)))).toBe(24 + 4000);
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

    expect(estimate(pluginWithoutText)).toBe(240);
    expect(estimate(pluginWithLongSource)).toBe(400);
  });

  it("uses compact estimates for turn_summary, tool_call, and thought rows", () => {
    const summary = { kind: "turn_summary", id: "ts1" } as StreamItem;
    const tool = { kind: "tool_call", id: "tc1" } as StreamItem;
    const thought = { kind: "thought", id: "t1", text: "hmm" } as StreamItem;

    expect(estimate(summary)).toBe(32);
    expect(estimate(tool)).toBe(32);
    expect(estimate(thought)).toBe(32);
  });
});

describe("initial row measurements", () => {
  it("only reuses the same agent, width, row ID, kind and message length", () => {
    const estimates = createInitialRowEstimates(2);
    const item = assistant("ok");
    estimates.noteMeasured("a", PHONE_WIDTH, item, 93.125);
    expect(estimates.estimate("a", PHONE_WIDTH, assistant("ok"))).toBe(93.125);
    const otherRow = { ...item, id: "other" };
    const longer = assistant("longer");
    const otherKind = { ...user("ok"), id: item.id };
    expect(estimates.estimate("a", PHONE_WIDTH, otherRow)).toBe(estimate(otherRow));
    expect(estimates.estimate("b", PHONE_WIDTH, item)).toBe(estimate(item));
    expect(estimates.estimate("a", 500, item)).toBe(estimate(item, 500));
    expect(estimates.estimate("a", PHONE_WIDTH, longer)).toBe(estimate(longer));
    expect(estimates.estimate("a", PHONE_WIDTH, otherKind)).toBe(estimate(otherKind));
  });

  it("evicts old measurements and ignores zero-height layouts", () => {
    const estimates = createInitialRowEstimates(2);
    const item = assistant("ok");
    estimates.noteMeasured("a", PHONE_WIDTH, item, 52);
    estimates.noteMeasured("b", PHONE_WIDTH, item, 56);
    estimates.noteMeasured("b", PHONE_WIDTH, item, 0);
    estimates.noteMeasured("c", PHONE_WIDTH, item, 64);
    expect(estimates.estimate("a", PHONE_WIDTH, item)).toBe(estimate(item));
    expect(estimates.estimate("b", PHONE_WIDTH, item)).toBe(56);
    expect(estimates.estimate("c", PHONE_WIDTH, item)).toBe(64);
  });
});
