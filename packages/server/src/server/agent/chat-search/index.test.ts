import { expect, it } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { searchTimeline } from "./index.js";
import { normalizeSearchText } from "./search-text.js";
import { projectTimelineRows } from "../timeline-projection.js";

function rows(items: AgentTimelineItem[]) {
  return items.map((item, index) => ({ item, seq: index + 1, timestamp: "2026-09-12T00:00:00Z" }));
}

it("returns source locations for formatted assistant text and literal user text", async () => {
  const result = await searchTimeline({
    rows: rows([
      { type: "user_message", text: "hello **world**" },
      { type: "assistant_message", text: "İ😀hello **world** and hello *world*" },
      {
        type: "assistant_message",
        text: "[hello &amp; world](https://example.com)",
        messageId: "separate",
      },
    ]),
    query: "hello world",
  });
  expect(result).toEqual({
    locations: [{ seq: 2, role: "assistant", count: 2 }],
    nextCursor: null,
  });
});

it("finds code and literal punctuation without searching tools, reasoning, or task state", async () => {
  const result = await searchTimeline({
    rows: rows([
      { type: "assistant_message", text: "```ts\nconst value = 'a.b';\n```" },
      { type: "reasoning", text: "a.b" },
      { type: "todo", items: [{ text: "a.b", completed: false }] },
      { type: "user_message", text: "axb" },
      { type: "user_message", text: "a.b" },
    ]),
    query: "a.b",
  });
  expect(result.locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
    { seq: 5, role: "user", count: 1 },
  ]);
});

it("bounds results and resumes without losing locations", async () => {
  const source = rows(
    Array.from({ length: 202 }, () => ({ type: "user_message", text: "target" })),
  );
  const first = await searchTimeline({ rows: source, query: "target" });
  expect(first.locations).toHaveLength(200);
  expect(first.nextCursor).toBe(200);
  const second = await searchTimeline({ rows: source, query: "target", cursor: first.nextCursor! });
  expect(second).toEqual({
    locations: [
      { seq: 201, role: "user", count: 1 },
      { seq: 202, role: "user", count: 1 },
    ],
    nextCursor: null,
  });
});

