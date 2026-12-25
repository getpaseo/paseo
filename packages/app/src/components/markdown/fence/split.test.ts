import { createElement, type ReactElement } from "react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import { createCodeFenceRegistry, type CodeFence, type CodeFenceRegistry } from "./registry";
import { splitCodeFences, type CodeFenceSegment } from "./split";

/** A registry whose `diagram` element carries the fence it rendered. */
function registryFor(
  languages: string[] = ["mermaid"],
  accepts: (fence: CodeFence) => boolean = () => true,
): CodeFenceRegistry {
  return createCodeFenceRegistry([
    {
      languages,
      priority: "builtin",
      render: (fence) => (accepts(fence) ? createElement("diagram", fence) : null),
    },
  ]);
}

function split(
  markdown: string,
  { streaming = false, registry = registryFor() } = {},
): CodeFenceSegment[] {
  return splitCodeFences(markdown, { registry, streaming });
}

function summarize(segments: CodeFenceSegment[]) {
  return segments.map((segment) =>
    segment.kind === "markdown"
      ? { markdown: segment.source }
      : { fence: (segment.element as ReactElement<CodeFence>).props },
  );
}

function fences(segments: CodeFenceSegment[]): CodeFence[] {
  return segments.flatMap((segment) =>
    segment.kind === "fence" ? [(segment.element as ReactElement<CodeFence>).props] : [],
  );
}

const DIAGRAM = "```mermaid\ngraph TD\nA-->B\n```";

describe("splitting registered code fences out of Markdown", () => {
  it("cuts only registered fences", () => {
    const source = `First.\n\n\`\`\`ts\nconst n = 1;\n\`\`\`\n\n${DIAGRAM}\n\n> Last.`;

    expect(summarize(split(source))).toEqual([
      { markdown: "First.\n\n```ts\nconst n = 1;\n```\n\n" },
      { fence: { code: "graph TD\nA-->B", language: "mermaid", phase: "complete" } },
      { markdown: "\n\n> Last." },
    ]);
  });

  it("leaves a fence quoted inside another fence alone", () => {
    const source = "```md\n```mermaid\n```";

    expect(summarize(split(source))).toEqual([{ markdown: source }]);
  });

  it("does not parse Markdown that opens no fence in a registered language", () => {
    const parsed: string[] = [];
    const parse = (markdown: string) => {
      parsed.push(markdown);
      return fromMarkdown(markdown);
    };
    const options = { registry: registryFor(["mermaid", "c++"]), streaming: false };
    const prose = "Mermaid and C++ are mentioned here.\n\n```ts\nconst n = 1;\n```";

    expect(summarize(splitCodeFences(prose, options, parse))).toEqual([{ markdown: prose }]);
    expect(parsed).toEqual([]);

    splitCodeFences("~~~ Mermaid\nA\n~~~", options, parse);
    splitCodeFences("> ````c++\n> int n;\n> ````", options, parse);
    expect(parsed).toHaveLength(2);
  });

  it("keeps a declined fence inside its Markdown fragment", () => {
    const registry = registryFor(["csv"], (fence) => fence.code !== "skip");
    const declined = "```csv\nskip\n```";
    const source = `${declined}\n\nBetween.\n\n\`\`\`csv\nkeep\n\`\`\``;

    expect(summarize(split(source, { registry }))).toEqual([
      { markdown: `${declined}\n\nBetween.\n\n` },
      { fence: { code: "keep", language: "csv", phase: "complete" } },
    ]);
    expect(summarize(split(declined, { registry }))).toEqual([{ markdown: declined }]);
  });

  it("cuts several fences and keeps the text between them", () => {
    const source = `${DIAGRAM}\n\nBetween.\n\n${DIAGRAM}`;

    expect(summarize(split(source)).map((segment) => Object.keys(segment)[0])).toEqual([
      "fence",
      "markdown",
      "fence",
    ]);
  });

  it("recognizes mixed-case fence info and unclosed fences", () => {
    expect(summarize(split("```Mermaid title\ngraph TD\nA-->B", { streaming: true }))).toEqual([
      { fence: { code: "graph TD\nA-->B", language: "mermaid", phase: "streaming" } },
    ]);
  });

  it("keeps reference links available across fence boundaries", () => {
    const segments = split(`[Before][file]\n\n${DIAGRAM}\n\n[After][file]\n\n[file]: src/file.ts`);

    for (const segment of segments.filter((candidate) => candidate.kind === "markdown"))
      expect(segment.source).toContain("[file]: <src/file.ts>");
  });

  it("carries reference definitions nested in quotes across a fence", () => {
    const segments = split(`[open][file]\n\n${DIAGRAM}\n\n> [file]: src/file.ts`);

    expect(segments[0]).toMatchObject({ source: expect.stringContaining("[file]: <src/file.ts>") });
  });

  it("keeps the document's first reference definition in every fragment", () => {
    const before = '[a]: src/first.ts "A \\"quoted\\" title"\n\n[x][a]\n\n';
    const after = '\n\n[y][a]\n\n[a]: src/second.ts "Later"';
    const segments = split(`${before}${DIAGRAM}${after}`);
    const firstDefinition = (markdown: string) =>
      fromMarkdown(markdown).children.find((node) => node.type === "definition");

    const sources = segments.flatMap((segment) =>
      segment.kind === "markdown" ? [segment.source] : [],
    );
    for (const source of sources) {
      expect(firstDefinition(source)).toMatchObject({
        identifier: "a",
        url: "src/first.ts",
        title: 'A "quoted" title',
      });
    }
    expect(sources[0].endsWith(before)).toBe(true);
    expect(sources[1].endsWith(after)).toBe(true);
  });

  it("keeps segment keys when the text around a fence changes length", () => {
    const source = `![image](a.png)\n\n${DIAGRAM}`;
    const keys = (markdown: string) => split(markdown).map((segment) => segment.key);

    expect(keys(source)).toEqual(["markdown:start", "fence:0"]);
    expect(keys(source.replace("a.png", "file:///long/cache/path/image.png"))).toEqual(
      keys(source),
    );
  });

  it("keeps segment keys while a reply streams", () => {
    const keys = (markdown: string) =>
      split(markdown, { streaming: true }).map((segment) => segment.key);
    const first = keys(`Intro.\n\n${DIAGRAM}`);

    const later = keys(`Intro.\n\n${DIAGRAM}\n\nMore.\n\n\`\`\`mermaid\ngraph TD`);

    expect(first).toEqual(["markdown:start", "fence:0"]);
    expect(later.slice(0, first.length)).toEqual(first);
    expect(new Set(later).size).toBe(later.length);
  });

  it("keeps a later fence's key when an earlier fence stops declining", () => {
    const source = "```csv\nfirst\n```\n\n```csv\nsecond\n```";
    const lastKey = (registry: CodeFenceRegistry) => split(source, { registry }).at(-1)?.key;

    expect(lastKey(registryFor(["csv"], (fence) => fence.code !== "first"))).toBe("fence:1");
    expect(lastKey(registryFor(["csv"]))).toBe("fence:1");
  });
});

