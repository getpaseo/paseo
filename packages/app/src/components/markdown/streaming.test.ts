import { readFileSync } from "node:fs";
import { parseMarkdown } from "react-native-enriched-markdown/src/web/parseMarkdown";
import { recognizeTextLinks } from "react-native-enriched-markdown/src/web/recognizeTextLinks";
import type { ASTNode } from "react-native-enriched-markdown/src/web/types";
import { describe, expect, it } from "vitest";
import { prepareMarkdownSource } from "./source";
import {
  createStreamingMarkdownSplitter,
  createStreamingMarkdownStabilizer,
  parseStreamingMarkdown,
  PENDING_MARKDOWN_LINK,
  splitStreamingMarkdown,
  stabilizeStreamingMarkdown,
} from "./streaming";

describe("native streaming Markdown", () => {
  it("keeps completed messages together for selection", () => {
    const text = "First.\n\nSecond.\n\nThird.";
    expect(splitStreamingMarkdown(text, false)).toEqual({ head: text, tail: "" });
  });
  it("commits earlier blocks only after the following source line is complete", () => {
    expect(splitStreamingMarkdown("First.\n\nSecond", true).head).toBe("");
    expect(splitStreamingMarkdown("First.\n\nSecond\n", true)).toEqual({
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
    "[label]\n\n[label]: /target\n",
    "[label]: /target\n\n[label]\n",
  ])("keeps an unfinished construct together: %s", (block) => {
    const prefix = "Introduction.\n\n";
    const source = prefix + block;
    const split = splitStreamingMarkdown(source, true);
    expect(split.head.length).toBeLessThanOrEqual(prefix.length);
    expect(split.head + split.tail).toBe(source);
    let previous = 0;
    for (let end = 0; end <= source.length; end++) {
      const prefixSplit = splitStreamingMarkdown(source.slice(0, end), true);
      expect(prefixSplit.head.length, `prefix ${end} of ${source}`).toBeGreaterThanOrEqual(
        previous,
      );
      previous = prefixSplit.head.length;
    }
  });
  it("preserves the indentation that controls fence content and list continuation", () => {
    for (const tail of ["   ```ts\n   const n = 1;\n", "   - first\n     continued\n"]) {
      expect(splitStreamingMarkdown(`Intro.\n\n${tail}`, true)).toEqual({
        head: "Intro.\n\n",
        tail,
      });
    }
  });
  it("keeps unresolved references and HTML in the tail even after later blocks", () => {
    for (const block of ["[label]", "[label]: /target", "<div>body</div>"]) {
      expect(splitStreamingMarkdown(`Intro.\n\n${block}\n\nNext.\n\nEnd.\n`, true).head).toBe(
        "Intro.\n\n",
      );
    }
  });
  it("never retreats or loses source across every prefix of mixed Markdown", () => {
    const fixture = readFileSync(new URL("./streaming.fixture.md", import.meta.url), "utf8");
    let previous = 0;
    for (let end = 0; end <= fixture.length; end++) {
      const text = fixture.slice(0, end);
      const { head, tail } = splitStreamingMarkdown(text, true);
      expect(head.length, `prefix ${end}`).toBeGreaterThanOrEqual(previous);
      expect(head + tail).toBe(text);
      previous = head.length;
    }
    expect(previous).toBeGreaterThan(1000);
  }, 15000);
  it("finds the same boundary incrementally as a full parse of every prefix", () => {
    const fixture = readFileSync(new URL("./streaming.fixture.md", import.meta.url), "utf8");
    const sources = [
      fixture,
      "Intro.\n\n[label]\n\nNext.\n\n[label]: /target\n\nEnd.\n",
      "Intro.\n\n- one\n\n  continued\n\nAfter.\n\n<div>\nbody\n</div>\n\nTail.\n",
    ];
    for (const source of sources) {
      const split = createStreamingMarkdownSplitter();
      for (let end = 0; end <= source.length; end++) {
        const text = source.slice(0, end);
        const completeLines = text.slice(0, text.lastIndexOf("\n") + 1);
        expect(split(completeLines), `prefix ${end}`).toBe(
          splitStreamingMarkdown(completeLines, true).head.length,
        );
      }
    }
  }, 15000);
  it("parses only the source after the settled head", () => {
    const parsed: string[] = [];
    const split = createStreamingMarkdownSplitter((completeLines) => {
      parsed.push(completeLines);
      return parseStreamingMarkdown(completeLines);
    });
    const blocks = Array.from({ length: 200 }, (_, index) => `Paragraph ${index}.\n\n`);
    split(blocks.join(""));
    parsed.length = 0;
    const settled = split(`${blocks.join("")}Next.\n\n`);
    expect(settled).toBe(blocks.join("").length);
    expect(parsed).toEqual(["Paragraph 199.\n\nNext.\n\n"]);
  });
  it("starts over when the source no longer extends the settled head", () => {
    const split = createStreamingMarkdownSplitter();
    expect(split("First.\n\nSecond.\n")).toBe("First.\n\n".length);
    expect(split("Other.\n\nText.\n")).toBe("Other.\n\n".length);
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