it("finds ordinary Markdown entities and line breaks without requiring identical parsers", async () => {
  const source = rows([{ type: "assistant_message", text: "hello &amp; **world**\nnext line" }]);
  expect((await searchTimeline({ rows: source, query: "hello & world" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: "world next" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
});

it("counts occurrences per rendered block rather than across block boundaries", async () => {
  const source = rows([
    { type: "assistant_message", text: "target one\n\ntarget two\n\n- target three\n- end target" },
    { type: "user_message", text: "TARGET target" },
  ]);
  expect((await searchTimeline({ rows: source, query: "target" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 4 },
    { seq: 2, role: "user", count: 2 },
  ]);
  expect((await searchTimeline({ rows: source, query: "end target" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: "two target" })).locations).toEqual([]);
  // Rendered text never runs from the end of one block into the start of the next, so
  // neither does a match, however contiguous the Markdown source looks.
  expect((await searchTimeline({ rows: source, query: "one target" })).locations).toEqual([]);
});

it("decodes all supported HTML entities in a single pass in normalizeSearchText", () => {
  expect(
    normalizeSearchText("A&amp;B &lt;Tag&gt; &quot;Q&quot; &#39;S&#39; &apos;P&apos; X&nbsp;Y"),
  ).toBe(`a&b <tag> "q" 's' 'p' x y`);
  expect(normalizeSearchText("plain TEXT without ampersands")).toBe(
    "plain text without ampersands",
  );
  expect(normalizeSearchText("https://example.com?a=1&b=2&mdash;")).toBe(
    "https://example.com?a=1&b=2&mdash;",
  );
  // Single-pass decoding does not double-decode &amp;lt; into <.
  expect(normalizeSearchText("&amp;lt;")).toBe("&lt;");
});

it("matches decoded HTML entities in assistant Markdown and preserves literal entities in user text", async () => {
  const source = rows([
    {
      type: "assistant_message",
      text: "Check &lt;Config&gt; &quot;prod&quot; &#39;ok&#39; &apos;yes&apos; a&nbsp;b &amp; done",
    },
    {
      type: "user_message",
      text: "Literal &lt;Config&gt; &quot;prod&quot; &amp; raw",
    },
  ]);

  expect((await searchTimeline({ rows: source, query: "<config>" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: '"prod"' })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: "'ok' 'yes'" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: "a b &" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  // User text is matched literally (not Markdown-decoded), so "<config>" does not match seq 2.
  expect((await searchTimeline({ rows: source, query: "literal" })).locations).toEqual([
    { seq: 2, role: "user", count: 1 },
  ]);
});

it("preserves exact Unicode RegExp semantics and non-overlapping counts", async () => {
  const source = rows([
    // U+0130 (İ) lowercases to "i\u0307" in JS, but /i/giu must NOT match it.
    { type: "assistant_message", text: "İ" },
    { type: "user_message", text: "İ" },
    // U+017F (ſ, long s) does not lowercase to "s", but /s/giu MUST match it.
    // Note: mayContainQuery prefilters with lowercased terms, so include an 's' to reach countMatches.
    { type: "user_message", text: "s ſ S" },
    // Non-overlapping repeated substrings.
    { type: "user_message", text: "aaa aaaa AAAAA" },
    // Multi-term Unicode + regex metacharacters.
    { type: "assistant_message", text: "Crème   **café** (v1.0) [ok]\n\nnext\tblock" },
  ]);

  expect((await searchTimeline({ rows: source, query: "i" })).locations).toEqual([]);
  expect((await searchTimeline({ rows: source, query: "s" })).locations).toEqual([
    { seq: 3, role: "user", count: 3 },
  ]);
  expect((await searchTimeline({ rows: source, query: "aa" })).locations).toEqual([
    { seq: 4, role: "user", count: 5 },
  ]);
  expect((await searchTimeline({ rows: source, query: "crème café (v1.0)" })).locations).toEqual([
    { seq: 5, role: "assistant", count: 1 },
  ]);
});

it("ignores empty Markdown blocks and counts code blocks, inline code, and breaks accurately", async () => {
  const source = rows([
    {
      type: "assistant_message",
      messageId: "with-blocks",
      text: [
        "---",
        "",
        "```",
        "```",
        "",
        "![only-image](https://example.com/a.png)",
        "",
        "alpha `beta`  ",
        "gamma",
        "",
        "    indented beta",
        "",
        "```ts",
        "const beta = 1;",
        "```",
      ].join("\n"),
    },
    {
      type: "assistant_message",
      messageId: "empty-only",
      text: "---\n\n```\n```\n\n![](https://example.com/empty.png)",
    },
  ]);

  expect((await searchTimeline({ rows: source, query: "beta" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 3 },
  ]);
  expect((await searchTimeline({ rows: source, query: "beta gamma" })).locations).toEqual([
    { seq: 1, role: "assistant", count: 1 },
  ]);
  expect((await searchTimeline({ rows: source, query: "gamma indented" })).locations).toEqual([]);
  expect((await searchTimeline({ rows: source, query: "empty" })).locations).toEqual([]);
});

it("produces exact equivalence with baseline across mixed Markdown, entities, and pagination", async () => {
  const MarkdownIt = (await import("markdown-it")).default;
  const baselineMd = new MarkdownIt({ html: false });
  const baselineEntityDecodings: readonly (readonly [RegExp, string])[] = [
    [/&amp;/g, "&"],
    [/&lt;/g, "<"],
    [/&gt;/g, ">"],
    [/&quot;/g, '"'],
    [/&#39;/g, "'"],
    [/&apos;/g, "'"],
    [/&nbsp;/g, " "],
  ];
  const baselineNormalize = (raw: string) => {
    let haystack = raw;
    if (raw.includes("&")) {
      for (const [pattern, replacement] of baselineEntityDecodings) {
        if (pattern.test(haystack)) haystack = haystack.replace(pattern, replacement);
      }
    }
    return haystack.toLowerCase();
  };
  const baselineSearch = (
    inputRows: ReturnType<typeof rows>,
    query: string,
    cursor = 0,
    pageSize = 200,
  ) => {
    const locations: { seq: number; role: "user" | "assistant"; count: number }[] = [];
    if (!query.trim()) return { locations, nextCursor: null };
    const source = query
      .trim()
      .split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+");
    const pattern = new RegExp(source, "giu");
    const terms = query
      .trim()
      .split(/\s+/)
      .map((t) => t.toLowerCase());
    const projected = projectTimelineRows({ rows: inputRows, mode: "projected" });
    for (const entry of projected) {
      if (entry.seqEnd <= cursor) continue;
      const item = entry.item;
      if (item.type !== "user_message" && item.type !== "assistant_message") continue;
      const raw = item.text.includes("\r") ? item.text.replace(/\r/g, "") : item.text;
      const folded = baselineNormalize(raw);
      if (!terms.every((t) => folded.includes(t))) continue;
      const blocks =
        item.type === "assistant_message" && /[^a-zA-Z0-9 ]/.test(raw)
          ? baselineMd
              .parse(raw, {})
              .map((token) => {
                if (token.type === "inline") {
                  return (token.children ?? [])
                    .map((child) => {
                      if (child.type === "text" || child.type === "code_inline")
                        return child.content;
                      if (child.type === "softbreak" || child.type === "hardbreak") return "\n";
                      return "";
                    })
                    .join("");
                }
                if (token.type === "fence" || token.type === "code_block") return token.content;
                return "";
              })
              .filter(Boolean)
          : [raw];
      let count = 0;
      for (const block of blocks) {
        for (const _ of block.matchAll(pattern)) count += 1;
      }
      if (!count) continue;
      if (locations.length === pageSize) {
        return { locations, nextCursor: locations[pageSize - 1]!.seq };
      }
      locations.push({
        seq: entry.seqEnd,
        role: item.type === "user_message" ? "user" : "assistant",
        count,
      });
    }
    return { locations, nextCursor: null };
  };

  const corpus = rows([
    {
      type: "assistant_message",
      text: "Hello &amp; **world**\r\nSecond line with `world` &lt;ok&gt;\n\n```\nworld world\n```",
    },
    { type: "user_message", text: "Plain WORLD world &amp; friends" },
    { type: "assistant_message", messageId: "a1", text: "Plain single line world WORLD" },
    {
      type: "assistant_message",
      messageId: "a2",
      text: "İ😀 café &quot;world&quot; &#39;s&#39; ſ",
    },
    { type: "reasoning", text: "world should be skipped" },
    { type: "user_message", text: "aaa aaaa (a.b) [c]" },
    { type: "assistant_message", text: "---\n\n```\n```\n\n- item &nbsp;one\n- item two" },
  ]);

  for (const query of [
    "world",
    "hello & world",
    "world second",
    "café",
    "s",
    "i",
    "aa",
    "(a.b)",
    "item one",
    "   ",
  ]) {
    expect(await searchTimeline({ rows: corpus, query })).toEqual(baselineSearch(corpus, query));
    expect(await searchTimeline({ rows: corpus, query, pageSize: 2 })).toEqual(
      baselineSearch(corpus, query, 0, 2),
    );
    expect(await searchTimeline({ rows: corpus, query, cursor: 2, pageSize: 2 })).toEqual(
      baselineSearch(corpus, query, 2, 2),
    );
  }
});
