import { fromMarkdown } from "mdast-util-from-markdown";
import { toNativeLinkRecognition } from "react-native-enriched-markdown/src/utils/regexParser";
import { describe, expect, it, vi } from "vitest";
import { createForgeShorthand } from "@/git/forge-shorthand";
import { compileMarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import {
  applyMarkdownEdits,
  createMarkdownSourcePreparer,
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

  it("looks up cached multi-KB sources without JSON.stringify copying the markdown", () => {
    const { prepare } = createCountingPreparer();
    const bigSource = "Paragraph with `src/app.ts` and text.\n\n".repeat(400);
    const commands = new Set(["review", "commit"]);
    const first = prepare(bigSource, "/repo", { commandNames: commands });

    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      expect(prepare(bigSource, "/repo", { commandNames: commands })).toBe(first);
      expect(prepare(bigSource, "/repo", { commandNames: new Set(["commit", "review"]) })).toBe(
        first,
      );
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("avoids cache key collisions across delimiter characters and preserves matcher order", () => {
    const { prepare } = createCountingPreparer();
    const a = compileMarkdownMatcherPattern(/\bENG-\d+\b/);
    const b = compileMarkdownMatcherPattern(/\bOPS-\d+\b/);
    if (!a.ok || !b.ok) throw new Error("Expected valid matcher patterns");

    const inputs: Parameters<typeof prepare>[] = [
      [source, undefined, { forgeReferencePattern: "a|b" }],
      [source, "a", { forgeReferencePattern: "b" }],
      [source, "a|b", { forgeReferencePattern: undefined }],
      [source, "", { forgeReferencePattern: undefined }],
      [source, "/repo", { matcherPatterns: [a.pattern, b.pattern] }],
      [source, "/repo", { matcherPatterns: [b.pattern, a.pattern] }],
    ];
    const results = inputs.map((input) => prepare(...input));
    expect(new Set(results).size).toBe(inputs.length);
  });

  it("keeps the replacement variant cached when eviction deletes the same source's old bucket", () => {
    const { prepare } = createCountingPreparer(2);
    prepare(source, "/repo-a");
    prepare("other", "/repo-a");
    const repoBFirst = prepare(source, "/repo-b");
    const repoBSecond = prepare(source, "/repo-b");
    expect(repoBSecond).toBe(repoBFirst);
  });
});

describe("markdown matcher patterns", () => {
  const forgeReferencePattern = createForgeShorthand({
    forge: "github",
    remoteUrl: "https://github.com/getpaseo/paseo.git",
  })!.pattern;

  function compile(pattern: RegExp) {
    const result = compileMarkdownMatcherPattern(pattern);
    if (!result.ok) throw new Error(result.problem);
    return result.pattern;
  }

  // Each of the first three also fits the start of one of Paseo's own links below.
  const matcherPatterns = [/\bgroup\b/, /\bhttps\b/, /\bsrc\b/, /\bENG-\d+\b/].map(compile);
  const prose =
    "group/project#12 https://localhost/ENG-1 src/ENG-2.ts ENG-3 group src http://localhost/x";

  function recognized(options: Parameters<typeof prepareMarkdownSource>[2]) {
    const { text } = prepareMarkdownSource(prose, undefined, options).linkRecognition;
    return Array.from(prose.matchAll(text), (match) => match[0]);
  }

  it("keeps Paseo's references, URLs and paths ahead of matchers", () => {
    expect(recognized({ forgeReferencePattern, matcherPatterns })).toEqual([
      "group/project#12",
      "https://localhost/ENG-1",
      "src/ENG-2.ts",
      "ENG-3",
      "group",
      "src",
      "http://localhost/x",
    ]);
  });

  it("keeps https URLs and references ahead of matchers on https-only Markdown", () => {
    expect(recognized({ forgeReferencePattern, matcherPatterns, destinations: "https" })).toEqual([
      "group/project#12",
      "https://localhost/ENG-1",
      "src",
      "ENG-2",
      "ENG-3",
      "group",
      "src",
    ]);
  });

  it.each([
    ["host", undefined],
    ["host", forgeReferencePattern],
    ["https", undefined],
    ["https", forgeReferencePattern],
  ] as const)("reaches the native adapter enabled for %s destinations", (destinations, forge) => {
    const { linkRecognition } = prepareMarkdownSource(prose, undefined, {
      destinations,
      forgeReferencePattern: forge,
      matcherPatterns,
    });
    expect(toNativeLinkRecognition(linkRecognition).text).toMatchObject({
      pattern: linkRecognition.text.source,
      isDisabled: false,
      isDefault: false,
    });
  });

  it.each(["host", "https"] as const)(
    "reuses one %s regex across streamed frames while the matchers are unchanged",
    (destinations) => {
      const frame = (text: string) =>
        prepareMarkdownSource(text, undefined, {
          destinations,
          matcherPatterns: [compile(/\bENG-\d+\b/)],
          cache: false,
        }).linkRecognition.text;
      expect(frame("ENG-4")).toBe(frame("ENG-41 and more"));
    },
  );

  it("leaves Paseo's regex in place when there are no matchers", () => {
    const own = prepareMarkdownSource("a", undefined, { forgeReferencePattern });
    const empty = prepareMarkdownSource("b", undefined, {
      forgeReferencePattern,
      matcherPatterns: [],
    });
    expect(empty.linkRecognition.text).toBe(own.linkRecognition.text);
  });

  it("does not hand a cached source to a different list of matchers", () => {
    const textFor = (patterns: RegExp[]) =>
      prepareMarkdownSource("ENG-1 OPS-2", undefined, {
        matcherPatterns: patterns.map(compile),
      }).linkRecognition.text;
    expect("ENG-1 OPS-2".match(textFor([/\bENG-\d+\b/]))).toEqual(["ENG-1"]);
    expect("ENG-1 OPS-2".match(textFor([/\bOPS-\d+\b/]))).toEqual(["OPS-2"]);
  });

  it("tells Paseo's own links from the rest by the matched text", () => {
    const check = (destinations?: "https") =>
      prepareMarkdownSource(prose, undefined, {
        destinations,
        forgeReferencePattern,
        matcherPatterns,
      }).isBuiltInLink;
    const host = check();
    expect(host("group/project#12")).toBe(true);
    expect(host("http://localhost/x")).toBe(true);
    expect(host("src/ENG-2.ts:4")).toBe(true);
    expect(host("ENG-3")).toBe(false);
    expect(host("see src/ENG-2.ts")).toBe(false);
    expect(check("https")("src/ENG-2.ts")).toBe(false);
    expect(check("https")("http://localhost/x")).toBe(false);
  });

  it.each(["host", "https"] as const)(
    "reuses builtInLinkPattern and isBuiltInLink across distinct %s messages with the same config",
    (destinations) => {
      const options = { destinations, forgeReferencePattern };
      const first = prepareMarkdownSource("First message with ENG-1", undefined, options);
      const second = prepareMarkdownSource("Second message with ENG-2", undefined, options);
      const uncached = prepareMarkdownSource("Streaming message", undefined, {
        ...options,
        cache: false,
      });

      expect(second.isBuiltInLink).toBe(first.isBuiltInLink);
      expect(second.builtInLinkPattern).toBe(first.builtInLinkPattern);
      expect(uncached.isBuiltInLink).toBe(first.isBuiltInLink);
      expect(uncached.builtInLinkPattern).toBe(first.builtInLinkPattern);
      // Keep the pattern pure ASCII so V8 stores a 1-byte Latin-1 string instead of UTF-16.
      expect(Array.from(first.builtInLinkPattern).every((ch) => ch.charCodeAt(0) <= 0x7f)).toBe(
        true,
      );
    },
  );

  it("keeps Korean particle filename matching intact with escaped ASCII patterns", () => {
    const recognize = (text: string) => {
      const { text: pattern } = prepareMarkdownSource(text).linkRecognition;
      return Array.from(text.matchAll(pattern), (match) => match[0]);
    };

    expect(recognize("docs/guide.md에서 확인하세요")).toEqual(["docs/guide.md"]);
    expect(recognize("docs/guide.md에는 예시가 있습니다")).toEqual(["docs/guide.md"]);
    expect(recognize("/repo/docs/guide.md입니다")).toEqual(["/repo/docs/guide.md"]);
    expect(recognize("docs/guide.md이다")).toEqual(["docs/guide.md"]);
    expect(recognize("docs/guide.md한글")).toEqual([]);
  });
});
