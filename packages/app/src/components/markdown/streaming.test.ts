import { readFileSync } from "node:fs";
import { parseMarkdown } from "react-native-enriched-markdown/src/web/parseMarkdown";
import { recognizeTextLinks } from "react-native-enriched-markdown/src/web/recognizeTextLinks";
import type { ASTNode } from "react-native-enriched-markdown/src/web/types";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { createCodeFenceRegistry } from "./fence/registry";
import { splitCodeFences } from "./fence/split";
import { prepareMarkdownSource } from "./source";
import { fromMarkdown } from "mdast-util-from-markdown";
import {
  createStreamingMarkdownSplitter,
  createStreamingMarkdownStabilizer,
  unsplitMarkdown,
  PENDING_MARKDOWN_LINK,
  stabilizeStreamingMarkdown,
  type StreamingMarkdownParser,
  type StreamingMarkdownPart,
} from "./streaming";

/** Draws `form` fences, and declines one whose code starts with "decline" from its first letter. */
const registry = createCodeFenceRegistry([
  {
    languages: ["form"],
    priority: "plugin",
    render: ({ code }) => ("decline".startsWith(code) ? null : createElement("form")),
  },
]);
const fenceLanguages = registry.languages();

/** One streaming message, with its parts and tail as source text. */
function createSplit(parse?: StreamingMarkdownParser) {
  const split = createStreamingMarkdownSplitter(parse);
  return (text: string) => {
    const { head, tail } = split(text, { fenceLanguages, streaming: true });
    return { head: head.map((part) => part.text), tail: tail!.text };
  };
}

/** Feeds each prefix of `source` to one splitter, the way a streaming message grows. */
function streamSplits(source: string, step = 1) {
  const split = createSplit();
  const splits: { text: string; parts: string[]; head: string; tail: string }[] = [];
  for (let end = 0; end <= source.length; end += step) {
    const text = source.slice(0, end);
    const { head, tail } = split(text);
    splits.push({ text, parts: head, head: head.join(""), tail });
  }
  return splits;
}

function splitOnce(text: string) {
  const { head, tail } = createSplit()(text);
  return { head: head.join(""), tail };
}

// The shape of a long agent reply: sections of headings, nested lists, task lists, quotes,
// links, literal brackets, entities, inline code, images and tables.
function longReply(sections: number): string {
  return Array.from(
    { length: sections },
    (_, index) => `## ${index + 1}. Area ${index}

The list batches the pending text node only when the [text](https://example.com/${index}) changed. Q&A, \`a && b\` and [x] stay literal.

- Keep **first paint** under \`${index}ms\`
  - Measured with \`performance.mark("${index}")\`
- Avoid layout thrash during \`scroll\`

1. Snapshot the state
   1. Freeze everything before the last blank line
2. Commit once per frame

> **Note:** the anchor invalidates a frozen prefix.
>
> > Nested: the parser measures the tool output.

#### Checklist

- [x] Baseline captured on desktop
- [ ] Baseline captured on Android

| Step | Result |
| --- | --- |
| ${index} | Ready |

![Diagram ${index}](https://example.com/${index}.png)

---

`,
  ).join("");
}

