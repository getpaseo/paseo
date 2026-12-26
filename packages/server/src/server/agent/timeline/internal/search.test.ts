import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { AgentTimeline } from "../index.js";
import { TIMELINE_CONTRACT_BACKENDS } from "../testing.js";

const scope = { agentId: "agent" };

describe.each(TIMELINE_CONTRACT_BACKENDS)("chat search over a $name backend", ({ create }) => {
  /** Searches a history holding `items` at seqs 1..n. */
  async function history(items: AgentTimelineItem[]) {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { entries: items.map((item) => ({ item })) });
    return (query: string, cursor?: number) => timeline.search(scope, { query, cursor });
  }

  it("returns source locations for formatted assistant text and literal user text", async () => {
    const search = await history([
      { type: "user_message", text: "hello **world**" },
      { type: "assistant_message", text: "İ😀hello **world** and hello *world*" },
      {
        type: "assistant_message",
        text: "[hello &amp; world](https://example.com)",
        messageId: "separate",
      },
    ]);
    expect(await search("hello world")).toMatchObject({
      locations: [{ seq: 2, role: "assistant", count: 2 }],
      nextCursor: null,
    });
  });

  it("finds code and literal punctuation without searching tools, reasoning, or task state", async () => {
    const search = await history([
      { type: "assistant_message", text: "```ts\nconst value = 'a.b';\n```" },
      { type: "reasoning", text: "a.b" },
      { type: "todo", items: [{ text: "a.b", completed: false }] },
      { type: "user_message", text: "axb" },
      { type: "user_message", text: "a.b" },
    ]);
    expect((await search("a.b")).locations).toEqual([
      { seq: 1, role: "assistant", count: 1 },
      { seq: 5, role: "user", count: 1 },
    ]);
  });

  it("bounds results and resumes without losing locations", async () => {
    const search = await history(
      Array.from({ length: 202 }, () => ({ type: "user_message", text: "target" })),
    );
    const first = await search("target");
    expect(first.locations).toHaveLength(200);
    expect(first.nextCursor).toBe(200);
    const second = await search("target", first.nextCursor!);
    expect(second).toMatchObject({
      locations: [
        { seq: 201, role: "user", count: 1 },
        { seq: 202, role: "user", count: 1 },
      ],
      nextCursor: null,
    });
  });

  it("finds ordinary Markdown entities and line breaks without requiring identical parsers", async () => {
    const search = await history([
      { type: "assistant_message", text: "hello &amp; **world**\nnext line" },
    ]);
    expect((await search("hello & world")).locations).toEqual([
      { seq: 1, role: "assistant", count: 1 },
    ]);
    expect((await search("world next")).locations).toEqual([
      { seq: 1, role: "assistant", count: 1 },
    ]);
  });

  it("counts occurrences per rendered block rather than across block boundaries", async () => {
    const search = await history([
      {
        type: "assistant_message",
        text: "target one\n\ntarget two\n\n- target three\n- end target",
      },
      { type: "user_message", text: "TARGET target" },
    ]);
    expect((await search("target")).locations).toEqual([
      { seq: 1, role: "assistant", count: 4 },
      { seq: 2, role: "user", count: 2 },
    ]);
    expect((await search("end target")).locations).toEqual([
      { seq: 1, role: "assistant", count: 1 },
    ]);
    expect((await search("two target")).locations).toEqual([]);
    // Rendered text never runs from the end of one block into the start of the next, so
    // neither does a match, however contiguous the Markdown source looks.
    expect((await search("one target")).locations).toEqual([]);
  });

  it("pages matches that sit far apart in a long history", async () => {
    const search = await history(
      Array.from({ length: 900 }, (_, index) => ({
        type: "user_message",
        text: index % 4 === 0 ? "needle" : "hay",
      })),
    );
    const first = await search("needle");
    const second = await search("needle", first.nextCursor!);

    const seqs = [...first.locations, ...second.locations].map((location) => location.seq);
    expect(seqs).toEqual(Array.from({ length: 225 }, (_, index) => index * 4 + 1));
    expect(second.nextCursor).toBeNull();
  });
});
