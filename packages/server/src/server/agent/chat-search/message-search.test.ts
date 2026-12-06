import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { searchTimeline } from "./index.js";
import {
  buildMatchPreview,
  MessageSearchAbortedError,
  searchAgentMessages,
  type MessageSearchHistory,
} from "./message-search.js";

function at(minute: number): string {
  return new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString();
}

function history(
  epoch: string,
  messages: Array<{ item: AgentTimelineItem; minute: number }>,
): MessageSearchHistory {
  return {
    epoch,
    rows: messages.map(({ item, minute }, index) => ({
      item,
      seq: index + 1,
      timestamp: at(minute),
    })),
  };
}

function reader(histories: Record<string, MessageSearchHistory | null>) {
  const reads: string[] = [];
  return {
    reads,
    readHistory: async (agentId: string) => {
      reads.push(agentId);
      return histories[agentId] ?? null;
    },
  };
}

describe("searchAgentMessages", () => {
  it("returns matching messages from every agent, newest first, with their timeline positions", async () => {
    const histories = reader({
      alpha: history("epoch-a", [
        { item: { type: "user_message", text: "Fix the login redirect" }, minute: 1 },
        { item: { type: "assistant_message", text: "The **login** flow now works." }, minute: 2 },
        { item: { type: "user_message", text: "Unrelated" }, minute: 3 },
      ]),
      beta: history("epoch-b", [
        { item: { type: "user_message", text: "Why does login fail on Safari?" }, minute: 5 },
      ]),
    });

    const result = await searchAgentMessages({
      query: "login",
      candidates: [
        { agentId: "alpha", lastActivityAt: Date.parse(at(3)) },
        { agentId: "beta", lastActivityAt: Date.parse(at(5)) },
      ],
      limit: 10,
      readHistory: histories.readHistory,
    });

    expect(result.limited).toBe(false);
    expect(result.hits).toEqual([
      {
        agentId: "beta",
        epoch: "epoch-b",
        seq: 1,
        role: "user",
        timestamp: at(5),
        preview: "Why does login fail on Safari?",
        matches: [{ start: 9, length: 5 }],
      },
      {
        agentId: "alpha",
        epoch: "epoch-a",
        seq: 2,
        role: "assistant",
        timestamp: at(2),
        // Markdown syntax is not part of what the reader sees, so the preview leaves it out.
        preview: "The login flow now works.",
        matches: [{ start: 4, length: 5 }],
      },
      {
        agentId: "alpha",
        epoch: "epoch-a",
        seq: 1,
        role: "user",
        timestamp: at(1),
        preview: "Fix the login redirect",
        matches: [{ start: 8, length: 5 }],
      },
    ]);
  });

  it("finds the same messages chat find lands on", async () => {
    const source = history("epoch", [
      { item: { type: "user_message", text: "hello **world**" }, minute: 1 },
      { item: { type: "assistant_message", text: "hello **world** and hello *world*" }, minute: 2 },
      { item: { type: "reasoning", text: "hello world" }, minute: 3 },
      { item: { type: "assistant_message", text: "a\n\nhello\nworld" }, minute: 4 },
    ]);
    const chatFind = await searchTimeline({ rows: source.rows, query: "hello world" });
    const result = await searchAgentMessages({
      query: "hello world",
      candidates: [{ agentId: "agent", lastActivityAt: Date.parse(at(4)) }],
      limit: 10,
      readHistory: async () => source,
    });
    expect(
      result.hits.map(({ seq, role }) => ({ seq, role })).sort((a, b) => a.seq - b.seq),
    ).toEqual(chatFind.locations.map(({ seq, role }) => ({ seq, role })));
  });

  it("keeps the newest matches and stops before agents that cannot hold a newer one", async () => {
    const histories = reader({
      recent: history("e1", [
        { item: { type: "user_message", text: "deploy one" }, minute: 50 },
        { item: { type: "user_message", text: "deploy two" }, minute: 51 },
      ]),
      middle: history("e2", [{ item: { type: "user_message", text: "deploy three" }, minute: 40 }]),
      old: history("e3", [{ item: { type: "user_message", text: "deploy four" }, minute: 10 }]),
    });

    const result = await searchAgentMessages({
      query: "deploy",
      candidates: [
        { agentId: "old", lastActivityAt: Date.parse(at(10)) },
        { agentId: "middle", lastActivityAt: Date.parse(at(40)) },
        { agentId: "recent", lastActivityAt: Date.parse(at(51)) },
      ],
      limit: 2,
      readHistory: histories.readHistory,
    });

    expect(result.hits.map((hit) => hit.preview)).toEqual(["deploy two", "deploy one"]);
    expect(result.limited).toBe(true);
    // `middle` was older than both hits already held, so neither it nor `old` was read.
    expect(histories.reads).toEqual(["recent"]);
  });

  it("reads past an agent with fewer matches until the limit's oldest hit is reached", async () => {
    const histories = reader({
      recent: history("e1", [{ item: { type: "user_message", text: "deploy one" }, minute: 50 }]),
      middle: history("e2", [{ item: { type: "user_message", text: "deploy two" }, minute: 40 }]),
      old: history("e3", [{ item: { type: "user_message", text: "deploy three" }, minute: 10 }]),
    });

    const result = await searchAgentMessages({
      query: "deploy",
      candidates: [
        { agentId: "recent", lastActivityAt: Date.parse(at(50)) },
        { agentId: "middle", lastActivityAt: Date.parse(at(40)) },
        { agentId: "old", lastActivityAt: Date.parse(at(10)) },
      ],
      limit: 2,
      readHistory: histories.readHistory,
    });

    expect(result.hits.map((hit) => hit.preview)).toEqual(["deploy one", "deploy two"]);
    expect(histories.reads).toEqual(["recent", "middle"]);
    expect(result.limited).toBe(true);
  });

  it("skips agents without stored history and returns nothing for a blank query", async () => {
    const histories = reader({ missing: null });
    const candidates = [{ agentId: "missing", lastActivityAt: 1 }];
    expect(await searchAgentMessages({ query: "x", candidates, limit: 5, ...histories })).toEqual({
      hits: [],
      limited: false,
    });
    expect(await searchAgentMessages({ query: "   ", candidates, limit: 5, ...histories })).toEqual(
      { hits: [], limited: false },
    );
    expect(histories.reads).toEqual(["missing"]);
  });

  it("stops when its signal aborts", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      searchAgentMessages({
        query: "x",
        candidates: [{ agentId: "a", lastActivityAt: 1 }],
        limit: 5,
        readHistory: async () => null,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(MessageSearchAbortedError);
  });
});

describe("buildMatchPreview", () => {
  it("keeps short text whole and marks every occurrence", () => {
    expect(buildMatchPreview({ blocks: ["Retry the retry loop"] }, "retry")).toEqual({
      preview: "Retry the retry loop",
      matches: [
        { start: 0, length: 5 },
        { start: 10, length: 5 },
      ],
    });
  });

  it("keeps the start of a message whose match is near it", () => {
    expect(buildMatchPreview({ blocks: ["Retry the refund webhook"] }, "refund")).toEqual({
      preview: "Retry the refund webhook",
      matches: [{ start: 10, length: 6 }],
    });
  });

  it("brings a later match within reach of a narrow row that also shows a badge", () => {
    // About thirty characters fit beside an Archived badge on a 360 dp phone.
    const result = buildMatchPreview(
      { blocks: ["Notes on: Legacy two: schedule the velvet cipher audit for Friday"] },
      "velvet cipher audit",
    )!;
    expect(result.preview).toBe("…schedule the velvet cipher audit for Friday");
    expect(result.matches[0]!.start).toBeLessThanOrEqual(16);
  });

  it("starts shortly before a late match on a word boundary and collapses whitespace", () => {
    const filler = "word ".repeat(40);
    const result = buildMatchPreview(
      { blocks: [`${filler}the\n\n  needle   is here`, "next block"] },
      "needle is",
    )!;
    expect(result.preview.startsWith("…")).toBe(true);
    expect(result.preview).toContain("the needle is here next block");
    const [match] = result.matches;
    expect(result.preview.slice(match!.start, match!.start + match!.length)).toBe("needle is");
    // The match sits near the start of the line, so a one-line row shows it.
    expect(match!.start).toBeLessThanOrEqual(17);
  });

  it("ends long text with an ellipsis and never splits a surrogate pair", () => {
    const text = `target ${"😀".repeat(200)}`;
    const result = buildMatchPreview({ blocks: [text] }, "target")!;
    expect(result.preview.endsWith("…")).toBe(true);
    const body = result.preview.slice(0, -1);
    expect(body).toBe(body.toWellFormed());
  });
});