describe("streaming Markdown split", () => {
  it("commits earlier blocks only after the following source line is complete", () => {
    expect(splitOnce("First.\n\nSecond").head).toBe("");
    expect(splitOnce("First.\n\nSecond\n")).toEqual({
      head: "First.\n\n",
      tail: "Second\n",
    });
  });
  it.each([
    "- one\n\n- two\n",
    "> first\n> second\n",
    "Title\n---\n",
    "```mermaid\ngraph LR\nA --> B\n```\n",
    "- one\n  - nested\n\n    paragraph\n",
    "    indented code\n\n    still code\n",
    "| A | B |\n| --- | --- |\n| x | y |\n",
    "```ts\nconst value = 1;\n```\n",
    "<div>\nbody\n\nmore\n</div>\n",
    "- [x] done\n- [ ] open\n",
  ])("keeps an unfinished construct together: %s", (block) => {
    const prefix = "Introduction.\n\n";
    const source = prefix + block;
    const split = splitOnce(source);
    expect(split.head.length).toBeLessThanOrEqual(prefix.length);
    expect(split.head + split.tail).toBe(source);
    let previous = 0;
    for (const { text, head } of streamSplits(source)) {
      expect(head.length, `prefix ${text.length} of ${source}`).toBeGreaterThanOrEqual(previous);
      previous = head.length;
    }
  });
  it.each([
    ["-   item\n", "  # Next block\n"],
    ["- first\n-   second\n", "  # Next block\n"],
    ["- first\n - second\n", "  # Next block\n"],
    ["Paragraph\r# Heading\n", "Next paragraph\n"],
  ])("settles earlier blocks before a separate trailing block", (head, tail) => {
    expect(splitOnce(head + tail)).toEqual({ head, tail });
  });
  it("preserves the indentation that controls fence content and list continuation", () => {
    for (const tail of ["   ```ts\n   const n = 1;\n", "   - first\n     continued\n"]) {
      expect(splitOnce(`Intro.\n\n${tail}`)).toEqual({ head: "Intro.\n\n", tail });
    }
  });
  it("commits task lists and literal brackets once a later block starts", () => {
    for (const block of ["- [x] done\n- [ ] open", "Read [the notes] first.", "Q&A: `a && b`"]) {
      expect(splitOnce(`Intro.\n\n${block}\n\nNext.\n\nEnd.\n`).head).toBe(
        `Intro.\n\n${block}\n\nNext.\n\n`,
      );
    }
  });
  it("keeps HTML and everything after it in the tail", () => {
    expect(splitOnce("Intro.\n\n<div>body</div>\n\nNext.\n\nEnd.\n").head).toBe("Intro.\n\n");
  });
  it("renders a message with a link definition as one document", () => {
    const source = "See [label].\n\nNext.\n\n[label]: /target\n\nEnd.\n";
    const definitionEnd = source.indexOf("/target\n") + "/target\n".length;
    for (const { text, head } of streamSplits(source)) {
      if (text.length >= definitionEnd) expect(head, `prefix ${text.length}`).toBe("");
    }
    // Before the definition arrives, the reference is plain text and its block commits.
    expect(splitOnce(source.slice(0, source.indexOf("[label]:"))).head).toBe("See [label].\n\n");
    expect(splitOnce("[label]: /target\n\nSee [label].\n\nEnd.\n").head).toBe("");
  });
  it("never loses source and only retreats for a definition across every prefix", () => {
    const fixture = readFileSync(new URL("./streaming.fixture.md", import.meta.url), "utf8");
    let previous = 0;
    for (const { text, head, tail } of streamSplits(fixture)) {
      expect(head.length, `prefix ${text.length}`).toBeGreaterThanOrEqual(previous);
      expect(head + tail).toBe(text);
      previous = head.length;
    }
    expect(previous).toBeGreaterThan(1000);
  }, 15000);
  it("keeps the tail to the last block across a long reply", () => {
    const reply = longReply(40);
    const split = createSplit();
    let longestTail = 0;
    for (let end = reply.indexOf("\n") + 1; end > 0; end = reply.indexOf("\n", end) + 1) {
      longestTail = Math.max(longestTail, split(reply.slice(0, end)).tail.length);
    }
    // The longest block is one section's task list or table, not the reply.
    expect(reply.length).toBeGreaterThan(20_000);
    expect(longestTail).toBeLessThan(400);
  }, 15000);
  it("re-renders a bounded amount of the head per frame however long the reply grows", () => {
    const reply = longReply(40);
    let previous: string[] = [];
    let mostInOneFrame = 0;
    for (const { parts, head } of streamSplits(reply, 7)) {
      const rerendered = parts
        .filter((part, index) => part !== previous[index])
        .reduce((sum, part) => sum + part.length, 0);
      mostInOneFrame = Math.max(mostInOneFrame, rerendered);
      expect(head).toBe(reply.slice(0, head.length));
      previous = parts;
    }
    expect(previous.length).toBeGreaterThan(5);
    // One sealed part's worth plus a block, not the reply.
    expect(mostInOneFrame).toBeLessThan(2500);
  }, 15000);
  it("finds the same split incrementally as from scratch at every prefix", () => {
    const fixture = readFileSync(new URL("./streaming.fixture.md", import.meta.url), "utf8");
    for (const source of [
      fixture,
      longReply(3),
      "Intro.\n\n[label]\n\nNext.\n\n[label]: /target\n\nEnd.\n",
      "Intro.\n\n- one\n\n  continued\n\nAfter.\n\n<div>\nbody\n</div>\n\nTail.\n",
    ]) {
      for (const { text, head } of streamSplits(source)) {
        expect(head, `prefix ${text.length}`).toBe(splitOnce(text).head);
      }
    }
  }, 30000);
  it("parses only the source after the settled head", () => {
    const parsed: string[] = [];
    const split = createSplit((completeLines) => {
      parsed.push(completeLines);
      return fromMarkdown(completeLines);
    });
    const blocks = Array.from({ length: 200 }, (_, index) => `Paragraph ${index}.\n\n`).join("");
    split(blocks);
    parsed.length = 0;
    expect(split(`${blocks}Next.\n`).head.join("")).toBe(blocks);
    expect(parsed).toEqual(["Paragraph 199.\n\nNext.\n"]);
    parsed.length = 0;
    split(`${blocks}Next.\nmore`);
    expect(parsed).toEqual([]);
  });
  it("starts over when the source no longer extends what it split", () => {
    const split = createSplit();
    expect(split("First.\n\nSecond.\n").head).toEqual(["First.\n\n"]);
    expect(split("Other.\n\nText.\n").head).toEqual(["Other.\n\n"]);
    expect(split("[a]: /b\n\nOther.\n").head).toEqual([]);
    expect(split("Fresh.\n\nText.\n").head).toEqual(["Fresh.\n\n"]);
  });
  it("reuses the exact head array identity whenever the sealed boundary is unchanged", () => {
    const split = createStreamingMarkdownSplitter();
    const opts = { fenceLanguages, streaming: true } as const;
    const empty0 = split("", opts);
    const empty1 = split("hello", opts);
    const empty2 = split("hello world", opts);
    expect(empty0.head).toEqual([]);
    expect(empty1.head).toBe(empty0.head);
    expect(empty2.head).toBe(empty0.head);

    const settled = split("First.\n\nSecond", opts);
    expect(settled.head).toBe(empty0.head);

    const committed = split("First.\n\nSecond\n", opts);
    expect(committed.head.map((part) => part.text)).toEqual(["First.\n\n"]);
    expect(committed.tail?.text).toBe("Second\n");

    // Identical string returns cached result and exact head reference.
    const repeated = split("First.\n\nSecond\n", opts);
    expect(repeated).toBe(committed);
    expect(repeated.head).toBe(committed.head);

    // Appending within the unfinished line keeps the exact same head array reference.
    const sameLine1 = split("First.\n\nSecond\nmore", opts);
    const sameLine2 = split("First.\n\nSecond\nmore text", opts);
    expect(sameLine1.head).toBe(committed.head);
    expect(sameLine2.head).toBe(committed.head);
    expect(sameLine2.tail?.text).toBe("Second\nmore text");

    // Adding lines inside an unclosed fenced code block does not advance boundary or allocate head.
    const fenceOpen = split("First.\n\nSecond\n\n```ts\nconst a = 1;\n", opts);
    expect(fenceOpen.head).not.toBe(committed.head);
    const fenceMore = split("First.\n\nSecond\n\n```ts\nconst a = 1;\nconst b = 2;\n", opts);
    expect(fenceMore.head).toBe(fenceOpen.head);
  });
  it("handles empty and single-line inputs across appends and resets", () => {
    const split = createSplit();
    expect(split("")).toEqual({ head: [], tail: "" });
    expect(split("single line")).toEqual({ head: [], tail: "single line" });
    expect(split("single line\n")).toEqual({ head: [], tail: "single line\n" });
    expect(split("# Heading\n")).toEqual({ head: [], tail: "# Heading\n" });
    expect(split("   \n")).toEqual({ head: [], tail: "   \n" });
    expect(split("")).toEqual({ head: [], tail: "" });
  });
  it("resets cleanly on same-length, mid-prefix, and definition-toggle non-prefix edits", () => {
    const split = createStreamingMarkdownSplitter();
    const opts = { fenceLanguages, streaming: true } as const;
    const a = split("First.\n\nSecond.\n", opts);
    expect(a.head.map((part) => part.text)).toEqual(["First.\n\n"]);
    expect(a.tail?.text).toBe("Second.\n");

    // Same length and same completeEnd, different prefix content.
    const b = split("Other.\n\nSecond.\n", opts);
    expect(b.head.map((part) => part.text)).toEqual(["Other.\n\n"]);
    expect(b.tail?.text).toBe("Second.\n");
    expect(b.head).not.toBe(a.head);

    // Stream multiple sealed head parts (> 2000 chars), then mutate one character in sealed head[0].
    const longText = longReply(8);
    let beforeMutation = split("", opts);
    for (let end = 256; end < longText.length; end += 256) {
      beforeMutation = split(longText.slice(0, end), opts);
    }
    beforeMutation = split(longText, opts);
    expect(beforeMutation.head.length).toBeGreaterThan(1);
    const mutated = `X${longText.slice(1)}`;
    const afterMutation = split(mutated, opts);
    const afterHeadText = afterMutation.head.map((part) => part.text).join("");
    expect(afterHeadText + afterMutation.tail!.text).toBe(mutated);
    expect(afterMutation.head[0].text.startsWith("X")).toBe(true);
    expect(afterHeadText).toBe(splitOnce(mutated).head);

    // Shrink back to a single line with no newline.
    const short = split("short", opts);
    expect(short.head).toEqual([]);
    expect(short.tail?.text).toBe("short");

    // Definition stays collapsed on further appends, then resets if edited away.
    expect(split("Ref [x].\n\n[x]: https://example.com\n", opts).head).toEqual([]);
    expect(split("Ref [x].\n\n[x]: https://example.com\n\nMore.\n\nTail.\n", opts).head).toEqual(
      [],
    );
    expect(split("No ref.\n\nNext.\n", opts).head.map((part) => part.text)).toEqual(["No ref.\n\n"]);

    // Escaped-bracket link definition collapses head to [] just like from-scratch parse.
    expect(split("Ref [a\\]].\n\n[a\\]]: https://example.com\n\nTail.\n", opts).head).toEqual([]);
  });
  it("reuses head identity without re-parsing when only the unfinished trailing line changes", () => {
    const parsed: string[] = [];
    const split = createStreamingMarkdownSplitter((completeLines) => {
      parsed.push(completeLines);
      return fromMarkdown(completeLines);
    });
    const opts = { fenceLanguages, streaming: true } as const;
    const committed = split("First.\n\nSecond\nmore text", opts);
    expect(committed.head.map((part) => part.text)).toEqual(["First.\n\n"]);
    expect(committed.tail?.text).toBe("Second\nmore text");
    parsed.length = 0;

    // Backspace / edit on unfinished trailing line keeps head identity and avoids re-parsing.
    const shortened = split("First.\n\nSecond\n", opts);
    expect(shortened.head).toBe(committed.head);
    expect(shortened.tail?.text).toBe("Second\n");
    expect(parsed).toEqual([]);

    const rewritten = split("First.\n\nSecond\nreplaced", opts);
    expect(rewritten.head).toBe(committed.head);
    expect(rewritten.tail?.text).toBe("Second\nreplaced");
    expect(parsed).toEqual([]);
  });
  it("matches from-scratch splits across fenced code blocks, tables, lists, blockquotes, and HTML", () => {
    const cases = [
      // Backtick & tilde fences, 4-backtick nested fence, unclosed -> closed -> next block
      "Intro.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n````md\n```js\n1\n```\n````\n\n~~~py\nprint(1)\n~~~\n\nAfter.\n",
      // GFM tables with blank-line termination and non-table pipe lines
      "Before.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n| C | D |\n| --- | --- |\n| 3 | 4 |\n\nDone.\n",
      // Bullet list interrupted by thematic break `- - -` and nested indented items
      "Lead.\n\n- one\n  - nested\n- two\n- - -\n\nAfter break.\n\nTail.\n",
      // Blockquotes, thematic breaks, and setext headings
      "> quote 1\n> quote 2\n\nTitle\n---\n\n***\n\nParagraph.\n",
      // Inline code containing `<tag>` vs real inline HTML
      "Safe `<div>` code.\n\nNext.\n\nReal <span>html</span> here.\n\nAfter html.\n\nEnd.\n",
      // Fenced math block with interior blank lines
      "Before math.\n\n```math\na = 1\n\nb = 2\n```\n\nAfter math.\n",
    ];
    for (const source of cases) {
      for (const { text, head, tail } of streamSplits(source)) {
        const expected = splitOnce(text);
        expect(head, `head mismatch at prefix ${text.length} of ${JSON.stringify(source)}`).toBe(
          expected.head,
        );
        expect(tail, `tail mismatch at prefix ${text.length}`).toBe(expected.tail);
      }
    }
  });
});