describe("code fence phase", () => {
  const phases = (markdown: string, streaming: boolean) =>
    fences(split(markdown, { streaming })).map((fence) => fence.phase);

  it("is complete for every fence of text that is no longer streaming", () => {
    expect(phases("```mermaid\ngraph TD", false)).toEqual(["complete"]);
    expect(phases(`${DIAGRAM}\n\n${DIAGRAM}`, false)).toEqual(["complete", "complete"]);
  });

  it("is complete as soon as the closing fence of a streaming reply arrives", () => {
    expect(phases(DIAGRAM, true)).toEqual(["complete"]);
    expect(phases(`${DIAGRAM}\n\nStill writing`, true)).toEqual(["complete"]);
  });

  it("is streaming only for the unclosed fence at the end", () => {
    expect(phases(`${DIAGRAM}\n\n\`\`\`mermaid\ngraph TD\n`, true)).toEqual([
      "complete",
      "streaming",
    ]);
  });

  it("stays streaming while the closing fence is partial", () => {
    expect(phases("```mermaid\ngraph TD\n``", true)).toEqual(["streaming"]);
  });

  it("leaves a closed fence complete when the open fence after it is not a registered one", () => {
    expect(phases(`${DIAGRAM}\n\n\`\`\`ts\nconst`, true)).toEqual(["complete"]);
  });

  it("follows the open fence into quotes and lists", () => {
    expect(phases("> ```mermaid\n> graph TD", true)).toEqual(["streaming"]);
    expect(phases("- item\n\n  ```mermaid\n  graph TD", true)).toEqual(["streaming"]);
  });

  it("closes a fence when its quote ends", () => {
    expect(phases("> ```mermaid\n> graph TD\n\nAfter", true)).toEqual(["complete"]);
  });
});
