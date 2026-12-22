import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import { createMarkdownSourcePreparer } from "./source";

function createCountingPreparer(cacheSize?: number) {
  let parses = 0;
  const prepare = createMarkdownSourcePreparer({
    cacheSize,
    parse: (source, options) => {
      parses += 1;
      return fromMarkdown(source, options);
    },
  });
  return {
    prepare,
    parsesFor(source: string, workspaceRoot?: string, options?: Parameters<typeof prepare>[2]) {
      const before = parses;
      const rendered = prepare(source, workspaceRoot, options).render();
      return { parses: parses - before, rendered };
    },
  };
}

describe("parser fast path", () => {
  it.each([
    "a < b and c <= d",
    "x && y & z",
    "R&D, AT&T & friends &",
    "value <- next -> done",
    "[docs](https://example.com/a?x=1&y=2)",
    "one\ntwo\n:-",
  ])("returns %j as written without parsing it", (source) => {
    const { parsesFor } = createCountingPreparer();
    expect(parsesFor(source, "/repo")).toEqual({ parses: 0, rendered: source });
  });

  it("parses once when a tag turns out to be code", () => {
    const { parsesFor } = createCountingPreparer();
    const source = "Use `Array<string>` here";
    expect(parsesFor(source)).toEqual({ parses: 1, rendered: source });
  });

  it("still converts real HTML", () => {
    const { parsesFor } = createCountingPreparer();
    expect(parsesFor("a <b>bold</b> move").rendered).toBe("a **bold** move");
  });

  it("still decodes character references", () => {
    const { parsesFor } = createCountingPreparer();
    expect(parsesFor("a &amp; b &#47; c").rendered).toBe("a \\& b \\/ c");
  });

  it("separates a table from the paragraph above it", () => {
    const { parsesFor } = createCountingPreparer();
    expect(parsesFor("intro\n|a|\n|-|").rendered).toBe("intro\n\n|a|\n|-|");
    expect(parsesFor("R&D\nhead\n:-").rendered).toBe("R&D\n\nhead\n:-");
  });

  it("drops an email destination from https-only Markdown", () => {
    const { parsesFor } = createCountingPreparer();
    const source = "<a@example.com> & co";
    expect(parsesFor(source, undefined, { destinations: "https" }).rendered).toBe(
      "a@example.com & co",
    );
  });
});

describe("prepared source cache", () => {
  const source = "R&amp;D";

  it("adapts the same source once", () => {
    const { prepare, parsesFor } = createCountingPreparer();
    const first = prepare(source, "/repo");
    expect(prepare(source, "/repo")).toBe(first);
    expect(parsesFor(source, "/repo").parses).toBe(0);
  });

  it("keeps a result for each input that can change it", () => {
    const { prepare } = createCountingPreparer();
    const inputs: Parameters<typeof prepare>[] = [
      [source],
      [`${source}!`],
      [source, "/repo"],
      [source, "/other"],
      [source, "/repo", { supportsSvg: false }],
      [source, "/repo", { destinations: "https" }],
      [source, "/repo", { commandNames: new Set(["review"]) }],
      [source, "/repo", { commandNames: new Set(["commit"]) }],
      [source, "/repo", { forgeReferencePattern: "#\\d+" }],
    ];
    const results = inputs.map((input) => prepare(...input));
    expect(new Set(results).size).toBe(inputs.length);
  });

  it("matches command names by content, not by set identity", () => {
    const { prepare } = createCountingPreparer();
    const first = prepare(source, "/repo", { commandNames: new Set(["review"]) });
    expect(prepare(source, "/repo", { commandNames: new Set(["review"]) })).toBe(first);
  });

  it("evicts the least recently used source when full", () => {
    const { prepare } = createCountingPreparer(2);
    const a = prepare("a");
    const b = prepare("b");
    expect(prepare("a")).toBe(a);
    prepare("c");
    expect(prepare("a")).toBe(a);
    expect(prepare("b")).not.toBe(b);
  });

  it("leaves uncached text out, so it cannot push out settled messages", () => {
    const { prepare } = createCountingPreparer(1);
    const settled = prepare("settled");
    const streaming = prepare("streaming", undefined, { cache: false });
    expect(prepare("streaming", undefined, { cache: false })).not.toBe(streaming);
    expect(prepare("settled")).toBe(settled);
  });
});