describe("rendered fences in a streaming message", () => {
  const FORM = "```form\nname\n```";
  const DECLINED = "```form\ndecline\n```";
  const CODE = "```ts\nconst n = 1;\n```";

  /** The parts of a message that streamed `step` characters at a time and then completed. */
  function completedParts(source: string, step = 1) {
    const split = createStreamingMarkdownSplitter();
    for (let end = 1; end < source.length; end += step) {
      split(source.slice(0, end), { fenceLanguages, streaming: true });
    }
    return split(source, { fenceLanguages, streaming: false }).head;
  }

  /**
   * Where each fence is mounted, for the engines that split a part into fences and text: the key of
   * its part, and its key in that part.
   */
  function mountedFences(
    text: string,
    split: ReturnType<typeof createStreamingMarkdownSplitter>,
    { streaming }: { streaming: boolean },
  ): string[] {
    const mountedIn = (part: StreamingMarkdownPart, source: string, partStreams: boolean) =>
      splitCodeFences(source, {
        registry,
        streaming: partStreams,
        messagePhase: streaming ? "streaming" : "complete",
      })
        .filter((segment) => segment.kind === "fence")
        .map((segment) => {
          expect(part.holdsFence, `${segment.key} of ${part.key}`).toBe(true);
          return `${part.key}/${segment.key}`;
        });
    const { head, tail } = split(text, { fenceLanguages, streaming });
    const mounted = head.flatMap((part) => mountedIn(part, part.text, false));
    if (!tail) return mounted;
    return [...mounted, ...mountedIn(tail, stabilizeStreamingMarkdown(tail.text), true)];
  }

  it.each([
    ["prose around it", `Intro.\n\n${FORM}\n\nNext.\n\nEnd.`],
    ["nothing above it", `${FORM}\n\nNext.\n\nEnd.`],
    ["other fences", `${CODE}\n\n${FORM}\n\n${DECLINED}\n\n${FORM}\n\n${CODE}\n`],
    ["a list around it", `- One\n\n  ${FORM.replaceAll("\n", "\n  ")}\n- Two\n\nEnd.`],
    ["HTML above it", `<b>Note</b>\n\n${FORM}\n\nNext.\n\n${FORM}\n\nEnd.`],
    ["math around it", `$$\nx\n\ny\n$$\n\n${FORM}\n\n$$\nz\n$$\n\nEnd.`],
    ["long prose after it", `Intro.\n\n${FORM}\n\n${"Some words.\n\n".repeat(400)}${FORM}\n`],
  ])("keeps a fence where it was first mounted, with %s", (_name, source) => {
    const step = source.length > 1000 ? 7 : 1;
    const split = createStreamingMarkdownSplitter();
    let mounted: string[] = [];
    for (let end = 1; end <= source.length; end += step) {
      const fences = mountedFences(source.slice(0, end), split, { streaming: true });
      expect(fences.slice(0, mounted.length), `prefix ${end}`).toEqual(mounted);
      mounted = fences;
    }
    const completed = mountedFences(source, split, { streaming: false });
    expect(completed.slice(0, mounted.length)).toEqual(mounted);
    expect(completed.length).toBeGreaterThan(0);
  });

  it("completes a message as one document when it has no rendered fence", () => {
    for (const source of [longReply(20), `Intro.\n\n${CODE}\n\nNext.`]) {
      expect(completedParts(source, 13)).toEqual(unsplitMarkdown(source).head);
    }
  });

  it("joins the prose between rendered fences when the message completes", () => {
    const prose = `${"Some words.\n\n".repeat(400)}${CODE}\n\n`;
    const source = `${prose}${FORM}\n\n${prose}${FORM}`;
    const parts = completedParts(source, 13);

    expect(parts.map((part) => part.text)).toEqual([prose, FORM, prose, FORM]);
    expect(parts.map((part) => part.holdsFence)).toEqual([false, true, false, true]);
  });

  it("never changes the source of a closed part that holds a fence", () => {
    const source = `Intro.\n\n${FORM}\n\n${"Some words.\n\n".repeat(300)}`;
    const split = createStreamingMarkdownSplitter();
    const sources = new Set<string>();
    for (let end = 1; end <= source.length; end += 5) {
      const { head } = split(source.slice(0, end), { fenceLanguages, streaming: true });
      for (const part of head) if (part.holdsFence) sources.add(part.text);
    }
    expect([...sources]).toEqual([FORM]);
  });

  it("gives a fence a part of its own whether or not a renderer declines it", () => {
    const partsAround = (fence: string) => completedParts(`Intro.\n\n${fence}\n\nNext.`);
    expect(partsAround(DECLINED).map((part) => part.text)).toEqual([
      "Intro.\n\n",
      DECLINED,
      "Next.",
    ]);
    expect(partsAround(DECLINED).map((part) => part.key)).toEqual(
      partsAround(FORM).map((part) => part.key),
    );
  });

  it("keeps the keys of the fences when prose above them changes", () => {
    const reply = `${FORM}\n\n${FORM}\n\nEnd.`;
    const split = createStreamingMarkdownSplitter();
    const fenceKeys = (text: string, streaming: boolean) => {
      const { head, tail } = split(text, { fenceLanguages, streaming });
      const parts = tail ? [...head, tail] : head;
      return parts.filter((part) => part.holdsFence).map((part) => part.key);
    };

    const keys = fenceKeys(reply, true);
    expect(new Set(keys).size).toBe(2);
    expect(fenceKeys(reply, false)).toEqual(keys);
    for (const above of ["x".repeat(FORM.length), "Short.", "Two.\n\nBlocks."]) {
      expect(fenceKeys(`${above}\n\n${reply}`, false)).toEqual(keys);
    }
  });

  it("cuts only the blank lines after a fence, and none of the code of an open one", () => {
    const fenceTexts = (source: string) =>
      completedParts(source)
        .filter((part) => part.holdsFence)
        .map((part) => part.text);
    expect(fenceTexts("```form\nvalue  ")).toEqual(["```form\nvalue  "]);
    expect(fenceTexts("> ```form\n> value  \n\nEnd.")).toEqual(["> ```form\n> value  "]);
    expect(fenceTexts(`${FORM}\n\n\nEnd.`)).toEqual([FORM]);
  });

  it("renders a message with a link definition as one document around its fences", () => {
    const source = `See [label].\n\n${FORM}\n\n[label]: /target\n\nEnd.`;
    expect(completedParts(source)).toEqual([
      { ...unsplitMarkdown(source).head[0], holdsFence: true },
    ]);
  });
});

