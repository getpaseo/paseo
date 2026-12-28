import { createElement, type ReactElement } from "react";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { RootContent } from "mdast";
import { describe, expect, it } from "vitest";
import { parseFences } from "./closing-lines";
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
  const messagePhase = streaming ? "streaming" : "complete";
  return splitCodeFences(markdown, { registry, streaming, messagePhase });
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
/** What a renderer is told about a fence with its closing line, in a message that is over. */
const FINISHED = { phase: "complete", closed: true, messagePhase: "complete" } as const;

describe("splitting registered code fences out of Markdown", () => {
  it("cuts only registered fences", () => {
    const source = `First.\n\n\`\`\`ts\nconst n = 1;\n\`\`\`\n\n${DIAGRAM}\n\n> Last.`;

    expect(summarize(split(source))).toEqual([
      { markdown: "First.\n\n```ts\nconst n = 1;\n```\n\n" },
      { fence: { code: "graph TD\nA-->B", language: "mermaid", ...FINISHED } },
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
      return parseFences(markdown);
    };
    const options = {
      registry: registryFor(["mermaid", "c++"]),
      streaming: false,
      messagePhase: "complete",
    } as const;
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
      { fence: { code: "keep", language: "csv", ...FINISHED } },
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
      {
        fence: {
          code: "graph TD\nA-->B",
          language: "mermaid",
          phase: "streaming",
          closed: false,
          messagePhase: "streaming",
        },
      },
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

describe("fence labels", () => {
  const languages = (markdown: string, registered = ["chart"]) =>
    fences(split(markdown, { registry: registryFor(registered) })).map((fence) => fence.language);

  it.each(["ch&#97;rt", "ch&#x61;rt", "Ch&#65;rt title"])("reads %s alone as chart", (label) => {
    expect(languages(`\`\`\`${label}\na,b\n\`\`\``)).toEqual(["chart"]);
    expect(languages(`- ~~~~ ${label}\n  a,b\n  ~~~~`)).toEqual(["chart"]);
  });

  it("reads escaped punctuation and named references", () => {
    expect(languages("```c\\+&plus;\nint n;\n```", ["c++"])).toEqual(["c++"]);
  });

  it("does not decode a label twice", () => {
    expect(languages("```ch&amp;#97;rt\na,b\n```\n\n```chart\na,b\n```")).toEqual(["chart"]);
  });
});

describe("Markdown after a fence in a container", () => {
  type Shape = string | { [type: string]: Shape[] };

  /** What a fragment draws: list numbers, text and code. Unused definitions draw nothing. */
  function drawn(nodes: readonly RootContent[]): Shape[] {
    return nodes.flatMap((node): Shape[] => {
      if (node.type === "definition") return [];
      if (node.type === "text") return [node.value];
      if (node.type === "code") return [{ code: [node.value] }];
      if (node.type === "paragraph") return drawn(node.children);
      if (node.type === "list") {
        const first = node.start ?? 0;
        return node.children.map((item, index) => ({
          [node.ordered ? `${first + index}.` : "-"]: drawn(item.children),
        }));
      }
      return "children" in node ? [{ [node.type]: drawn(node.children) }] : [];
    });
  }

  function drawing(markdown: string): (Shape[] | "FENCE")[] {
    return split(markdown).map((segment) =>
      segment.kind === "fence" ? "FENCE" : drawn(fromMarkdown(segment.source).children),
    );
  }

  const lines = (...text: string[]) => text.join("\n");

  it("keeps prose, code and the numbers of every open list", () => {
    const source = lines(
      "1. One",
      "   1. Inner",
      "",
      "      ```mermaid",
      "      graph TD",
      "      ```",
      "",
      "      Continuation",
      "",
      "      ```ts",
      "      if (a) {",
      "        b();",
      "      ```",
      "",
      "          indented",
      "",
      "   2. Next",
      "2. Two",
      "",
      "End",
    );

    expect(drawing(source)).toEqual([
      [{ "1.": ["One", { "1.": ["Inner"] }] }],
      "FENCE",
      [
        "Continuation",
        { code: ["if (a) {\n  b();"] },
        { code: ["indented"] },
        { "2.": ["Next"] },
        { "2.": ["Two"] },
        "End",
      ],
    ]);
  });

  it("starts the next item after prose that touches it", () => {
    expect(
      drawing("1. One\n   ```mermaid\n   graph TD\n   ```\n   Then this.\n2. Two\n3. Three"),
    ).toEqual([
      [{ "1.": ["One"] }],
      "FENCE",
      ["Then this.", { "2.": ["Two"] }, { "3.": ["Three"] }],
    ]);
  });

  it.each([
    ["one list marker for every item", "1."],
    ["counted markers", "11."],
  ])("numbers items by their position with %s", (_name, eleventh) => {
    const source = lines(
      ...Array.from({ length: 9 }, (_, index) => `1. item ${index + 1}`),
      "1. ten",
      "",
      "   ```mermaid",
      "   graph TD",
      "   ```",
      "",
      `${eleventh} eleven`,
      "",
      `${" ".repeat(eleventh.length + 1)}more`,
    );

    expect(drawing(source).at(-1)).toEqual([{ "11.": ["eleven", "more"] }]);
  });

  it("measures tabs in four-column stops", () => {
    const after = (marker: string, indent: string, ...rest: string[]) =>
      drawing(
        lines(`${marker}item`, "", `${indent}\`\`\`mermaid`, `${indent}\`\`\``, "", ...rest),
      ).at(-1);

    // The tab is the item's four columns; the two spaces belong to the code.
    expect(after("1.  ", "    ", "\t```ts", "\t  code", "\t```")).toEqual([{ code: ["  code"] }]);
    // Two columns are the item's, four make indented code.
    expect(after("- ", "  ", "\t  code")).toEqual([{ code: ["code"] }]);
    expect(after("- ", "  ", "\t\tcode")).toEqual([{ code: ["  code"] }]);
    // Half of the tab belongs to the item.
    expect(after("- ", "  ", "\tprose")).toEqual(["prose"]);
    // A tab inside a fence is code, whatever column it starts at.
    expect(after("1. ", "   ", "   ```make", "   all:", "   \tcmd", "   ```")).toEqual([
      { code: ["all:\n\tcmd"] },
    ]);
  });

  it("keeps quotes around and inside lists", () => {
    const source = lines(
      "> 1. One",
      ">",
      ">    ```mermaid",
      ">    graph TD",
      ">    ```",
      ">",
      ">    more",
      "> 2. Two",
      "",
      "- Three",
      "",
      "  > ```mermaid",
      "  > graph TD",
      "  > ```",
      "  > quoted",
      "",
      "  tail",
    );

    expect(drawing(source)).toEqual([
      [{ blockquote: [{ "1.": ["One"] }] }],
      "FENCE",
      [{ blockquote: ["more", { "2.": ["Two"] }] }, { "-": ["Three"] }],
      "FENCE",
      [{ blockquote: ["quoted"] }, "tail"],
    ]);
  });

  it("keeps a quote nested after a quoted list", () => {
    const source = lines(
      "> 1. ```mermaid",
      ">    graph TD",
      ">    ```",
      ">",
      "> > ```ts",
      "> > code",
      "> > ```",
    );

    expect(drawing(source).at(-1)).toEqual([
      { blockquote: [{ blockquote: [{ code: ["code"] }] }] },
    ]);
  });

  it("keeps a tab-indented fence closed when its item gets a longer number", () => {
    const source = lines(
      "9.   ```mermaid",
      "     graph TD",
      "     ```",
      "",
      "9.   ```make",
      "\t all:",
      "\t \tcmd",
      "\t ```",
      "",
      "\t after",
    );

    expect(drawing(source).at(-1)).toEqual([{ "10.": [{ code: ["all:\n\tcmd"] }, "after"] }]);
  });

  it("ends an unclosed fence where its item or quote ended", () => {
    expect(
      drawing(
        lines(
          "1. One",
          "   ~~~mermaid",
          "   graph TD",
          "   ~~~",
          "   ~~~~ts",
          "   x",
          "   ~~~",
          "",
          "2. Two",
        ),
      ).at(-1),
    ).toEqual([{ code: ["x\n~~~"] }, { "2.": ["Two"] }]);
    expect(
      drawing(lines("> - ```mermaid", ">   ```", ">", ">   ```ts", ">", "> - b", "", "After")).at(
        -1,
      ),
    ).toEqual([{ blockquote: [{ code: [""] }, { "-": ["b"] }] }, "After"]);
  });

  it("keeps tabs in code after the outermost list", () => {
    const source = lines("- ```mermaid", "  ```", "", "```make", "all:", "\tcmd", "```");
    expect(drawing(source).at(-1)).toEqual([{ code: ["all:\n\tcmd"] }]);
  });

  it("adds no fence after one that is closed, or that the document ends in", () => {
    const item = lines("- ```mermaid", "  ```", "", "  ```ts", "  x");
    expect(drawing(lines(item, "     ```", "- b")).at(-1)).toEqual([
      { code: ["x"] },
      { "-": ["b"] },
    ]);
    expect(summarize(split(item)).at(-1)).toEqual({ markdown: "```ts\nx" });
  });

  it("draws no empty quote or fragment beside a fence", () => {
    expect(drawing("> ```mermaid\n> graph TD\n> ```\n\nAfter")).toEqual(["FENCE", ["After"]]);
    expect(drawing(`- a\n\n  \`\`\`mermaid\n  \`\`\`\n\n  \`\`\`mermaid\n  \`\`\``)).toEqual([
      [{ "-": ["a"] }],
      "FENCE",
      "FENCE",
    ]);
  });

  it("keeps lists that start on their parent's line", () => {
    expect(
      drawing(lines("- 3. a", "", "     ```mermaid", "     ```", "", "     b", "  4. c", "- d")),
    ).toEqual([[{ "-": [{ "3.": ["a"] }] }], "FENCE", ["b", { "4.": ["c"] }, { "-": ["d"] }]]);
  });

  it("cuts several fences out of one list", () => {
    const card = (indent: string) => [`${indent}\`\`\`mermaid`, `${indent}\`\`\``];
    const source = lines(
      "1. a",
      ...card("   "),
      "   b",
      "1. c",
      ...card("   "),
      "1. d",
      "",
      "   e",
    );

    expect(drawing(source)).toEqual([
      [{ "1.": ["a"] }],
      "FENCE",
      ["b", { "2.": ["c"] }],
      "FENCE",
      [{ "3.": ["d", "e"] }],
    ]);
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

describe("code fence closing line", () => {
  const closed = (markdown: string, streaming = false) =>
    fences(split(markdown, { streaming })).map((fence) => fence.closed);

  it.each([
    ["a fence", DIAGRAM, true],
    ["a fence with no code", "```mermaid\n```", true],
    ["a longer closing line with spaces after it", "```mermaid\nA\n`````  \n", true],
    ["a fence in a quote", "> ```mermaid\n> A\n> ```", true],
    ["a fence in a list item", "- One\n\n  ```mermaid\n  A\n  ```\n- Two", true],
    ["a fence that stops at its code", "```mermaid\nA", false],
    ["a fence that stops at its opening line", "```mermaid", false],
    ["a partial closing line", "```mermaid\nA\n``", false],
    ["the other fence character", "~~~mermaid\nA\n```", false],
    ["a quoted closing line outside a quote", "```mermaid\nA\n> ```", false],
    ["a fence that its quote ended", "> ```mermaid\n> A\n\nAfter.", false],
    ["a fence that its list item ended", "- ```mermaid\n  A\n- Two\n\nAfter.", false],
  ])("is read from the source, for %s", (_name, markdown, expected) => {
    expect(closed(markdown)).toEqual([expected]);
    expect(closed(markdown, true)).toEqual([expected]);
  });

  it("is told apart for each fence", () => {
    expect(closed(`${DIAGRAM}\n\n> \`\`\`mermaid\n> A\n\n${DIAGRAM}\n\n\`\`\`mermaid\nA`)).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });
});

it("tells a fence in a settled part that its message is still streaming", () => {
  const options = { registry: registryFor(), streaming: false, messagePhase: "streaming" } as const;

  expect(fences(splitCodeFences(DIAGRAM, options))).toEqual([
    { code: "graph TD\nA-->B", language: "mermaid", ...FINISHED, messagePhase: "streaming" },
  ]);
});
