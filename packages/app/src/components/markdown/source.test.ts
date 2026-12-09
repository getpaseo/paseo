import { describe, expect, it } from "vitest";
import {
  applyMarkdownEdits,
  PENDING_MARKDOWN_IMAGE,
  prepareMarkdownSource,
  type MarkdownSourceEdit,
} from "./source";

/** Exact pre-optimization edit application loop from source.ts. */
function applyMarkdownEditsBaseline(source: string, edits: readonly MarkdownSourceEdit[]): string {
  let result = source;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

describe("applyMarkdownEdits", () => {
  it("returns the original string for zero edits", () => {
    const source = "hello world";
    expect(applyMarkdownEdits(source, [])).toBe(source);
  });

  it("handles a single edit at start, middle, end, deletion, and insertion", () => {
    const cases: { source: string; edit: MarkdownSourceEdit }[] = [
      { source: "abcdef", edit: { start: 0, end: 2, text: "XY" } },
      { source: "abcdef", edit: { start: 2, end: 4, text: "ZZZ" } },
      { source: "abcdef", edit: { start: 4, end: 6, text: "!" } },
      { source: "abcdef", edit: { start: 0, end: 6, text: "" } },
      { source: "abcdef", edit: { start: 0, end: 0, text: "PRE:" } },
      { source: "abcdef", edit: { start: 6, end: 6, text: ":POST" } },
      { source: "", edit: { start: 0, end: 0, text: "inserted" } },
    ];
    for (const { source, edit } of cases) {
      expect(applyMarkdownEdits(source, [edit])).toBe(applyMarkdownEditsBaseline(source, [edit]));
    }
  });

  it("handles adjacent edits and start/end-of-string edits", () => {
    const source = "0123456789";
    const edits: MarkdownSourceEdit[] = [
      { start: 0, end: 2, text: "[A]" },
      { start: 2, end: 5, text: "[B]" },
      { start: 5, end: 5, text: "<INS>" },
      { start: 5, end: 8, text: "" },
      { start: 8, end: 10, text: "[C]" },
      { start: 10, end: 10, text: "<END>" },
    ];
    // Note: index 5 has both {5,5} and {5,8} (same start offset), exercising overlap fallback.
    expect(applyMarkdownEdits(source, edits)).toBe(applyMarkdownEditsBaseline(source, edits));

    // Strictly adjacent non-overlapping edits (fast forward pass).
    const adjacent: MarkdownSourceEdit[] = [
      { start: 0, end: 2, text: "AA" },
      { start: 2, end: 5, text: "BBB" },
      { start: 5, end: 8, text: "" },
      { start: 8, end: 10, text: "CC" },
      { start: 10, end: 10, text: "!" },
    ];
    expect(applyMarkdownEdits(source, adjacent)).toBe(applyMarkdownEditsBaseline(source, adjacent));
    expect(applyMarkdownEdits(source, adjacent.toReversed())).toBe(
      applyMarkdownEditsBaseline(source, adjacent.toReversed()),
    );
  });

  it("handles unsorted and many non-overlapping edits without mutating the input array", () => {
    const source = "a".repeat(20_000);
    const edits: MarkdownSourceEdit[] = [];
    for (let i = 0; i < 2000; i++) {
      const pos = i * 10;
      edits.push({ start: pos, end: pos + 3, text: `[${i}]` });
    }
    const shuffled = edits.slice();
    // Deterministic Fisher-Yates shuffle
    let seed = 42;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(nextRand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const snapshot = shuffled.slice();

    const expected = applyMarkdownEditsBaseline(source, shuffled);
    expect(applyMarkdownEdits(source, shuffled)).toBe(expected);
    expect(shuffled).toEqual(snapshot);
  });

  it("matches baseline byte-for-byte on overlapping edits and same-start ties", () => {
    const source = "hello &amp;\n![img](a.png)\nworld &amp;";
    const overlapping: MarkdownSourceEdit[] = [
      { start: 11, end: 12, text: "\n\n" },
      { start: 25, end: 26, text: "\n\n" },
      { start: 0, end: 12, text: "hello \\&\n" },
      { start: 25, end: 37, text: "\nworld \\&" },
      { start: 12, end: 25, text: "img" },
    ];
    expect(applyMarkdownEdits(source, overlapping)).toBe(
      applyMarkdownEditsBaseline(source, overlapping),
    );

    const sameStartInsertions: MarkdownSourceEdit[] = [
      { start: 5, end: 5, text: "FIRST" },
      { start: 5, end: 5, text: "SECOND" },
      { start: 0, end: 0, text: "A" },
      { start: 0, end: 0, text: "B" },
    ];
    expect(applyMarkdownEdits("0123456789", sameStartInsertions)).toBe(
      applyMarkdownEditsBaseline("0123456789", sameStartInsertions),
    );
  });

  it("matches baseline across randomized edit workloads", () => {
    let seed = 1337;
    const rand = (max: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % max;
    };

    for (let trial = 0; trial < 40; trial++) {
      const length = 50 + rand(200);
      const source = Array.from({ length }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
      const edits: MarkdownSourceEdit[] = [];
      let pos = rand(5);
      while (pos < length) {
        const span = rand(4);
        const end = Math.min(length, pos + span);
        edits.push({ start: pos, end, text: rand(3) === 0 ? "" : `<${pos}:${end}>` });
        pos = end + rand(6);
      }
      // Shuffle half the trials
      if (trial % 2 === 1) {
        for (let i = edits.length - 1; i > 0; i--) {
          const j = rand(i + 1);
          [edits[i], edits[j]] = [edits[j], edits[i]];
        }
      }
      expect(applyMarkdownEdits(source, edits)).toBe(applyMarkdownEditsBaseline(source, edits));
    }
  });
});

describe("prepareMarkdownSource", () => {
  it("applies workspace hover titles, images, tables, entities, and spoiler escapes accurately", () => {
    const source = [
      "Intro paragraph before table with [link](/repo/src/index.ts) and AT&amp;T and ||spoiler||.",
      "| A | B | C |",
      "| --- | --- | --- |",
      "| 1 || 3 |",
      "",
      "![Local](shots/a.png)",
      "![Pending](shots/b.png)",
      "![Missing](shots/c.png)",
      "![Remote](https://example.com/d.png)",
    ].join("\n");

    const prepared = prepareMarkdownSource(source, "/repo");
    const urls = new Map([["shots/a.png", "https://cdn.example/a.png"]]);
    const unavailable = new Set(["shots/c.png"]);
    const pending = new Set(["shots/b.png"]);

    const rendered = prepared.render(urls, unavailable, pending);
    expect(rendered).toContain('[link](/repo/src/index.ts "src/index.ts")');
    expect(rendered).toContain("AT\\&T");
    expect(rendered).toContain("\\|\\|spoiler\\|\\|");
    expect(rendered).toContain("| 1 | | 3 |");
    expect(rendered).toContain("![Local](<https://cdn.example/a.png>)");
    expect(rendered).toContain(`![Pending](<${PENDING_MARKDOWN_IMAGE}>)`);
    expect(rendered).toContain("\nMissing\n");
    expect(rendered).toContain("![Remote](https://example.com/d.png)");

    // Repeated render() calls with updated image states must not mutate internal edits.
    const secondUrls = new Map([
      ["shots/a.png", "https://cdn.example/a.png"],
      ["shots/b.png", "https://cdn.example/b.png"],
    ]);
    const rerendered = prepared.render(secondUrls, unavailable, new Set());
    expect(rerendered).toContain("![Pending](<https://cdn.example/b.png>)");
    expect(rerendered).not.toContain(PENDING_MARKDOWN_IMAGE);
  });

  it("preserves math ranges across inline math, display math, tables, links, and entities", () => {
    const sections: string[] = [];
    for (let i = 0; i < 60; i++) {
      sections.push(
        [
          `Section ${i}: math $a_{${i}} || b_{${i}} &amp; [x](/repo/f${i}.ts)$ and prose [ok](/repo/ok${i}.ts) &amp; ||bar||.`,
          "",
          `$$`,
          `x_${i} = \\frac{1}{2} || y_${i}`,
          `$$`,
          "",
          `| Col1 | Col2 | Col3 |`,
          `| --- | --- | --- |`,
          `| $p &amp; q$ || &amp; |`,
          "",
        ].join("\n"),
      );
    }
    const source = sections.join("\n");
    const rendered = prepareMarkdownSource(source, "/repo").render();

    // Math interiors stay untouched
    expect(rendered).toContain("$a_{0} || b_{0} &amp; [x](/repo/f0.ts)$");
    expect(rendered).toContain("$a_{59} || b_{59} &amp; [x](/repo/f59.ts)$");
    expect(rendered).toContain("x_0 = \\frac{1}{2} || y_0");
    // Prose outside math gets adapted
    expect(rendered).toContain('[ok](/repo/ok0.ts "ok0.ts") \\& \\|\\|bar\\|\\|.');
    expect(rendered).toContain('[ok](/repo/ok59.ts "ok59.ts") \\& \\|\\|bar\\|\\|.');
    // Table cells: &amp; inside $p &amp; q$ untouched, adjacent cell delimiter || outside math gets spaced, &amp; outside math decoded
    expect(rendered).toContain("| $p &amp; q$ | | \\& |");
  });

  it("drops unsafe destinations in https-only mode while preserving inner edits", () => {
    const source =
      "See [AT&amp;T](javascript:alert(1)), [safe](https://example.com/ok), and [![alt](local.png)](ftp://bad.test).";
    const rendered = prepareMarkdownSource(source, undefined, {
      destinations: "https",
    }).render();
    expect(rendered).toBe("See AT\\&T, [safe](https://example.com/ok), and alt.");
  });

  it("preserves exact behavior when standalone image split overlaps adjacent text edits", () => {
    const source = "hello &amp;\n![img](a.png)\nworld &amp;";
    const rendered = prepareMarkdownSource(source).render();
    expect(rendered).toBe("hello \\&\n\nimg\nworld \\&;");
  });
});