const STREAM_FLAGS = { latexMath: false, hardSoftBreaks: true, admonitions: true };

function collectNodes(node: ASTNode, result: ASTNode[] = []): ASTNode[] {
  result.push(node);
  node.children?.forEach((child) => collectNodes(child, result));
  return result;
}

describe("stabilizeStreamingMarkdown — inline code spans", () => {
  it("withholds dangling opening backticks and closes open inline code spans", () => {
    expect(stabilizeStreamingMarkdown("Use `")).toBe("Use ");
    expect(stabilizeStreamingMarkdown("Use ``")).toBe("Use ");
    expect(stabilizeStreamingMarkdown("Use `inlineblock")).toBe("Use `inlineblock`");
    expect(stabilizeStreamingMarkdown("Use `inlineblock`")).toBe("Use `inlineblock`");
    expect(stabilizeStreamingMarkdown("Use ``foo ` bar")).toBe("Use ``foo ` bar``");
    expect(stabilizeStreamingMarkdown("Use ``foo ` bar`")).toBe("Use ``foo ` bar``");
    expect(stabilizeStreamingMarkdown("Use ``foo ` bar``")).toBe("Use ``foo ` bar``");
  });

  it("ignores escaped backticks and leaves closed spans alone", () => {
    expect(stabilizeStreamingMarkdown("Use \\`literal")).toBe("Use \\`literal");
    expect(stabilizeStreamingMarkdown("Use `a` and `b")).toBe("Use `a` and `b`");
  });

  it("lets inline-code file paths resolve before the closing backtick arrives", async () => {
    const stabilized = stabilizeStreamingMarkdown(
      "Open `packages/app/src/components/markdown/renderer.tsx",
    );
    expect(stabilized).toBe("Open `packages/app/src/components/markdown/renderer.tsx`");
    const prepared = prepareMarkdownSource(stabilized, "/repo");
    const ast = recognizeTextLinks(
      await parseMarkdown(prepared.render(), STREAM_FLAGS),
      prepared.linkRecognition.text,
      prepared.linkRecognition.inlineCode,
    );
    const links = collectNodes(ast).filter((node) => node.type === "Link");
    expect(links.map((link) => link.attributes?.url)).toEqual([
      "packages/app/src/components/markdown/renderer.tsx",
    ]);
  });
});

