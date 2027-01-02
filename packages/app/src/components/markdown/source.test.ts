import { fromMarkdown } from "mdast-util-from-markdown";
import { toNativeLinkRecognition } from "react-native-enriched-markdown/src/utils/regexParser";
import { describe, expect, it, vi } from "vitest";
import { createForgeShorthand } from "@/git/forge-shorthand";
import { compileMarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import { createMarkdownSourcePreparer, prepareMarkdownSource } from "./source";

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

  it("waits for a complete file citation before parsing a streaming reply", () => {
    const { parsesFor } = createCountingPreparer();
    const partial = 'See :codex-file-citation{path="/tmp/研究 笔记.md"';
    const options = { fileCitations: true, cache: false };
    expect(parsesFor(partial, "/repo", options)).toEqual({ parses: 0, rendered: partial });
    expect(parsesFor(`${partial} purpose="source"}`, "/repo", options).parses).toBe(1);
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