describe("stabilizeStreamingMarkdown — emphasis, strong, and strikethrough", () => {
  it("withholds bare openers, closes across spaces, and strips partial closers", async () => {
    expect(stabilizeStreamingMarkdown("This is *")).toBe("This is ");
    expect(stabilizeStreamingMarkdown("This is **")).toBe("This is ");
    expect(stabilizeStreamingMarkdown("This is ***")).toBe("This is ");
    expect(stabilizeStreamingMarkdown("This is ~~")).toBe("This is ");
    expect(stabilizeStreamingMarkdown("This is _")).toBe("This is ");
    expect(stabilizeStreamingMarkdown("This is __")).toBe("This is ");

    expect(stabilizeStreamingMarkdown("This is **bold")).toBe("This is **bold**");
    expect(stabilizeStreamingMarkdown("This is **very ")).toBe("This is **very** ");
    expect(stabilizeStreamingMarkdown("This is **bold*")).toBe("This is **bold**");
    expect(stabilizeStreamingMarkdown("This is **bold**")).toBe("This is **bold**");
    expect(stabilizeStreamingMarkdown("This is ***bold italic*")).toBe("This is ***bold italic***");
    expect(stabilizeStreamingMarkdown("This is ***bold italic**")).toBe(
      "This is ***bold italic***",
    );
    expect(stabilizeStreamingMarkdown("This is ~~strike~")).toBe("This is ~~strike~~");
    expect(stabilizeStreamingMarkdown("This is __under_")).toBe("This is __under__");

    // Trailing space inside open bold must still parse as Strong in MD4C.
    const ast = await parseMarkdown(stabilizeStreamingMarkdown("This is **very "), STREAM_FLAGS);
    expect(collectNodes(ast).some((node) => node.type === "Strong")).toBe(true);
  });

  it("closes nested inline constructs in LIFO order", () => {
    expect(stabilizeStreamingMarkdown("**bold and *italic")).toBe("**bold and *italic***");
    expect(stabilizeStreamingMarkdown("**bold and *italic* more")).toBe(
      "**bold and *italic* more**",
    );
    expect(stabilizeStreamingMarkdown("**using `code")).toBe("**using `code`**");
    expect(stabilizeStreamingMarkdown("**using `")).toBe("**using** ");
    expect(stabilizeStreamingMarkdown("**see [the `config")).toBe(
      `**see [the \`config\`](${PENDING_MARKDOWN_LINK})**`,
    );
  });

  it("does not misread intraword underscores, multiplication, or single tildes", () => {
    expect(stabilizeStreamingMarkdown("Use my_var_name")).toBe("Use my_var_name");
    expect(stabilizeStreamingMarkdown("Use my_")).toBe("Use my_");
    expect(stabilizeStreamingMarkdown("Result is 2 * 3")).toBe("Result is 2 * 3");
    expect(stabilizeStreamingMarkdown("Result is 2*3")).toBe("Result is 2*3");
    expect(stabilizeStreamingMarkdown("Takes ~50ms in ~/dev")).toBe("Takes ~50ms in ~/dev");
    expect(stabilizeStreamingMarkdown("Escaped \\*text")).toBe("Escaped \\*text");
  });
});

describe("stabilizeStreamingMarkdown — links, images, and reference definitions", () => {
  it("stabilizes links across every streaming stage without leaking URLs", () => {
    expect(stabilizeStreamingMarkdown("See [")).toBe("See ");
    expect(stabilizeStreamingMarkdown("See [Paseo docs")).toBe(
      `See [Paseo docs](${PENDING_MARKDOWN_LINK})`,
    );
    expect(stabilizeStreamingMarkdown("See [Paseo docs]")).toBe(
      `See [Paseo docs](${PENDING_MARKDOWN_LINK})`,
    );
    expect(stabilizeStreamingMarkdown("See [Paseo docs](")).toBe(
      `See [Paseo docs](${PENDING_MARKDOWN_LINK})`,
    );
    expect(stabilizeStreamingMarkdown("See [Paseo docs](https://example.com/very/long/url")).toBe(
      `See [Paseo docs](${PENDING_MARKDOWN_LINK})`,
    );
    expect(stabilizeStreamingMarkdown("See [Paseo docs][ref")).toBe(
      `See [Paseo docs](${PENDING_MARKDOWN_LINK})`,
    );
    expect(stabilizeStreamingMarkdown("See [Paseo docs](https://example.com/doc)")).toBe(
      "See [Paseo docs](https://example.com/doc)",
    );
  });

  it("handles nested formatting, balanced parens in URLs, identifier brackets, and CJK", () => {
    expect(stabilizeStreamingMarkdown("See [`src/foo.ts")).toBe(
      `See [\`src/foo.ts\`](${PENDING_MARKDOWN_LINK})`,
    );
    expect(
      stabilizeStreamingMarkdown("See [Wiki](https://en.wikipedia.org/wiki/Function_(math"),
    ).toBe(`See [Wiki](${PENDING_MARKDOWN_LINK})`);
    expect(
      stabilizeStreamingMarkdown("See [Wiki](https://en.wikipedia.org/wiki/Function_(math))"),
    ).toBe("See [Wiki](https://en.wikipedia.org/wiki/Function_(math))");
    expect(stabilizeStreamingMarkdown("Check arr[0")).toBe("Check arr[0");
    expect(stabilizeStreamingMarkdown("Check arr[0]")).toBe("Check arr[0]");
    expect(stabilizeStreamingMarkdown("查看[文档")).toBe(`查看[文档](${PENDING_MARKDOWN_LINK})`);
    expect(stabilizeStreamingMarkdown("See [TODO] next")).toBe("See [TODO] next");
  });

  it("withholds incomplete images and reference definitions without affecting exclamation marks", () => {
    expect(stabilizeStreamingMarkdown("Done!")).toBe("Done!");
    expect(stabilizeStreamingMarkdown("See ![")).toBe("See ");
    expect(stabilizeStreamingMarkdown("See ![Shot](https://example.com/a.png")).toBe("See ");
    expect(stabilizeStreamingMarkdown("See ![Shot](https://example.com/a.png)")).toBe(
      "See ![Shot](https://example.com/a.png)",
    );
    expect(stabilizeStreamingMarkdown("Intro.\n\n[ref]: https://example.com")).toBe("Intro.\n\n");
  });
});

describe("stabilizeStreamingMarkdown — headings, lists, blockquotes, and admonitions", () => {
  it("withholds unfinished ATX headings and empty heading formatting", () => {
    expect(stabilizeStreamingMarkdown("#")).toBe("");
    expect(stabilizeStreamingMarkdown("##")).toBe("");
    expect(stabilizeStreamingMarkdown("## ")).toBe("");
    expect(stabilizeStreamingMarkdown("## **")).toBe("");
    expect(stabilizeStreamingMarkdown("## Title")).toBe("## Title");
    expect(stabilizeStreamingMarkdown("## **Title")).toBe("## **Title**");
    expect(stabilizeStreamingMarkdown("#hashtag")).toBe("#hashtag");
  });

  it("prevents a bullet list dash after a paragraph from flashing as a Setext H2", async () => {
    for (const prefix of ["Steps:\n-", "Steps:\n- ", "Steps:\n--", "Steps:\n="]) {
      const stabilized = stabilizeStreamingMarkdown(prefix);
      expect(stabilized).toBe("Steps:\n");
      const ast = await parseMarkdown(stabilized, STREAM_FLAGS);
      expect(ast.children?.map((node) => node.type)).toEqual(["Paragraph"]);
    }
    const listAst = await parseMarkdown(
      stabilizeStreamingMarkdown("Steps:\n- First"),
      STREAM_FLAGS,
    );
    expect(listAst.children?.map((node) => node.type)).toEqual(["Paragraph", "UnorderedList"]);
  });

  it("withholds empty list markers, task checkboxes, thematic break prefixes, and bare ***", () => {
    for (const input of [
      "-",
      "- ",
      "- [",
      "- [ ",
      "- [x",
      "- [ ]",
      "- [ ] ",
      "1",
      "1.",
      "1. ",
      "1. **",
      "--",
      "***",
      "___",
    ]) {
      expect(stabilizeStreamingMarkdown(input), input).toBe("");
    }
    expect(stabilizeStreamingMarkdown("- Item")).toBe("- Item");
    expect(stabilizeStreamingMarkdown("- [ ] Task")).toBe("- [ ] Task");
    expect(stabilizeStreamingMarkdown("- [Link")).toBe(`- [Link](${PENDING_MARKDOWN_LINK})`);
    expect(stabilizeStreamingMarkdown("1. **First")).toBe("1. **First**");
    expect(stabilizeStreamingMarkdown("100 items")).toBe("100 items");
  });

  it("withholds empty new blockquotes and incomplete admonitions until body text arrives", () => {
    for (const input of [
      ">",
      "> ",
      "> [",
      "> [!",
      "> [!NOTE",
      "> [!NOTE]",
      "> [!NOTE]\n",
      "> [!NOTE]\n> ",
    ]) {
      expect(stabilizeStreamingMarkdown(input), input).toBe("");
    }
    expect(stabilizeStreamingMarkdown("> [Click")).toBe(`> [Click](${PENDING_MARKDOWN_LINK})`);
    expect(stabilizeStreamingMarkdown("> [!NOTE]\n> Body")).toBe("> [!NOTE]\n> Body");
    expect(stabilizeStreamingMarkdown("> Line 1\n>")).toBe("> Line 1\n>");
  });
});

describe("stabilizeStreamingMarkdown — fences, tables, HTML, and full prefix stability", () => {
  it("withholds opening fences until content arrives and partial closing fences in quotes/lists", () => {
    for (const input of [
      "Intro\n\n`",
      "Intro\n\n``",
      "Intro\n\n```",
      "Intro\n\n```mermaid",
      "Intro\n\n```mermaid\n",
    ]) {
      expect(stabilizeStreamingMarkdown(input), input).toBe("Intro\n\n");
    }
    expect(stabilizeStreamingMarkdown("Intro\n\n```mermaid\ngraph LR")).toBe(
      "Intro\n\n```mermaid\ngraph LR",
    );
    // Inline syntax inside open code fences stays verbatim.
    expect(stabilizeStreamingMarkdown("```ts\nconst s = `template **not bold")).toBe(
      "```ts\nconst s = `template **not bold",
    );
    // Partial closing fences inside top-level, blockquotes, and deep list items.
    expect(stabilizeStreamingMarkdown("```ts\nconst a = 1;\n``")).toBe("```ts\nconst a = 1;\n");
    expect(stabilizeStreamingMarkdown("```ts\nconst a = 1;\n`` ")).toBe("```ts\nconst a = 1;\n`` ");
    expect(stabilizeStreamingMarkdown("> ```ts\n> const a = 1;\n> ``")).toBe(
      "> ```ts\n> const a = 1;\n",
    );
    expect(stabilizeStreamingMarkdown("10. ```ts\n    const a = 1;\n    ``")).toBe(
      "10. ```ts\n    const a = 1;\n",
    );
  });

  it("withholds unconfirmed table headers, partial separators, and incomplete body rows", () => {
    expect(stabilizeStreamingMarkdown("Intro\n\n| A | B |")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n| A | B |\n| --- |")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n| A | B |\n| --- | --- |")).toBe(
      "Intro\n\n| A | B |\n| --- | --- |",
    );
    expect(stabilizeStreamingMarkdown("Intro\n\n| A | B |\n| --- | --- |\n| 1 | t")).toBe(
      "Intro\n\n| A | B |\n| --- | --- |\n",
    );
    expect(stabilizeStreamingMarkdown("Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |")).toBe(
      "Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
    );
    // Non-table pipe text falls through once line 2 is not a separator.
    expect(stabilizeStreamingMarkdown("| bitwise\nnot a table")).toBe("| bitwise\nnot a table");
  });

  it("withholds incomplete HTML tags and comments without touching math comparisons", () => {
    expect(stabilizeStreamingMarkdown("Before<br")).toBe("Before");
    expect(stabilizeStreamingMarkdown("Before<!-- hidden")).toBe("Before");
    expect(stabilizeStreamingMarkdown("a < b && c > d")).toBe("a < b && c > d");
    expect(stabilizeStreamingMarkdown("List<string")).toBe("List<string");
  });

  it("stays idempotent and produces jump-free MD4C ASTs across every character prefix", async () => {
    const sample = [
      "## Summary of `MarkdownRenderer`",
      "",
      "Check **important details** and [Paseo docs](https://example.com/very/long/documentation) plus `packages/app/src/components/markdown/renderer.tsx`.",
      "",
      "Here are the next steps:",
      "- First item with ~~old~~ and *new*",
      "- [ ] Task item",
      "",
      "1. **Ordered** item",
      "",
      "> [!NOTE]",
      "> Helpful callout body.",
      "",
      "```mermaid",
      "graph LR",
      "A --> B",
      "```",
      "",
      "| Stage | Result |",
      "| --- | --- |",
      "| Step 1 | Ready |",
      "| Step 2 | Done |",
      "",
      "Finished.",
    ].join("\n");

    const incremental = createStreamingMarkdownStabilizer();
    for (let end = 0; end <= sample.length; end++) {
      const prefix = sample.slice(0, end);
      const stabilized = stabilizeStreamingMarkdown(prefix);
      // Incremental checkpoint must match cold stabilization on every prefix.
      expect(incremental.stabilize(prefix), `incremental parity at ${end}`).toBe(stabilized);
      // Idempotence invariant
      expect(stabilizeStreamingMarkdown(stabilized), `idempotent at ${end}`).toBe(stabilized);

      if (!stabilized) continue;
      const ast = await parseMarkdown(
        prepareMarkdownSource(stabilized, "/repo").render(),
        STREAM_FLAGS,
      );
      const nodes = collectNodes(ast);

      for (const node of nodes) {
        // Never emit empty headings, blockquotes, admonitions, code blocks, or list items.
        if (
          node.type === "Heading" ||
          node.type === "Blockquote" ||
          node.type === "Admonition" ||
          node.type === "CodeBlock" ||
          node.type === "ListItem"
        ) {
          expect(
            (node.children?.length ?? 0) > 0,
            `non-empty ${node.type} at prefix ${end}: ${JSON.stringify(stabilized)}`,
          ).toBe(true);
        }
        // Mermaid opening fence never flashes as a partial-language non-mermaid CodeBlock.
        if (node.type === "CodeBlock") {
          expect(node.attributes?.language, `code language at ${end}`).toBe("mermaid");
        }
        // "Here are the next steps:" never explodes into a Setext heading.
        if (node.type === "Heading") {
          const text = collectNodes(node)
            .map((child) => child.content ?? "")
            .join("");
          expect(text, `no setext explosion at ${end}`).not.toContain("Here are the next steps");
        }
        // Raw Markdown delimiters and URLs never leak into prose text nodes.
        if (node.type === "Text") {
          const content = node.content ?? "";
          expect(content, `no raw ** at ${end}`).not.toContain("**");
          expect(content, `no raw backtick at ${end}`).not.toContain("`");
          expect(content, `no raw URL leak at ${end}`).not.toContain("https://example.com");
          expect(content, `no raw table pipe at ${end}`).not.toContain("| Stage");
          expect(content, `no raw admonition tag at ${end}`).not.toContain("[!NOTE");
        }
      }
    }

    // Switching to an unrelated or shorter message resets the checkpoint cleanly.
    expect(incremental.stabilize("```ts\nconst x = 1;\n`")).toBe("```ts\nconst x = 1;\n");
    expect(incremental.stabilize("Plain\nCheck `inline")).toBe("Plain\nCheck `inline`");
  }, 20000);
});

describe("streaming Markdown math safety", () => {
  it("keeps open multiline $$, \\[, and ```math blocks in the tail without splitting mid-equation", () => {
    const blocks = ["$$\na = 1\n\nb = 2\n", "\\[\na = 1\n\nb = 2\n", "```math\na = 1\n\nb = 2\n"];
    for (const openMath of blocks) {
      const source = `Intro.\n\n${openMath}`;
      const split = splitOnce(source);
      expect(split.head).toBe("Intro.\n\n");
      expect(split.tail).toBe(openMath);
    }

    // Even after a blank-line $$ or \[ block closes, it stays together until a following block arrives.
    const closedDollar = "Intro.\n\n$$\na = 1\n\nb = 2\n$$\n";
    expect(splitOnce(closedDollar)).toEqual({
      head: "Intro.\n\n",
      tail: "$$\na = 1\n\nb = 2\n$$\n",
    });
    expect(splitOnce(`${closedDollar}\nAfter.\n`)).toEqual({
      head: closedDollar + "\n",
      tail: "After.\n",
    });

    const closedBracket = "Intro.\n\n\\[\na = 1\n\nb = 2\n\\]\n";
    expect(splitOnce(closedBracket)).toEqual({
      head: "Intro.\n\n",
      tail: "Intro.\n\n\\[\na = 1\n\nb = 2\n\\]\n".slice("Intro.\n\n".length),
    });
    expect(splitOnce(`${closedBracket}\nAfter.\n`)).toEqual({
      head: closedBracket + "\n",
      tail: "After.\n",
    });
  });

  it("withholds dangling math openers and partial closers without auto-closing partial TeX", () => {
    expect(stabilizeStreamingMarkdown("Intro\n\n$$")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n$$\n")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n\\[")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n\\[\n")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n```math")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n```math\n")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Formula: $")).toBe("Formula: ");
    expect(stabilizeStreamingMarkdown("Formula: \\(")).toBe("Formula: ");
    // Currency/escaped trailing dollars are not math openers.
    expect(stabilizeStreamingMarkdown("Price is US$")).toBe("Price is US$");
    expect(stabilizeStreamingMarkdown("Escaped \\$")).toBe("Escaped \\$");

    // Partial TeX content stays literal and is never auto-closed or mangled by inline emphasis/links.
    expect(stabilizeStreamingMarkdown("$$\n\\frac{a}{")).toBe("$$\n\\frac{a}{");
    expect(stabilizeStreamingMarkdown("\\[\n\\frac{a}{")).toBe("\\[\n\\frac{a}{");
    expect(stabilizeStreamingMarkdown("```math\n\\frac{a}{")).toBe("```math\n\\frac{a}{");
    expect(stabilizeStreamingMarkdown("Compute $\\alpha + *x")).toBe("Compute $\\alpha + *x");
    expect(stabilizeStreamingMarkdown("Compute \\(\\alpha + [a")).toBe("Compute \\(\\alpha + [a");

    // Partial closing markers inside open display math are withheld until completed.
    expect(stabilizeStreamingMarkdown("$$\n\\frac{a}{b}\n$")).toBe("$$\n\\frac{a}{b}\n");
    expect(stabilizeStreamingMarkdown("\\[\n\\frac{a}{b}\n\\")).toBe("\\[\n\\frac{a}{b}\n");

    // Currency dollars do not suppress emphasis stabilization later on the line.
    expect(stabilizeStreamingMarkdown("Costs $5 and **bold")).toBe("Costs $5 and **bold**");
    // Closed inline math protects internal * / _ from emphasis stabilization.
    expect(stabilizeStreamingMarkdown("Compute $a * b$ and **bold")).toBe(
      "Compute $a * b$ and **bold**",
    );
    expect(stabilizeStreamingMarkdown("Compute \\(a * b\\) and **bold")).toBe(
      "Compute \\(a * b\\) and **bold**",
    );

    // An unclosed list-nested fence ends once a non-blank line exits the list container.
    expect(stabilizeStreamingMarkdown("- ~~~sh\n  echo ok\nOutside\n$$")).toBe(
      "- ~~~sh\n  echo ok\nOutside\n",
    );
    expect(stabilizeStreamingMarkdown("- ~~~sh\n  echo ok\nOutside **bo")).toBe(
      "- ~~~sh\n  echo ok\nOutside **bo**",
    );
    expect(stabilizeStreamingMarkdown("- ```sh\n  echo ok\nOutside **bo")).toBe(
      "- ```sh\n  echo ok\nOutside **bo**",
    );
    expect(stabilizeStreamingMarkdown("- item\n  - ```\n    code\n  back **bo")).toBe(
      "- item\n  - ```\n    code\n  back **bo**",
    );
    // Exiting a deeper quote clears stale list indent so outer quoted code stays open.
    expect(stabilizeStreamingMarkdown("> > - item\n>\n>   ~~~sh\n> echo **bo")).toBe(
      "> > - item\n>\n>   ~~~sh\n> echo **bo",
    );
  });

  it("maintains incremental stabilizer parity and idempotence across math streaming prefixes", () => {
    const sample = [
      "Inline $a * b$ and \\(c_1 + d_2\\).",
      "",
      "$$",
      "x = 1",
      "",
      "y = 2",
      "$$",
      "",
      "\\[",
      "\\int_0^1 x^2\\,dx",
      "\\]",
      "",
      "```math",
      "\\sum_{i=1}^n i",
      "```",
      "",
      "Done.",
    ].join("\n");

    const incremental = createStreamingMarkdownStabilizer();
    for (let end = 0; end <= sample.length; end++) {
      const prefix = sample.slice(0, end);
      const stabilized = stabilizeStreamingMarkdown(prefix);
      expect(incremental.stabilize(prefix), `incremental parity at ${end}`).toBe(stabilized);
      expect(stabilizeStreamingMarkdown(stabilized), `idempotent at ${end}`).toBe(stabilized);
    }
  });
});
