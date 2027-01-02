import { fromMarkdown } from "mdast-util-from-markdown";
import { toNativeLinkRecognition } from "react-native-enriched-markdown/src/utils/regexParser";
import {
  isMarkdownParserReady,
  parseMarkdown,
  parseMarkdownSync,
  preloadMarkdownParser,
} from "react-native-enriched-markdown/src/web/parseMarkdown";
import { recognizeTextLinks } from "react-native-enriched-markdown/src/web/recognizeTextLinks";
import { matchCommandLink } from "@/agent-commands";
import { createForgeShorthand } from "@/git/forge-shorthand";

import { classifyAssistantFileLink } from "@/assistant-file-links";
import { markInlineImages } from "react-native-enriched-markdown/src/web/utils";
import type { ASTNode } from "react-native-enriched-markdown/src/web/types";
import { QueryClient } from "@tanstack/react-query";
import { decodeMarkdownImage, getMarkdownImageStatus } from "./image-decoding";
import { describe, expect, it } from "vitest";
import {
  SYNTAX_THEME_IDS,
  resolveSyntaxColors,
  type SyntaxThemeId,
} from "@getpaseo/highlight/themes";
import { darkTheme, lightTheme, type Theme } from "@/styles/theme";
import { createMarkdownStyles } from "./styles";
import { resolveHostImageContext } from "./renderer";
import {
  isRecognizedLink,
  prepareMarkdownSource,
  PENDING_MARKDOWN_IMAGE,
  PUNCTUATION_BOUNDARY_RANGES,
} from "./source";
import { normalizeMarkdownHtml } from "./html";

it("recognizes complete known commands in inline code", () => {
  const names = new Set(["code-review", "review:fast"]);
  const prepared = prepareMarkdownSource("`/code-review` `/unknown`", undefined, {
    commandNames: names,
  });
  expect(prepared.linkRecognition.inlineCode.test("/code-review")).toBe(true);
  expect(prepared.linkRecognition.inlineCode.test("/unknown")).toBe(
    prepareMarkdownSource("`/unknown`").linkRecognition.inlineCode.test("/unknown"),
  );
  const nonPath = prepareMarkdownSource("`/review:fast`", undefined, { commandNames: names });
  expect(nonPath.linkRecognition.inlineCode.test("/review:fast")).toBe(true);
  expect(matchCommandLink("/code-review", "inline-code", names)).toBe("/code-review");
});

it("resolves authored root-relative links only when the target is a known command", () => {
  const names = new Set(["code-review"]);
  expect(matchCommandLink("/code-review", "markdown", names)).toBe("/code-review");
  expect(matchCommandLink("/code-review/file", "markdown", names)).toBeNull();
  expect(matchCommandLink("/code-review", "text", names)).toBeNull();
  expect(matchCommandLink("https://example.com/code-review", "markdown", names)).toBeNull();
});

it("treats only a parsed path or code span as a link the author did not write", () => {
  expect(isRecognizedLink({ sourceType: "text" })).toBe(true);
  expect(isRecognizedLink({ sourceType: "inline-code" })).toBe(true);
  expect(isRecognizedLink({ sourceType: "markdown" })).toBe(false);
  expect(isRecognizedLink({})).toBe(false);
});

describe("shared Markdown source adaptation", () => {
  it("keeps paragraphs, fences and quotes together for the library", () => {
    const source = "First paragraph.\n\nSecond paragraph.\n\n```ts\nconst n = 1;\n```\n\n> Quote";
    expect(prepareMarkdownSource(source).render()).toBe(source);
  });
  it("resolves workspace images without rewriting code or remote image URLs", () => {
    const source =
      "![Local](assets/a.png)\n\n![Remote](https://example.com/a.png)\n\n```md\n![Code](assets/a.png)\n```";
    const prepared = prepareMarkdownSource(source);
    expect(prepared.images.map((image) => image.source)).toEqual([
      "assets/a.png",
      "https://example.com/a.png",
    ]);
    expect(prepared.render(new Map([["assets/a.png", "blob:cached"]]))).toBe(
      "![Local](<blob:cached>)\n\n![Remote](https://example.com/a.png)\n\n```md\n![Code](assets/a.png)\n```",
    );
  });
  it("resolves reference images and images nested in lists and quotes", () => {
    const prepared = prepareMarkdownSource("> - ![Image][picture]\n\n[picture]: ../a.png");
    expect(prepared.render(new Map([["../a.png", "file:///cache/a.png"]]))).toBe(
      "> - ![Image](<file:///cache/a.png>)\n\n[picture]: ../a.png",
    );
  });
  it("gives an image alone on its line its own paragraph", () => {
    expect(
      prepareMarkdownSource("Before the shot:\n![Shot](https://x/a.png)\nAfter it.").render(),
    ).toBe("Before the shot:\n\n![Shot](https://x/a.png)\n\nAfter it.");
    expect(prepareMarkdownSource("![A](https://x/a.png)\n![B](https://x/b.png)").render()).toBe(
      "![A](https://x/a.png)\n\n![B](https://x/b.png)",
    );
    expect(
      prepareMarkdownSource(
        "Line one\\\n[![Linked](https://x/a.png)](https://x)\nLine three",
      ).render(),
    ).toBe("Line one\n\n[![Linked](https://x/a.png)](https://x)\n\nLine three");
  });
  it("keeps images that share a line with text inline", () => {
    const source = "Icon ![i](https://x/i.png) in text\n![a](https://x/a.png) caption\nNext line";
    expect(prepareMarkdownSource(source).render()).toBe(source);
  });
  it("splits own-line images inside quotes and list items without ending the container", () => {
    expect(prepareMarkdownSource("> Quote text\n> ![Shot](https://x/a.png)\n> More").render()).toBe(
      "> Quote text\n>\n> ![Shot](https://x/a.png)\n>\n> More",
    );
    expect(
      prepareMarkdownSource("- Item text\n  ![Shot](https://x/a.png)\n  More\n- Next").render(),
    ).toBe("- Item text\n\n  ![Shot](https://x/a.png)\n\n  More\n- Next");
    expect(prepareMarkdownSource("- ![Shot](https://x/a.png)\n  Caption line").render()).toBe(
      "- ![Shot](https://x/a.png)\n\n  Caption line",
    );
  });
  it("renders own-line images as blocks through the library parser", async () => {
    const source =
      "Before:\n![Shot](https://x/a.png)\nIcon ![i](https://x/i.png) in text\n> Quoted\n> ![Q](https://x/q.png)";
    const tree = await parseMarkdown(prepareMarkdownSource(source).render(), {
      hardSoftBreaks: true,
      latexMath: false,
    });
    markInlineImages(tree);
    const images: ASTNode[] = [];
    const collect = (node: ASTNode) => {
      if (node.type === "Image") images.push(node);
      node.children?.forEach(collect);
    };
    collect(tree);
    expect(
      images.map((image) => [image.attributes?.url, image.attributes?.isInline === true]),
    ).toEqual([
      ["https://x/a.png", false],
      ["https://x/i.png", true],
      ["https://x/q.png", false],
    ]);
  });
  it("renders linked images that share a line with text inline", async () => {
    // A review bot's summary header: linked badges inside a heading with the score text.
    const reviewHeader =
      '<h2><a href="https://x/retrigger"><picture><source media="(prefers-color-scheme: dark)" srcset="https://x/r-dark.svg"><img alt="Retrigger" src="https://x/r.svg" align="right"></picture></a>Confidence Score: 5/5</h2>';
    const source = [
      reviewHeader,
      "[![Alone](https://x/alone.png)](https://x)",
      "[![a](https://x/a.png)](https://x) [![b](https://x/b.png)](https://x)",
      "See [![gh](https://x/gh.png) GitHub](https://x) for more.",
    ].join("\n\n");
    const tree = await parseMarkdown(prepareMarkdownSource(source).render(), {
      hardSoftBreaks: true,
      latexMath: false,
    });
    markInlineImages(tree);
    const images: ASTNode[] = [];
    const collect = (node: ASTNode) => {
      if (node.type === "Image") images.push(node);
      node.children?.forEach(collect);
    };
    collect(tree);
    expect(
      images.map((image) => [image.attributes?.url, image.attributes?.isInline === true]),
    ).toEqual([
      ["https://x/r.svg", true],
      ["https://x/alone.png", false],
      ["https://x/a.png", true],
      ["https://x/b.png", true],
      ["https://x/gh.png", true],
    ]);
  });
  it("escapes spoiler delimiters only in prose", () => {
    expect(prepareMarkdownSource("Show ||words|| and `||code||`.").render()).toBe(
      "Show \\|\\|words\\|\\| and `||code||`.",
    );
  });
});

it("preserves named and numeric entities as literal rendered text", () => {
  expect(prepareMarkdownSource("AT&amp;T &#x1F600; &#35; heading and `&amp;`").render()).toBe(
    "AT\\&T 😀 \\# heading and `&amp;`",
  );
});

it("preserves the separator before dot-prefixed folders in plain Windows paths", async () => {
  const path = String.raw`C:\Work\.abc\xyz.md`;
  const prepared = prepareMarkdownSource(`Open ${path} or \`${path}\` now.`);
  const tree = recognizeTextLinks(
    await parseMarkdown(prepared.render(), { latexMath: false }),
    prepared.linkRecognition.text,
    prepared.linkRecognition.inlineCode,
  );
  const links: string[] = [];
  function collect(node: ASTNode) {
    if (node.type === "Link") links.push(String(node.attributes?.url));
    node.children?.forEach(collect);
  }
  collect(tree);
  expect(links).toContain(path);
  expect(links).not.toContain(String.raw`C:\Work.abc\xyz.md`);
});

it("keeps backslashes in angle-bracket autolink destinations", () => {
  const source = String.raw`Open <https://example.com/?path=C:\Work\.abc\xyz.md> now.`;
  expect(prepareMarkdownSource(source).render()).toBe(source);
});

function collectLinks(node: ASTNode): string[] {
  const links: string[] = [];
  const visit = (current: ASTNode) => {
    if (current.type === "Link") links.push(String(current.attributes?.url));
    current.children?.forEach(visit);
  };
  visit(node);
  return links;
}

// MD4C does not autolink a bare URL whose dot separator is escaped, so prose keeps its separator.
it.each([
  String.raw`https://example.com/?path=C:\Work\.abc\xyz.md`,
  String.raw`http://example.com/?path=C:\Work\.abc\xyz.md`,
  String.raw`www.example.com/?path=C:\Work\.abc\xyz.md`,
  String.raw`https://example.com/foo。C:\Work\.abc\xyz.md`,
  String.raw`(https://example.com/foo)C:\Work\.abc\xyz.md`,
  String.raw`https://example.com/foo)C:\Work\.abc\xyz.md`,
])("doubles the dot separator in prose that resembles a bare URL: %s", async (text) => {
  const source = `Open ${text} now.`;
  const rendered = prepareMarkdownSource(source).render();
  const doubled = text.split(String.raw`\.`).join(String.raw`\\.`);
  expect(rendered).toBe(`Open ${doubled} now.`);
  const tree = await parseMarkdown(rendered, { latexMath: false });
  expect(JSON.stringify(tree)).toContain(String.raw`\\.abc`);
});

it.each([String.raw`C:\Work\https\.hidden\file.md`, String.raw`C:\www.site\.hidden\file.md`])(
  "preserves dot-folder separators in paths that merely look like URLs: %s",
  async (path) => {
    const prepared = prepareMarkdownSource(`Open ${path} now.`);
    const tree = recognizeTextLinks(
      await parseMarkdown(prepared.render(), { latexMath: false }),
      prepared.linkRecognition.text,
      prepared.linkRecognition.inlineCode,
    );
    expect(collectLinks(tree)).toContain(path);
  },
);

it("keeps ordinary Markdown escapes outside Windows paths", () => {
  const source = String.raw`Escaped \. and \* stay, while C:\Work\file.md links.`;
  expect(prepareMarkdownSource(source).render()).toBe(source);
});

it("keeps baseline rendering when a Windows path segment uses an entity", () => {
  const source = String.raw`Open C:\Work&#46;abc\xyz.md now.`;
  expect(prepareMarkdownSource(source).render()).toBe(String.raw`Open C:\Work\.abc\xyz.md now.`);
});

it("keeps baseline rendering when spoilers mix with a Windows path", () => {
  const source = String.raw`Show ||words|| and C:\Work\.abc\xyz.md.`;
  expect(prepareMarkdownSource(source).render()).toBe(
    String.raw`Show \|\|words\|\| and C:\Work\.abc\xyz.md.`,
  );
});

it("keeps baseline rendering when a Windows path sits inside math", () => {
  const source = String.raw`Formula $C:\Work\.abc\xyz.md$ end.`;
  expect(prepareMarkdownSource(source).render()).toBe(source);
});

it("keeps baseline rendering when math shares the sentence with a Windows path", () => {
  const source = String.raw`Value $x$ at C:\Work\.abc\xyz.md end.`;
  expect(prepareMarkdownSource(source).render()).toBe(source);
});

it("preserves empty table cells while escaping spoilers in cell text", () => {
  const source = "| A || B |\n| --- | --- | --- |\n| x || z |";
  expect(prepareMarkdownSource(source).render()).toBe(
    "| A | | B |\n| --- | --- | --- |\n| x | | z |",
  );
});

it("renders a table directly after a paragraph through the library parser", async () => {
  const source = "**Notes**\n| Item | Detail |\n| --- | --- |\n| A | one |\n| B | two |";
  const separated = "**Notes**\n\n| Item | Detail |\n| --- | --- |\n| A | one |\n| B | two |";
  const flags = { hardSoftBreaks: true, latexMath: false };
  const expected = await parseMarkdown(separated, flags);
  expect(expected.children?.map((node) => node.type)).toEqual(["Paragraph", "Table"]);
  expect(await parseMarkdown(prepareMarkdownSource(source).render(), flags)).toEqual(expected);
});

it.each([
  [
    "a quote",
    "> Notes\n> | Item |\n> | --- |\n> | A |",
    "> Notes\n>\n> | Item |\n> | --- |\n> | A |",
    ["Document", ["Blockquote", "Paragraph", "Table"]],
  ],
  [
    "a list item",
    "- Notes\n  | Item |\n  | --- |\n  | A |\n- Next",
    "- Notes\n\n  | Item |\n  | --- |\n  | A |\n- Next",
    ["Document", ["UnorderedList", ["ListItem", "Paragraph", "Table"], ["ListItem", "Paragraph"]]],
  ],
  [
    "a quoted list item",
    "> - Notes\n>   | Item |\n>   | --- |\n>   | A |",
    "> - Notes\n>\n>   | Item |\n>   | --- |\n>   | A |",
    ["Document", ["Blockquote", ["UnorderedList", ["ListItem", "Paragraph", "Table"]]]],
  ],
  [
    "a quote inside a list item",
    "- > Notes\n  > | Item |\n  > | --- |\n  > | A |",
    "- > Notes\n  >\n  > | Item |\n  > | --- |\n  > | A |",
    ["Document", ["UnorderedList", ["ListItem", ["Blockquote", "Paragraph", "Table"]]]],
  ],
  [
    "aligned columns without outer pipes",
    "Notes\nItem | Detail\n:--- | ---:\nA | one",
    "Notes\n\nItem | Detail\n:--- | ---:\nA | one",
    ["Document", "Paragraph", "Table"],
  ],
  [
    "an entity at the start of a header without outer pipes",
    "Notes\nAT&amp;T | Detail\n--- | ---\nA | one",
    "Notes\n\nAT\\&T | Detail\n--- | ---\nA | one",
    ["Document", "Paragraph", "Table"],
  ],
  [
    "a local image at the start of a header without outer pipes",
    "Notes\n![Local](assets/a.png) | Detail\n--- | ---\nA | one",
    "Notes\n\nLocal | Detail\n--- | ---\nA | one",
    ["Document", "Paragraph", "Table"],
  ],
  [
    "CRLF lines",
    "Notes\r\n| Item |\r\n| --- |\r\n| A |",
    "Notes\r\n\r\n| Item |\r\n| --- |\r\n| A |",
    ["Document", "Paragraph", "Table"],
  ],
  [
    "CR lines",
    "Notes\r| Item |\r| --- |\r| A |",
    "Notes\r\r| Item |\r| --- |\r| A |",
    ["Document", "Paragraph", "Table"],
  ],
  [
    "a quote with CRLF lines",
    "> Notes\r\n> | Item |\r\n> | --- |\r\n> | A |",
    "> Notes\r\n>\r\n> | Item |\r\n> | --- |\r\n> | A |",
    ["Document", ["Blockquote", "Paragraph", "Table"]],
  ],
  [
    "a list item with CRLF lines",
    "- Notes\r\n  | Item |\r\n  | --- |\r\n  | A |\r\n- Next",
    "- Notes\r\n\r\n  | Item |\r\n  | --- |\r\n  | A |\r\n- Next",
    ["Document", ["UnorderedList", ["ListItem", "Paragraph", "Table"], ["ListItem", "Paragraph"]]],
  ],
  [
    "a quote with CR lines",
    "> Notes\r> | Item |\r> | --- |\r> | A |",
    "> Notes\r>\r> | Item |\r> | --- |\r> | A |",
    ["Document", ["Blockquote", "Paragraph", "Table"]],
  ],
  [
    "a list item with CR lines",
    "- Notes\r  | Item |\r  | --- |\r  | A |\r- Next",
    "- Notes\r\r  | Item |\r  | --- |\r  | A |\r- Next",
    ["Document", ["UnorderedList", ["ListItem", "Paragraph", "Table"], ["ListItem", "Paragraph"]]],
  ],
  [
    "a non-interrupting ordered marker with tildes",
    "Intro\n2. ~~~\n   Notes\n   | A |\n   | --- |\n   | x |",
    "Intro\n2. ~~~\n   Notes\n\n   | A |\n   | --- |\n   | x |",
    ["Document", "Paragraph", "Table"],
  ],
  [
    "a non-interrupting ordered marker with backticks",
    "Notes\n2. ```\n   | Item |\n   | --- |\n   | A |",
    "Notes\n2. ```\n\n   | Item |\n   | --- |\n   | A |",
    ["Document", "Paragraph", "Table"],
  ],
])("preserves tables after paragraphs in %s", async (_name, source, separated, expected) => {
  const rendered = prepareMarkdownSource(source).render();
  expect(rendered).toEqual(separated);
  const flags = { hardSoftBreaks: true, latexMath: false };
  function blocks(node: ASTNode): unknown {
    if (node.type === "Paragraph" || node.type === "Table") return node.type;
    return [node.type, ...(node.children ?? []).map(blocks)];
  }
  expect(blocks(await parseMarkdown(rendered, flags))).toEqual(expected);
});

it.each([
  [
    "a literal backslash",
    "Notes\\\n| Item |\n| --- |\n| A |",
    "Notes\\\n\n| Item |\n| --- |\n| A |",
    "Notes\\",
  ],
  [
    "an entity and literal backslash with LF lines",
    "AT&amp;T\\\n| Item |\n| --- |\n| A |",
    "AT\\&T\\\n\n| Item |\n| --- |\n| A |",
    "AT&T\\",
  ],
  [
    "an entity and literal backslash with CRLF lines",
    "AT&amp;T\\\r\n| Item |\r\n| --- |\r\n| A |",
    "AT\\&T\\\r\n\r\n| Item |\r\n| --- |\r\n| A |",
    "AT&T\\",
  ],
  [
    "an entity and literal backslash with CR lines",
    "AT&amp;T\\\r| Item |\r| --- |\r| A |",
    "AT\\&T\\\r\r| Item |\r| --- |\r| A |",
    "AT&T\\",
  ],
])(
  "preserves paragraph text before an interrupting table in %s",
  async (_name, source, separated, text) => {
    const rendered = prepareMarkdownSource(source).render();
    expect(rendered).toEqual(separated);
    const tree = await parseMarkdown(rendered, { hardSoftBreaks: true, latexMath: false });
    expect(tree.children?.map((node) => node.type)).toEqual(["Paragraph", "Table"]);
    expect(tree.children?.[0]?.children?.map((node) => node.content).join("")).toEqual(text);
  },
);

it.each([
  "```yaml\n---\nkey: value\n---\n```\n",
  "~~~md\n| Item |\n| --- |\n| A |\n~~~\n",
  "````md\n```\n| Item |\n| --- |\n```\n`````\n",
  "> ```md\n> | Item |\n> | --- |\n> ```\n",
  "> ```md\n> Code\n",
  "- ```md\n  Code\n",
  "    ```\n\n",
  "```not`a-fence\n",
])("renders a table after a fence without changing its code: %s", async (prefix) => {
  const table = "| Item |\n| --- |\n| A |";
  const rendered = prepareMarkdownSource(`${prefix}Notes\n${table}`).render();
  expect(rendered).toEqual(`${prefix}Notes\n\n${table}`);
  const tree = await parseMarkdown(rendered, { hardSoftBreaks: true, latexMath: false });
  expect(tree.children?.slice(-2).map((node) => node.type)).toEqual(["Paragraph", "Table"]);
});

it.each([
  "| Item | Detail |\n| --- | --- |\n" + "| A | one |\n".repeat(100),
  "Notes\n\n| Item | Detail |\n| --- | --- |\n" + "| A | one |\n".repeat(100),
  "Notes\n\n| Item |\n| --- |\n| A |",
  "| Item |\n| --- |\n| A |",
  "```md\nNotes\n| Item |\n| --- |\n| A |\n```",
  "```yaml\n---\nkey: value\n---\n```",
  "```yaml\n---\nkey: value",
  "~~~md\n| Item |\n| --- |\n| A |\n~~~",
  "````md\n```\n| Item |\n| --- |\n```\n````",
  "    Notes\n    | Item |\n    | --- |\n    | A |",
  "Notes\n| Item | Detail |\n| --- |\n| A |",
])("leaves separated tables and table-like text unchanged: %s", (source) => {
  expect(prepareMarkdownSource(source).render()).toEqual(source);
});

it.each([
  "src/components/message.tsx",
  "C:\\repo\\file.ts",
  "docs/说明.md",
  "my%20file.ts",
  "src/file.ts:10-20",
  "src/file.ts(10,2)",
])("recognizes inline paths through the file resolver: %s", (path) => {
  const prepared = prepareMarkdownSource(`Open \`${path}\`.`, "/repo");
  expect(prepared.linkRecognition.inlineCode?.test(path)).toBe(true);
  expect(prepared.linkSource(path, "inline-code")).toEqual({
    href: path,
    text: path,
    sourceType: "inline-code",
  });
});

it("preserves stable inline-code file classification through the library parser", async () => {
  const paths = [
    "src/app/[id].tsx",
    "src/app/(tabs)/index.tsx",
    "src/a$b.ts",
    ".gitignore",
    "src/index.ts#L10-L20",
    "src/index.ts:10-20",
    "src/index.ts:20-10",
    "src/index.ts#L0",
    "src/index.ts?raw",
    "before/after",
    "word.word",
    "README.md",
    "./scripts/run",
    "src/file.ts(10,2)",
    "src/file.ts lines 10-20",
    "/tmp/[route].tsx",
    "file:///tmp/file.ts#L10-L20",
  ];
  const source = paths.map((path) => `\`${path}\``).join(" and ");
  const prepared = prepareMarkdownSource(source, "/repo");
  const tree = recognizeTextLinks(
    await parseMarkdown(prepared.render(), { latexMath: false }),
    prepared.linkRecognition.text,
    prepared.linkRecognition.inlineCode,
  );
  const links: string[] = [];
  function collect(node: ASTNode) {
    if (node.type === "Link") links.push(String(node.attributes?.url));
    node.children?.forEach(collect);
  }
  collect(tree);
  expect(links).toEqual([
    "src/app/[id].tsx",
    "src/app/(tabs)/index.tsx",
    "src/a$b.ts",
    ".gitignore",
    "src/index.ts#L10-L20",
    "src/index.ts:10-20",
    "README.md",
    "./scripts/run",
    "src/file.ts(10,2)",
    "/tmp/[route].tsx",
    "file:///tmp/file.ts#L10-L20",
  ]);
  expect(
    classifyAssistantFileLink("src/index.ts#L10-L20", { workspaceRoot: "/repo" }),
  ).toMatchObject({ target: { path: "/repo/src/index.ts", lineStart: 10, lineEnd: 20 } });
});

it("lets the engine own code boundaries while classifying candidate values", async () => {
  const source = [
    "```ts\n`src/fenced.ts`\n```",
    "`` src/app/[id].tsx `` and `  src/spaced.ts  `",
    "``src/a`b.ts`` and `src/after.ts`",
    "\\`src/escaped.ts` and `src/final.ts`",
    "`\nsrc/newline.ts\n`",
    "[`src/explicit.ts`](https://example.com)",
  ].join("\n\n");
  const prepared = prepareMarkdownSource(source, "/repo");
  const tree = recognizeTextLinks(
    await parseMarkdown(prepared.render(), { latexMath: false }),
    prepared.linkRecognition.text,
    prepared.linkRecognition.inlineCode,
  );
  const recognized: string[] = [];
  function collect(node: ASTNode) {
    if (node.type === "Link" && node.attributes?.recognizedLink === "true") {
      recognized.push(String(node.attributes.url));
    }
    node.children?.forEach(collect);
  }
  collect(tree);
  expect(recognized).toEqual([
    "src/app/[id].tsx",
    " src/spaced.ts ",
    "src/a`b.ts",
    "src/after.ts",
    "src/escaped.ts",
    "src/final.ts",
    "src/newline.ts",
  ]);
});

it("recognizes forge references in prose but not in code, links or paths", async () => {
  const shorthand = createForgeShorthand({
    forge: "gitlab",
    remoteUrl: "git@gitlab.com:g/p.git",
  })!;
  const source = [
    "Fixed in #12 and !13, see g/sub/q#14 and https://example.com/a#15.",
    "`#16` and [#17](https://example.com) and src/app/index.ts and src/a/b/c#18",
    "```\n#19\n```",
  ].join("\n\n");
  const prepared = prepareMarkdownSource(source, "/repo", {
    forgeReferencePattern: shorthand.pattern,
  });
  const tree = recognizeTextLinks(
    await parseMarkdown(prepared.render(), { latexMath: false }),
    prepared.linkRecognition.text,
    prepared.linkRecognition.inlineCode,
  );
  const recognized: string[] = [];
  function collect(node: ASTNode) {
    if (node.type === "Link" && node.attributes?.recognizedLink === "true") {
      recognized.push(String(node.attributes.url));
    }
    node.children?.forEach(collect);
  }
  collect(tree);
  expect(recognized).toEqual(["#12", "!13", "g/sub/q#14", "src/app/index.ts", "src/a/b/c#18"]);
  expect(recognized.map((url) => shorthand.resolve(url))).toEqual([
    "https://gitlab.com/g/p/-/issues/12",
    "https://gitlab.com/g/p/-/merge_requests/13",
    "https://gitlab.com/g/sub/q/-/issues/14",
    null,
    "https://gitlab.com/src/a/b/c/-/issues/18",
  ]);
  // A rejected native regex silently falls back to no recognition at all.
  expect(toNativeLinkRecognition(prepared.linkRecognition).text).toMatchObject({
    isDisabled: false,
    isDefault: false,
  });
});

it.each([
  ["변경한 src/코드.ts:24에서 확인하세요.", ["src/코드.ts:24"]],
  ["docs/요약.md를 확인하세요.", ["docs/요약.md"]],
  ["/tmp/한글/요약.md에 있습니다.", ["/tmp/한글/요약.md"]],
  ["README.md와 src/main.ts:12-15를 참고하세요.", ["README.md", "src/main.ts:12-15"]],
  ["src/코드.ts:12:3부터 확인", ["src/코드.ts:12:3"]],
  ["docs/요약.md에디터.txt", ["docs/요약.md에디터.txt"]],
  ["docs/구현.md에서/결과.md", ["docs/구현.md에서/결과.md"]],
  ["docs/요약.md에는 내용이 있다", ["docs/요약.md"]],
  ["src/a.ts에서는 확인", ["src/a.ts"]],
  ["src/a.ts에서도", ["src/a.ts"]],
  ["src/a.ts와의 차이", ["src/a.ts"]],
  ["src/a.ts:12에는", ["src/a.ts:12"]],
  ["src/a.ts입니다", ["src/a.ts"]],
  ["src/a.ts이다", ["src/a.ts"]],
  ["src/a.ts에서도입니다", ["src/a.ts"]],
  ["docs/요약.md에는이다", ["docs/요약.md"]],
  ["src/a.ts:12입니다", ["src/a.ts:12"]],
  ["src/a.ts:12이다", ["src/a.ts:12"]],
  ["설명서.md를수정", []],
  ["见 src/app/main.ts，还有", ["src/app/main.ts"]],
  ["改了 src/a/b/c，然后", ["src/a/b/c"]],
  ["src/foo.ts、src/bar.ts", ["src/foo.ts", "src/bar.ts"]],
  ["查看：docs/说明.md:12。", ["docs/说明.md:12"]],
  ["see src/app/main.ts, ok", ["src/app/main.ts"]],
])("recognizes bare file paths next to sentence punctuation: %s", async (source, expected) => {
  const prepared = prepareMarkdownSource(source, "/repo");
  const tree = recognizeTextLinks(
    await parseMarkdown(prepared.render(), { latexMath: false }),
    prepared.linkRecognition.text,
    prepared.linkRecognition.inlineCode,
  );
  const parts = tree.children?.[0]?.children ?? [];
  expect(parts.map((node) => node.content ?? node.children?.[0]?.content).join("")).toBe(source);
  expect(parts.filter((node) => node.type === "Link").map((node) => node.attributes?.url)).toEqual(
    expected,
  );
  expect(toNativeLinkRecognition(prepared.linkRecognition).text).toMatchObject({
    isDisabled: false,
    isDefault: false,
  });
});

describe("bare URL sentence punctuation", () => {
  it.each([".", ",", ";", ":", "!", "?", ")", ").", "...", "?!"])(
    "leaves %s outside the link and preserves the rendered sentence",
    async (punctuation) => {
      const url = "https://github.com/getpaseo/paseo/pull/7357";
      const source = `${url}${punctuation} Not merged.`;
      const prepared = prepareMarkdownSource(source);
      const tree = recognizeTextLinks(
        await parseMarkdown(prepared.render(), { latexMath: false }),
        prepared.linkRecognition.text,
        prepared.linkRecognition.inlineCode,
      );
      expect(tree.children?.[0]?.children).toEqual([
        {
          type: "Link",
          attributes: { url },
          children: [{ type: "Text", content: url }],
        },
        { type: "Text", content: `${punctuation} Not merged.` },
      ]);
    },
  );

  it.each([
    "https://example.com/a.b",
    "https://example.com/a?foo=bar&baz=2",
    "https://example.com/a#L10",
    "https://en.wikipedia.org/wiki/Function_(mathematics)",
    "https://example.com/a_(b_(c))",
  ])("preserves internal URL punctuation: %s", async (url) => {
    const tree = await parseMarkdown(prepareMarkdownSource(`${url}.`).render());
    expect(tree.children?.[0]?.children).toEqual([
      {
        type: "Link",
        attributes: { url },
        children: [{ type: "Text", content: url }],
      },
      { type: "Text", content: "." },
    ]);
  });

  it.each([
    ["http://127.0.0.1:8059/?token=t-1", ""],
    ["http://example.com:8080/a", "."],
    ["http://localhost:8059/?token=t-1", "."],
    ["http://localhost:8059/?token=t-1", ")"],
    ["http://user@127.0.0.1:8059/?token=t-1", '"'],
    ["http://user:pass@127.0.0.1:8059/?token=t-1", ""],
    ["http://localhost", ":"],
    ["http://[::1]:8059/?token=t-1", "'"],
    ["https://github.com/o/r/compare/main...user:repo:fix/branch", ""],
    ["https://example.com/a:b/c", ":"],
  ])("links %s whole and leaves %j outside", async (url, punctuation) => {
    const prepared = prepareMarkdownSource(`See ${url}${punctuation} now`);
    const tree = recognizeTextLinks(
      await parseMarkdown(prepared.render(), { latexMath: false }),
      prepared.linkRecognition.text,
      prepared.linkRecognition.inlineCode,
    );
    expect(tree.children?.[0]?.children).toEqual([
      { type: "Text", content: "See " },
      {
        type: "Link",
        attributes: expect.objectContaining({ url }),
        children: [{ type: "Text", content: url }],
      },
      { type: "Text", content: `${punctuation} now` },
    ]);
  });

  it.each(["[Authored](https://example.com/a.)", "<https://example.com/a.>"])(
    "preserves punctuation in explicit destinations: %s",
    async (source) => {
      const tree = await parseMarkdown(prepareMarkdownSource(source).render());
      expect(tree.children?.[0]?.children?.[0]?.attributes?.url).toBe("https://example.com/a.");
    },
  );

  it.each([
    ["https://a.com、https://b.com！", ["https://a.com", "、", "https://b.com", "！"]],
    ["https://a.com（说明）以及", ["https://a.com", "（说明）以及"]],
    ["看这里：https://example.com/foo，还有", ["看这里：", "https://example.com/foo", "，还有"]],
    ["（https://example.com/a）", ["（", "https://example.com/a", "）"]],
    ["见【https://example.com/a】。", ["见【", "https://example.com/a", "】。"]],
    ["“https://example.com/a”…", ["“", "https://example.com/a", "”…"]],
    [
      "见https://zh.wikipedia.org/wiki/人工智能。",
      ["见", "https://zh.wikipedia.org/wiki/人工智能", "。"],
    ],
    // After a space md4c autolinks the URL itself, so its own scan must stop at the same characters.
    ["上线至 https://example.com/intake。", ["上线至 ", "https://example.com/intake", "。"]],
    ["见 https://example.com/a/b，还有", ["见 ", "https://example.com/a/b", "，还有"]],
    ["见 https://example.com/a（说明）以及", ["见 ", "https://example.com/a", "（说明）以及"]],
    ["见 https://example.com/?q=1、下一个", ["见 ", "https://example.com/?q=1", "、下一个"]],
    ["참고 https://example.com/a#b”까지", ["참고 ", "https://example.com/a#b", "”까지"]],
    [
      "见 https://example.com/a、https://example.com/b。",
      ["见 ", "https://example.com/a", "、", "https://example.com/b", "。"],
    ],
    ["（见 https://example.com/a）", ["（见 ", "https://example.com/a", "）"]],
    ["【见 https://example.com/a】", ["【见 ", "https://example.com/a", "】"]],
    ["「见 https://example.com/a」", ["「见 ", "https://example.com/a", "」"]],
    ["《见 https://example.com/a》", ["《见 ", "https://example.com/a", "》"]],
    ["见 https://example.com/a；还有", ["见 ", "https://example.com/a", "；还有"]],
    ["见 https://example.com/a：说明", ["见 ", "https://example.com/a", "：说明"]],
    [
      "见 https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87。",
      ["见 ", "https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87", "。"],
    ],
    [
      "见 https://zh.wikipedia.org/wiki/人工智能 ok",
      ["见 ", "https://zh.wikipedia.org/wiki/人工智能", " ok"],
    ],
    [
      "见 https://zh.wikipedia.org/wiki/中文。",
      ["见 ", "https://zh.wikipedia.org/wiki/中文", "。"],
    ],
    ["见 https://中文.example.com/路径。", ["见 ", "https://中文.example.com/路径", "。"]],
    [
      "见 https://en.wikipedia.org/wiki/Foo_(bar)。",
      ["见 ", "https://en.wikipedia.org/wiki/Foo_(bar)", "。"],
    ],
    [
      "见 (https://en.wikipedia.org/wiki/Foo_(bar))。",
      ["见 (", "https://en.wikipedia.org/wiki/Foo_(bar)", ")。"],
    ],
    ["见 https://example.com。", ["见 ", "https://example.com", "。"]],
    ["见 www.example.com/a。", ["见 ", "http://www.example.com/a", "。"]],
  ])("ends a bare URL at CJK and typographic punctuation: %s", async (source, expected) => {
    const prepared = prepareMarkdownSource(source);
    const tree = recognizeTextLinks(
      await parseMarkdown(prepared.render(), { latexMath: false }),
      prepared.linkRecognition.text,
      prepared.linkRecognition.inlineCode,
    );
    const parts = (tree.children?.[0]?.children ?? []).map((node) =>
      node.type === "Link" ? String(node.attributes?.url) : String(node.content),
    );
    expect(parts).toEqual(expected);
    expect(toNativeLinkRecognition(prepared.linkRecognition).text).toMatchObject({
      isDisabled: false,
      isDefault: false,
    });
  });

  it.each([
    ["https://example.com/very/long/pa…", "https://example.com/very/long/path"],
    ["见 https://example.com/a。", "https://example.com/a"],
    ["see https://example.com/a for more", "https://example.com/b"],
  ])("keeps a URL in link text as text: [%s](%s)", async (text, url) => {
    const tree = await parseMarkdown(prepareMarkdownSource(`[${text}](${url})`).render());
    expect(tree.children?.[0]?.children).toEqual([
      { type: "Link", attributes: { url }, children: [{ type: "Text", content: text }] },
    ]);
  });

  it("keeps md4c and text link recognition aligned on every punctuation boundary range", async () => {
    const isBoundary = (codePoint: number) =>
      PUNCTUATION_BOUNDARY_RANGES.some(([start, end]) => codePoint >= start && codePoint <= end);

    const boundaryCodePoints: number[] = [];
    const adjacentNonBoundaryCodePoints = new Set<number>();
    for (const [start, end] of PUNCTUATION_BOUNDARY_RANGES) {
      for (let cp = start; cp <= end; cp++) {
        boundaryCodePoints.push(cp);
      }
      if (!isBoundary(start - 1)) adjacentNonBoundaryCodePoints.add(start - 1);
      if (!isBoundary(end + 1)) adjacentNonBoundaryCodePoints.add(end + 1);
    }

    const extract = async (source: string, runTextRecognition: boolean) => {
      const prepared = prepareMarkdownSource(source);
      const parsed = await parseMarkdown(prepared.render(), { latexMath: false });
      const tree = runTextRecognition
        ? recognizeTextLinks(
            parsed,
            prepared.linkRecognition.text,
            prepared.linkRecognition.inlineCode,
          )
        : parsed;
      return (tree.children?.[0]?.children ?? []).map((node) =>
        node.type === "Link" ? String(node.attributes?.url) : String(node.content),
      );
    };

    for (const cp of boundaryCodePoints) {
      const ch = String.fromCodePoint(cp);
      // After a space, md4c autolinks directly; without a space, recognizeTextLinks owns it.
      expect(await extract(`见 https://example.com/a${ch}后`, false)).toEqual([
        "见 ",
        "https://example.com/a",
        `${ch}后`,
      ]);
      expect(await extract(`见https://example.com/a${ch}后`, true)).toEqual([
        "见",
        "https://example.com/a",
        `${ch}后`,
      ]);
    }

    for (const cp of adjacentNonBoundaryCodePoints) {
      const ch = String.fromCodePoint(cp);
      expect(await extract(`见 https://example.com/a${ch}后`, false)).toEqual([
        "见 ",
        `https://example.com/a${ch}后`,
      ]);
      expect(await extract(`见https://example.com/a${ch}后`, true)).toEqual([
        "见",
        `https://example.com/a${ch}后`,
      ]);
    }
  });
});

it("requires workspace context for relative inline paths and escapes literal regex characters", () => {
  const source = "`src/app/[id].tsx` and `src/a+b.ts` and `README.md` and `/tmp/file.ts`";
  const withoutWorkspace = prepareMarkdownSource(source).linkRecognition.inlineCode;
  expect(withoutWorkspace.test("src/app/[id].tsx")).toBe(false);
  expect(withoutWorkspace.test("README.md")).toBe(false);
  expect(withoutWorkspace.test("/tmp/file.ts")).toBe(true);
  const prepared = prepareMarkdownSource(source, "/repo");
  const native = toNativeLinkRecognition(prepared.linkRecognition);
  const pattern = new RegExp(native.inlineCode.pattern);
  expect(pattern.test("src/app/[id].tsx")).toBe(true);
  expect(pattern.test("src/a+b.ts")).toBe(true);
  expect(pattern.test("src/app/i.tsx")).toBe(false);
  expect(pattern.test("src/ab.ts")).toBe(false);
});

it("recognizes bare Unicode filenames and preserves inline-code URLs", () => {
  const prepared = prepareMarkdownSource("Read 说明.md, or `https://example.com`.");
  expect([..."说明.md,".matchAll(prepared.linkRecognition.text)].map(([text]) => text)).toEqual([
    "说明.md",
  ]);
  expect(prepared.linkRecognition.inlineCode?.test("https://example.com")).toBe(true);
});

it("keeps explicit and inline-code links distinct when their URL strings match", () => {
  const url = "/tmp/my%20file.ts";
  const prepared = prepareMarkdownSource(`[open](${url}) and \`${url}\``);
  expect(prepared.linkSource(url, "markdown")).toEqual({ href: url, text: url });
  expect(prepared.linkSource(url, "inline-code")).toEqual({
    href: url,
    text: url,
    sourceType: "inline-code",
  });
});

it("keeps workspace-relative hover titles on explicit absolute file links", () => {
  expect(prepareMarkdownSource("[Open](/repo/src/file.ts:42-45)", "/repo").render()).toBe(
    '[Open](/repo/src/file.ts:42-45 "src/file.ts:42-45")',
  );
});

it.each([
  [
    "an angle-bracket destination",
    "[Open](</repo/src/file.ts>)",
    '[Open](</repo/src/file.ts> "src/file.ts")',
  ],
  ["an escaped slash", "[Open](\\/repo/src/file.ts)", '[Open](\\/repo/src/file.ts "src/file.ts")'],
  [
    "an escaped separator",
    "[Open](/repo\\/src/file.ts)",
    '[Open](/repo\\/src/file.ts "src/file.ts")',
  ],
  [
    "a character reference",
    "[Open](&#x2F;repo/src/file.ts)",
    '[Open](&#x2F;repo/src/file.ts "src/file.ts")',
  ],
])("keeps the workspace hover title on a link written with %s", (_form, source, rendered) => {
  expect(prepareMarkdownSource(source, "/repo").render()).toBe(rendered);
});

it("leaves links outside the workspace as written", () => {
  const source = "[Docs](https://example.com/repo/x) and [Other](/repository/x) near /repo/x";
  expect(prepareMarkdownSource(source, "/repo").render()).toBe(source);
});

it.each(['""', "''", "()"])("preserves an authored empty link title: %s", (title) => {
  const source = `[Open](/repo/file.ts ${title})`;
  expect(prepareMarkdownSource(source, "/repo").render()).toBe(source);
});

describe("shared Markdown theme colours", () => {
  it.each([
    ["dark", darkTheme],
    ["light", lightTheme],
  ] as const)("uses %s theme colours for tables and task labels", (_name, theme) => {
    const { markdownStyle: style } = createMarkdownStyles(theme, { blockGap: 16 });
    expect(style.table).toMatchObject({
      color: theme.colors.foreground,
      headerTextColor: theme.colors.foreground,
      headerBackgroundColor: theme.colors.surface2,
      rowEvenBackgroundColor: theme.colors.surface0,
      rowOddBackgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
    });
    expect(style.list).toMatchObject({
      color: theme.colors.foreground,
      bulletColor: theme.colors.foregroundMuted,
      markerColor: theme.colors.foregroundMuted,
    });
    expect(style.h6?.color).toBe(theme.colors.foregroundMuted);
    expect(style.taskList).toMatchObject({
      checkedTextColor: theme.colors.foregroundMuted,
      checkedColor: theme.colors.accent,
      checkmarkColor: theme.colors.accentForeground,
      borderColor: theme.colors.foregroundMuted,
    });
  });

  function themedWith(baseTheme: Theme, syntaxThemeId: SyntaxThemeId): Theme {
    const syntax = resolveSyntaxColors(syntaxThemeId, baseTheme.colorScheme);
    return Object.assign({}, baseTheme, { colors: { ...baseTheme.colors, syntax } });
  }

  function codeBlockSyntaxColors(theme: Theme) {
    return createMarkdownStyles(theme, { blockGap: 16 }).markdownStyle.codeBlock?.syntaxColors;
  }

  it.each(
    SYNTAX_THEME_IDS.flatMap((id) => [
      [id, "light", lightTheme],
      [id, "dark", darkTheme],
    ]) as [SyntaxThemeId, string, Theme][],
  )("paints every code block role from the %s syntax theme in %s mode", (id, _mode, baseTheme) => {
    const { syntax } = themedWith(baseTheme, id).colors;
    expect(codeBlockSyntaxColors(themedWith(baseTheme, id))).toEqual(syntax);
  });

  it("repaints code blocks when the mode or the syntax theme changes", () => {
    const githubLight = codeBlockSyntaxColors(themedWith(lightTheme, "github"));
    const githubDark = codeBlockSyntaxColors(themedWith(darkTheme, "github"));
    const catppuccinDark = codeBlockSyntaxColors(themedWith(darkTheme, "catppuccin"));
    const draculaDark = codeBlockSyntaxColors(themedWith(darkTheme, "dracula"));

    expect(githubLight).not.toEqual(githubDark);
    expect(catppuccinDark).not.toEqual(githubDark);
    expect(draculaDark).not.toEqual(githubDark);
    expect(draculaDark).not.toEqual(catppuccinDark);
  });
});

it.each([
  ["dark", darkTheme],
  ["light", lightTheme],
] as const)(
  "uses %s theme colours for quotes, admonitions, code, links and dividers",
  (_name, theme) => {
    const { markdownStyle: style } = createMarkdownStyles(theme, { blockGap: 16 });
    expect(style.blockquote).toMatchObject({
      color: `${theme.colors.foreground}cc`,
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.surface2,
      admonitions: {
        note: { color: theme.colors.accentBright, backgroundColor: theme.colors.surface2 },
        tip: { color: theme.colors.statusSuccess, backgroundColor: theme.colors.surface2 },
        important: { color: theme.colors.statusMerged, backgroundColor: theme.colors.surface2 },
        warning: { color: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
        caution: { color: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
      },
    });
    expect(style.code).toMatchObject({
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface2,
      borderColor: "transparent",
    });
    expect(style.link?.color).toBe(theme.colors.accentBright);
    expect(style.linkVariants?.["^(?!https?://).+"]).toEqual({
      color: theme.colors.accentBright,
    });
    expect(style.thematicBreak?.color).toBe(theme.colors.border);
    expect(style.math).toMatchObject({
      color: theme.colors.foreground,
      backgroundColor: "transparent",
      padding: 8,
      marginTop: 0,
      marginBottom: 16,
      textAlign: "center",
    });
    expect(style.inlineMath).toMatchObject({
      color: theme.colors.foreground,
    });
  },
);

it("uses muted text colour for math when compact and muted", () => {
  const { markdownStyle: style } = createMarkdownStyles(darkTheme, {
    compact: true,
    muted: true,
    blockGap: 12,
  });
  expect(style.math).toMatchObject({
    color: darkTheme.colors.foregroundMuted,
    backgroundColor: "transparent",
    padding: 8,
    marginTop: 0,
    marginBottom: 12,
    textAlign: "center",
  });
  expect(style.inlineMath).toEqual({ color: darkTheme.colors.foregroundMuted });
});

it.each([darkTheme, lightTheme])("supplies the theme selection colour to the renderer", (theme) => {
  expect(createMarkdownStyles(theme, { blockGap: 16 })).toHaveProperty(
    "selectionColor",
    theme.colors.terminal.selectionBackground,
  );
});

describe("GitHub comment HTML normalization", () => {
  it.each([
    [
      '<img alt="P1" src="https://example.com/p1.svg" align="top">',
      "![P1](<https://example.com/p1.svg>)",
    ],
    ['<a href="https://example.com/review">▶</a>', "[▶](<https://example.com/review>)"],
    ["Before<br>After<br/>End", "Before  \nAfter  \nEnd"],
    ["<b>bold</b> and <strong>strong</strong>", "**bold** and **strong**"],
    ["<i>italic</i> and <em>emphasis</em>", "*italic* and *emphasis*"],
    ["Use <code>const n = 1</code>.", "Use `const n = 1`."],
    ["H<sub>2</sub>O and x<sup>2</sup>", "H2O and x2"],
    [
      "<details><summary>Review details</summary>Body **stays**.</details>",
      "**Review details**\n\nBody **stays**.",
    ],
    ["Before<!-- private -->After", "BeforeAfter"],
    [
      "<details><summary><h3>Important Files Changed</h3></summary>Body</details>",
      "**Important Files Changed**\n\nBody",
    ],
    [
      "<details><summary><p>First</p><p>Second</p></summary>Body</details>",
      "**First Second**\n\nBody",
    ],
    ["<span>file.</span>ts", "file.ts"],
    ['<a href="https://example.com">Git</a>Hub', "[Git](<https://example.com>)Hub"],
    ["<span>Git</span><span>Hub</span>", "GitHub"],
    ["<span>Git</span> Hub", "Git Hub"],
    ["<div><span>Keep the content</span></div>", "Keep the content"],
    [
      '<a href="https://example.com"><strong>Review</strong></a>',
      "[**Review**](<https://example.com>)",
    ],
    ['`<img src="literal.png">` and <b>bold</b>', '`<img src="literal.png">` and **bold**'],
    [
      '```html\n<img src="literal.png">\n```\n\n<b>bold</b>',
      '```html\n<img src="literal.png">\n```\n\n**bold**',
    ],
    ['~~~html\n<a href="literal">link</a>\n~~~', '~~~html\n<a href="literal">link</a>\n~~~'],
    [
      '<details><summary>Code</summary>\n\n```html\n<img src="literal.png">\n```\n</details>',
      '**Code**\n\n\n\n```html\n<img src="literal.png">\n```\n',
    ],
    [
      "<https://example.com> and <user@example.com>",
      "<https://example.com> and <user@example.com>",
    ],
  ])("normalizes %s without changing code", (source, expected) => {
    expect(prepareMarkdownSource(source).render()).toBe(expected);
  });

  it("keeps <br> line breaks inside GFM table headers and cells within a single row", async () => {
    const source = [
      "| Col<br>One | Col<br />Two |",
      "| --- | --- |",
      "| First<br>Second<br/>Third | Plain |",
    ].join("\n");
    const tree = await parseMarkdown(prepareMarkdownSource(source).render(), {
      hardSoftBreaks: true,
      latexMath: false,
    });
    const table = tree.children?.find((node) => node.type === "Table");
    expect(table).toBeDefined();
    const headRows = table?.children?.find((node) => node.type === "TableHead")?.children ?? [];
    const bodyRows = table?.children?.find((node) => node.type === "TableBody")?.children ?? [];
    expect(headRows).toHaveLength(1);
    expect(bodyRows).toHaveLength(1);
    const [headCells, bodyCells] = [headRows[0].children ?? [], bodyRows[0].children ?? []];
    expect(headCells[0].children).toEqual([
      { type: "Text", content: "Col" },
      { type: "LineBreak" },
      { type: "Text", content: "One" },
    ]);
    expect(headCells[1].children).toEqual([
      { type: "Text", content: "Col" },
      { type: "LineBreak" },
      { type: "Text", content: "Two" },
    ]);
    expect(bodyCells[0].children).toEqual([
      { type: "Text", content: "First" },
      { type: "LineBreak" },
      { type: "Text", content: "Second" },
      { type: "LineBreak" },
      { type: "Text", content: "Third" },
    ]);
  });

  it.each([
    "<details><summary>Results</summary>\n\n| A | B |\n| - | - |\n| 1<br>2 | 3 |\n</details>",
    "<details><summary>Results</summary>| A | B |\n| - | - |\n| 1<br>2 | 3 |</details>",
    "<details><summary>Results</summary><div>| A | B |\n| - | - |\n| 1<br>2 | 3 |</div></details>",
    "<span></span><div>| A | B |\n| - | - |\n| 1<br>2 | 3 |</div>",
  ])("keeps table <br> inside wrapped table cells: %s", async (source) => {
    const tree = await parseMarkdown(prepareMarkdownSource(source).render(), {
      hardSoftBreaks: true,
      latexMath: false,
    });
    const table = tree.children?.find((node) => node.type === "Table");
    expect(table).toBeDefined();
    const body = table?.children?.find((node) => node.type === "TableBody");
    expect(body?.children).toHaveLength(1);
    expect(body?.children?.[0]?.children?.[0]?.children).toEqual([
      { type: "Text", content: "1" },
      { type: "LineBreak" },
      { type: "Text", content: "2" },
    ]);
  });

  it("recognizes file paths and URLs separated by <br> inside table cells", async () => {
    const source = [
      "| Paths | Mixed | URLs |",
      "| --- | --- | --- |",
      "| src/first.ts<br>src/second.ts | https://example.com/first<br>src/second.ts | https://example.com/first<br>https://example.com/second |",
    ].join("\n");
    const prepared = prepareMarkdownSource(source);
    const linked = recognizeTextLinks(
      await parseMarkdown(prepared.render(), {
        hardSoftBreaks: true,
        latexMath: false,
      }),
      prepared.linkRecognition.text,
      prepared.linkRecognition.inlineCode,
    );
    const table = linked.children?.find((node) => node.type === "Table");
    const row = table?.children?.find((node) => node.type === "TableBody")?.children?.[0];
    expect(row?.children?.[0]?.children).toEqual([
      {
        type: "Link",
        attributes: { url: "src/first.ts", recognizedLink: "true" },
        children: [{ type: "Text", content: "src/first.ts" }],
      },
      { type: "LineBreak" },
      {
        type: "Link",
        attributes: { url: "src/second.ts", recognizedLink: "true" },
        children: [{ type: "Text", content: "src/second.ts" }],
      },
    ]);
    expect(row?.children?.[1]?.children).toEqual([
      {
        type: "Link",
        attributes: { url: "https://example.com/first" },
        children: [{ type: "Text", content: "https://example.com/first" }],
      },
      { type: "LineBreak" },
      {
        type: "Link",
        attributes: { url: "src/second.ts", recognizedLink: "true" },
        children: [{ type: "Text", content: "src/second.ts" }],
      },
    ]);
    expect(row?.children?.[2]?.children).toEqual([
      {
        type: "Link",
        attributes: { url: "https://example.com/first" },
        children: [{ type: "Text", content: "https://example.com/first" }],
      },
      { type: "LineBreak" },
      {
        type: "Link",
        attributes: { url: "https://example.com/second" },
        children: [{ type: "Text", content: "https://example.com/second" }],
      },
    ]);
  });

  it("keeps literal U+2028 outside tables, inline code, and escaped <br> untouched", async () => {
    const source = [
      "before\u2028after `before\u2028after`",
      "",
      "| Inline | Escaped | Entity |",
      "| --- | --- | --- |",
      "| `before\u2028after` | \\<br> | &lt;br&gt; `<br>` |",
    ].join("\n");
    const tree = await parseMarkdown(prepareMarkdownSource(source).render(), {
      hardSoftBreaks: true,
      latexMath: false,
    });
    const collectLineBreaks = (node: ASTNode): number =>
      (node.type === "LineBreak" ? 1 : 0) +
      (node.children?.reduce((count, child) => count + collectLineBreaks(child), 0) ?? 0);
    expect(collectLineBreaks(tree)).toBe(0);

    const paragraph = tree.children?.find((node) => node.type === "Paragraph");
    expect(paragraph?.children).toEqual([
      { type: "Text", content: "before\u2028after " },
      { type: "Code", children: [{ type: "Text", content: "before\u2028after" }] },
    ]);

    const row = tree.children
      ?.find((node) => node.type === "Table")
      ?.children?.find((node) => node.type === "TableBody")?.children?.[0];
    expect(row?.children?.[0]?.children).toEqual([
      { type: "Code", children: [{ type: "Text", content: "before\u2028after" }] },
    ]);
    expect(row?.children?.[1]?.children).toEqual([{ type: "Text", content: "<br>" }]);
    expect(row?.children?.[2]?.children).toEqual([
      { type: "Text", content: "<br> " },
      { type: "Code", children: [{ type: "Text", content: "<br>" }] },
    ]);
    expect(prepareMarkdownSource("<table><tr><td>a<br>b</td></tr></table>").render()).toBe(
      "a  \nb",
    );
  });

  describe("table cell entity line breaks", () => {
    const ENTITIES = ["&#10;", "&#x0A;", "&#xA;", "&#0010;", "&NewLine;", "&#13;", "&#x0D;"];
    const PAIRS = [
      "&#13;&#10;",
      "&#xD;&#xA;",
      "&#13;&NewLine;",
      "&#xD;&#10;",
      "&#0013;&#010;",
      "&#0000013;&#0000010;",
      "&#x00000D;&#x00000A;",
    ];
    const sourceFor = (cell: string) => `| A | B |\n| - | - |\n| ${cell} | z |\n| p | q |`;
    const parse = (src: string) =>
      parseMarkdown(prepareMarkdownSource(src).render(), {
        hardSoftBreaks: true,
        latexMath: false,
      });
    const textBreakText = (left: string, right: string): ASTNode[] => [
      { type: "Text", content: left },
      { type: "LineBreak" },
      { type: "Text", content: right },
    ];
    async function tableOf(source: string, bodyCount = 2) {
      const tree = await parse(source);
      expect(
        tree.children?.map((node) => node.type),
        "an entity newline must not split a table row: top-level nodes",
      ).toEqual(["Table"]);
      const table = tree.children![0];
      const head = table.children?.find((node) => node.type === "TableHead")?.children ?? [];
      const body = table.children?.find((node) => node.type === "TableBody")?.children ?? [];
      expect(head, "an entity newline must not split a table row: header rows").toHaveLength(1);
      expect(body, "an entity newline must not split a table row: body rows").toHaveLength(
        bodyCount,
      );
      for (const row of [...head, ...body]) {
        expect(row.children, "an entity newline must not split a table row: cells").toHaveLength(2);
      }
      return { head, body };
    }
    for (const entity of ENTITIES) {
      it(`case 1: ${entity} in a table cell becomes one LineBreak and keeps both body rows`, async () => {
        const { body } = await tableOf(sourceFor(`x${entity}y`));
        const cell = body[0].children![0];
        expect(cell.children).toEqual(textBreakText("x", "y"));
      });
    }
    it("case 2: &#10; in a table header cell becomes one LineBreak and keeps one header row", async () => {
      const { head } = await tableOf("| H&#10;1 | B |\n| - | - |\n| x | z |\n| p | q |");
      const cell = head[0].children![0];
      expect(cell.children).toEqual(textBreakText("H", "1"));
    });
    it("case 3: &#10; inside strong text in a table cell keeps both body rows", async () => {
      const { body } = await tableOf(sourceFor("**a&#10;b**"));
      const cell = body[0].children![0];
      expect(cell.children).toEqual([{ type: "Strong", children: textBreakText("a", "b") }]);
    });
    it("case 4: <br> and &#10; in two cells of one row keep one body row", async () => {
      const { body } = await tableOf("| A | B |\n| - | - |\n| a<br>b | c&#10;d |", 1);
      const cells = body[0].children!;
      expect(cells[0].children).toEqual(textBreakText("a", "b"));
      expect(cells[1].children).toEqual(textBreakText("c", "d"));
    });
    for (const pair of PAIRS) {
      it(`case 5: ${pair} in a table cell becomes exactly one LineBreak`, async () => {
        const { body } = await tableOf(sourceFor(`x${pair}y`));
        const cell = body[0].children![0];
        expect(cell.children).toEqual(textBreakText("x", "y"));
      });
    }
    it("case 6: <br> followed by &#10; in one cell makes two LineBreaks", async () => {
      const { body } = await tableOf(sourceFor("a<br>&#10;b"));
      const cell = body[0].children![0];
      expect(cell.children).toEqual([
        { type: "Text", content: "a" },
        { type: "LineBreak" },
        { type: "LineBreak" },
        { type: "Text", content: "b" },
      ]);
    });
    it("case 6: &#10; followed by <br> in one cell makes two LineBreaks", async () => {
      const { body } = await tableOf(sourceFor("a&#10;<br>b"));
      const cell = body[0].children![0];
      expect(cell.children).toEqual([
        { type: "Text", content: "a" },
        { type: "LineBreak" },
        { type: "LineBreak" },
        { type: "Text", content: "b" },
      ]);
    });
    it("case 7: &#10; inside a link label in a table cell keeps both body rows", async () => {
      const { body } = await tableOf(sourceFor("[a&#10;b](https://example.com)"));
      const cell = body[0].children![0];
      expect(cell.children).toEqual([
        {
          type: "Link",
          attributes: { url: "https://example.com" },
          children: textBreakText("a", "b"),
        },
      ]);
    });
    it("case 8: &#10; surrounded by spaces in a table cell keeps both body rows", async () => {
      const { body } = await tableOf(sourceFor("a &#10; b"));
      const cell = body[0].children![0];
      expect(cell.children).toEqual(textBreakText("a ", " b"));
    });
    it("case 9: a paragraph still renders &#10; as one LineBreak", async () => {
      const source = "a&#10;b";
      expect(prepareMarkdownSource(source).render()).toBe("a\nb");
      const tree = await parse(source);
      expect(tree.children?.[0].children).toEqual(textBreakText("a", "b"));
    });
    it("case 10: a table after a paragraph does not change how the paragraph renders &#10;", async () => {
      const paragraph = await parse("a&#10;b");
      const tree = await parse("a&#10;b\n\n| A | B |\n| - | - |\n| x&#10;y | z |");
      expect(tree.children?.[0].children).toEqual(paragraph.children?.[0].children);
    });
    it("case 11: other entities in a table cell and &#10; in inline code stay unchanged", async () => {
      const source = "| A | B |\n| - | - |\n| &amp; &#124; &#35; | `&#10;` |";
      expect(prepareMarkdownSource(source).render()).toBe(
        "| A | B |\n| - | - |\n| \\& \\| \\# | `&#10;` |",
      );
      const { body } = await tableOf(source, 1);
      expect(body[0].children![0].children).toEqual([{ type: "Text", content: "& | #" }]);
      expect(body[0].children![1].children).toEqual([
        { type: "Code", children: [{ type: "Text", content: "&#10;" }] },
      ]);
    });
    it("case 12: a backslash-escaped &#10; stays literal in a paragraph and in a table cell", async () => {
      const paragraph = "a\\&#10;b";
      const table = "| A | B |\n| - | - |\n| x\\&#10;y | z |";
      expect(prepareMarkdownSource(paragraph).render()).toBe(paragraph);
      expect(prepareMarkdownSource(table).render()).toBe(table);
      expect((await parse(paragraph)).children?.[0].children).toEqual([
        { type: "Text", content: "a&#10;b" },
      ]);
      const { body } = await tableOf(table, 1);
      expect(body[0].children![0].children).toEqual([{ type: "Text", content: "x&#10;y" }]);
    });
    it("case 13: &#x2028; in a table cell still makes one LineBreak", async () => {
      const { body } = await tableOf("| A | B |\n| - | - |\n| a&#x2028;b | c |", 1);
      const cell = body[0].children![0];
      expect(cell.children).toEqual(textBreakText("a", "b"));
    });
    it("case 15: &#10; followed by &#13; in a table cell makes two LineBreaks", async () => {
      const { body } = await tableOf(sourceFor("x&#10;&#13;y"));
      const cell = body[0].children![0];
      expect(cell.children).toEqual([
        { type: "Text", content: "x" },
        { type: "LineBreak" },
        { type: "LineBreak" },
        { type: "Text", content: "y" },
      ]);
    });
    const longEntities = [
      [
        "a CR entity with eleven digits stays literal and the following &#10; makes one LineBreak",
        "&#00000000013;",
        "&#10;",
      ],
      [
        "a hex CR entity with eight digits stays literal and the following &#xA; makes one LineBreak",
        "&#x0000000D;",
        "&#xA;",
      ],
      [
        "a CR entity one digit over the limit (eight decimal digits) stays literal and the following &#10; makes one LineBreak",
        "&#00000013;",
        "&#10;",
      ],
      [
        "a hex CR entity one digit over the limit (seven hex digits) stays literal and the following &#xA; makes one LineBreak",
        "&#x000000D;",
        "&#xA;",
      ],
    ];
    for (const [title, cr, lf] of longEntities) {
      it(`case 16: ${title}`, async () => {
        const { body } = await tableOf(sourceFor(`x${cr}${lf}y`));
        const cell = body[0].children![0];
        expect(cell.children).toEqual(textBreakText(`x${cr}`, "y"));
      });
    }
  });

  it("preserves emphasis and strong delimiters adjacent to <br> inside table cells", async () => {
    const source = [
      "| A | B |",
      "| --- | --- |",
      "| **方案 B（最猛 · 推荐）**<br>阶梯首充 | **`基准 → 30% → 50%`**<br>*(复购：基准)* |",
    ].join("\n");
    const tree = await parseMarkdown(prepareMarkdownSource(source).render(), {
      hardSoftBreaks: true,
      latexMath: false,
    });
    const row = tree.children
      ?.find((node) => node.type === "Table")
      ?.children?.find((node) => node.type === "TableBody")?.children?.[0];
    expect(row?.children?.[0]?.children).toEqual([
      { type: "Strong", children: [{ type: "Text", content: "方案 B（最猛 · 推荐）" }] },
      { type: "LineBreak" },
      { type: "Text", content: "阶梯首充" },
    ]);
    expect(row?.children?.[1]?.children).toEqual([
      {
        type: "Strong",
        children: [{ type: "Code", children: [{ type: "Text", content: "基准 → 30% → 50%" }] }],
      },
      { type: "LineBreak" },
      { type: "Emphasis", children: [{ type: "Text", content: "(复购：基准)" }] },
    ]);
  });
});

it("preserves backslashes and decodes entities inside HTML code", () => {
  const source = String.raw`<code>\*literal\* &lt;img&gt;</code>`;
  expect(prepareMarkdownSource(source).render()).toBe("`" + String.raw`\*literal\* <img>` + "`");
});

it.each([false, true])(
  "caps inline images to the paragraph line height (compact: %s)",
  (compact) => {
    const { markdownStyle } = createMarkdownStyles(darkTheme, { compact, blockGap: 16 });
    expect(markdownStyle.inlineImage?.size).toBe(markdownStyle.paragraph?.lineHeight);
  },
);

it("shows native SVG badges as alt text without reserving an image box", () => {
  const source = "![P1](https://example.com/p1.svg?v=9) **Finding**";
  const prepared = prepareMarkdownSource(source, undefined, { supportsSvg: false });
  expect(prepared.render()).toBe("P1 **Finding**");
  expect(prepared.images).toEqual([]);
});

it("collapses images that fail to load or decode to their alt text", () => {
  const prepared = prepareMarkdownSource(
    "![Remote](https://example.com/broken.png) and ![Local](broken.png)",
  );
  expect(
    prepared.render(
      new Map([["broken.png", "file:///broken.png"]]),
      new Set(["https://example.com/broken.png", "broken.png"]),
    ),
  ).toBe("Remote and Local");
});

it("preserves angle-bracket image destinations and authored link titles during HTML normalization", () => {
  const prepared = prepareMarkdownSource(
    '![shot](<my file.png>) and [open](<my file.png> "<b>literal title</b>")',
  );
  expect(prepared.images.map((image) => image.source)).toEqual(["my file.png"]);
  expect(prepared.render(new Map([["my file.png", "blob:shot"]]))).toBe(
    '![shot](<blob:shot>) and [open](<my file.png> "<b>literal title</b>")',
  );
});

it("uses the first repeated image reference definition", () => {
  const source = "![chart][image]\n\n[image]: first.png\n[image]: second.png";
  const prepared = prepareMarkdownSource(source);
  expect(prepared.images.map((image) => image.source)).toEqual(["first.png"]);
  expect(prepared.render(new Map([["first.png", "blob:first"]]))).toBe(
    "![chart](<blob:first>)\n\n[image]: first.png\n[image]: second.png",
  );
});

it("preserves authored adjacency in the Greptile header", () => {
  const source =
    '<h2><a href="https://app.greptile.com/api/retrigger?id=81261069"><picture><source media="(prefers-color-scheme: dark)" srcset="https://greptile-static-assets.s3.amazonaws.com/badges/RetriggerDark.svg?v=2"><source media="(prefers-color-scheme: light)" srcset="https://greptile-static-assets.s3.amazonaws.com/badges/Retrigger.svg?v=2"><img alt="Retrigger" src="https://greptile-static-assets.s3.amazonaws.com/badges/Retrigger.svg?v=2" align="right"></picture></a><a href="https://app.greptile.com/paseo/github/getpaseo/paseo/-/pull/6973"><picture><source media="(prefers-color-scheme: dark)" srcset="https://greptile-static-assets.s3.amazonaws.com/badges/ViewInGreptileDark.svg?v=2"><source media="(prefers-color-scheme: light)" srcset="https://greptile-static-assets.s3.amazonaws.com/badges/ViewInGreptile.svg?v=2"><img alt="View in Greptile" src="https://greptile-static-assets.s3.amazonaws.com/badges/ViewInGreptile.svg?v=2" align="right"></picture></a>Confidence Score: 2/5</h2>';
  const rendered = prepareMarkdownSource(source, undefined, { supportsSvg: false }).render();
  expect(rendered).toContain(
    "[Retrigger](<https://app.greptile.com/api/retrigger?id=81261069>)[View in Greptile]",
  );
  expect(rendered).toContain(")Confidence Score: 2/5");
});

it("keeps paragraph, heading and table-row boundaries when stripping HTML", () => {
  const source =
    "<div>First</div><p>Second<br>line</p><h3>Heading</h3><table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>";
  const rendered = prepareMarkdownSource(source).render();
  expect(rendered).toBe("First\n\nSecond  \nline\n\nHeading\n\nA B\n\nC D");
});

it("normalizes images following HTML code in the same HTML block", () => {
  const prepared = prepareMarkdownSource('<code>\nx\n</code>\n<img src="shot.png">');
  expect(prepared.images.map((image) => image.source)).toEqual(["shot.png"]);
  expect(prepared.render(new Map([["shot.png", "blob:shot"]]))).toContain("![](<blob:shot>)");
  expect(prepared.render()).toContain("`\nx\n`");
});

it("preserves literal Markdown punctuation in unsupported and failed image labels", () => {
  const label = String.raw`\*literal\* \[label\]`;
  expect(
    prepareMarkdownSource(`![${label}](badge.svg)`, undefined, { supportsSvg: false }).render(),
  ).toBe(label);
  expect(
    prepareMarkdownSource(`![${label}](https://example.com/badge.png)`).render(
      new Map(),
      new Set(["https://example.com/badge.png"]),
    ),
  ).toBe(label);
});

it("retries transient image decoding failures instead of caching an unavailable image", async () => {
  const client = new QueryClient();
  let attempts = 0;
  const decoded = await client.fetchQuery({
    queryKey: ["markdownImageDecode", "transient.png"],
    retry: 1,
    retryDelay: 0,
    queryFn: () =>
      decodeMarkdownImage("transient.png", (_uri, success, failure) => {
        attempts += 1;
        if (attempts === 1) failure(new Error("temporarily unavailable"));
        else success(20, 20);
      }),
  });
  expect(decoded).toBe(true);
  expect(attempts).toBe(2);
  client.clear();
});

it("reserves pending image geometry until decode succeeds and collapses only confirmed failures", () => {
  const source = "![Local](shot.png)\n\n![Remote](https://example.com/image.png)";
  const prepared = prepareMarkdownSource(source);
  const pending = prepared.render(
    new Map(),
    new Set(),
    new Set(prepared.images.map((image) => image.source)),
  );
  expect(pending.match(/!\[/g)).toHaveLength(2);
  expect(pending).toContain("data:image/png;base64,");
  expect(prepared.render(new Map(), new Set(prepared.images.map((image) => image.source)))).toBe(
    "Local\n\nRemote",
  );
});

it("normalizes a large HTML table into one block per row", () => {
  const cell = "cell".repeat(8);
  const rows = 8000;
  const source = `<table>${`<tr><td>${cell}</td><td>${cell}</td></tr>`.repeat(rows)}</table>`;
  const rendered = normalizeMarkdownHtml(source);
  expect(rendered.split("\n\n")).toHaveLength(rows);
  expect(rendered.startsWith(`${cell} ${cell}`)).toBe(true);
  expect(rendered.endsWith(`${cell} ${cell}`)).toBe(true);
});

it.each([
  "3/4",
  "1.5",
  "v1.2",
  "10/10",
  "2024/10/16",
  "10.0.0.1",
  "word.word",
  "example.com",
  "file.tsxextra",
  "v1.2.3-beta",
  "123/456.789",
  "×/÷",
  "２０２４/１０/１６",
])("leaves non-path tokens unlinked in prose and inline code: %s", (token) => {
  const { linkRecognition } = prepareMarkdownSource(`Value ${token}, then \`${token}\`.`, "/repo");
  expect([...`Value ${token}, then continue.`.matchAll(linkRecognition.text)]).toEqual([]);
  expect(linkRecognition.inlineCode.test(token)).toBe(false);
});

it.each([
  "src/index.ts",
  "README.md",
  "./scripts/run",
  "./x/y",
  "../x/y",
  "/x/y",
  "a/b/c",
  String.raw`C:\Users\x`,
  "src/index.ts:12:3",
  "src/run:12",
  "src/run:12:3",
  "src/run:12-20",
  "~/dev/paseo",
  String.raw`C:\Users\x\file.txt`,
  "file.ts:12",
  "file.ts:12-20",
  "123.ts",
  "FILE.TS",
  "https://example.com/path",
])("recognizes complete paths and URLs in prose: %s", (token) => {
  const { linkRecognition } = prepareMarkdownSource(`Open ${token} then \`${token}\`.`, "/repo");
  expect(
    [...`Open ${token} then continue.`.matchAll(linkRecognition.text)].map(([text]) => text),
  ).toEqual([token]);
});

it.each([
  ["更正此前的进度说明：A/B/C/D 主实验", ["A/B/C/D"]],
  ["修改：src/index.ts，然后提交。", ["src/index.ts"]],
  ["见（docs/说明.md）。", ["docs/说明.md"]],
  ["参考「src/index.ts:12」、「README.md」", ["src/index.ts:12", "README.md"]],
  ["“./scripts/run”…", ["./scripts/run"]],
  ["文档在 docs/说明.md 里", ["docs/说明.md"]],
])("ends prose paths at CJK and typographic punctuation: %s", (source, expected) => {
  const { linkRecognition } = prepareMarkdownSource(source, "/repo");
  expect([...source.matchAll(linkRecognition.text)].map(([text]) => text)).toEqual(expected);
});

it.each([
  "before/after",
  "and/or",
  "input/output",
  "read/write",
  "packages/app",
  "123/file",
  "src/123",
])("leaves extensionless relative paths unlinked in prose and inline code: %s", (token) => {
  const { linkRecognition } = prepareMarkdownSource(
    `Compare ${token}, then \`${token}\`.`,
    "/repo",
  );
  expect([...`Compare ${token}, then continue.`.matchAll(linkRecognition.text)]).toEqual([]);
  expect(linkRecognition.inlineCode.test(token)).toBe(false);
});

it("keeps prose and inline-code recognition enabled through the native regex adapter", () => {
  const { linkRecognition } = prepareMarkdownSource("3/4 src/index.ts");
  const native = toNativeLinkRecognition(linkRecognition);
  expect(native.text).toMatchObject({
    pattern: linkRecognition.text.source,
    isDisabled: false,
    isDefault: false,
  });
  expect(native.inlineCode).toMatchObject({
    pattern: linkRecognition.inlineCode.source,
    isDisabled: false,
    isDefault: false,
  });
});

it.each([undefined, "file:///cache/shot.png"])(
  "reserves a native workspace image while acquiring or decoding %s",
  (url) => {
    const status = getMarkdownImageStatus({
      canAcquire: true,
      url,
      acquisitionFailed: false,
      decodeFailed: false,
      decoded: false,
    });
    expect(status).toBe("pending");
    const prepared = prepareMarkdownSource("Before ![image](shot.png) after", undefined, {
      supportsSvg: false,
    });
    const rendered = prepared.render(new Map(), new Set(), new Set(["shot.png"]));
    expect(rendered).toBe(`Before ![image](<${PENDING_MARKDOWN_IMAGE}>) after`);
    expect(fromMarkdown(rendered).children).toMatchObject([
      {
        type: "paragraph",
        children: [
          { type: "text", value: "Before " },
          { type: "image", url: PENDING_MARKDOWN_IMAGE },
          { type: "text", value: " after" },
        ],
      },
    ]);
  },
);

it.each([
  { acquisitionFailed: true, decodeFailed: false },
  { acquisitionFailed: false, decodeFailed: true },
])("collapses confirmed native image failures to alt text: %s", (failure) => {
  expect(
    getMarkdownImageStatus({
      canAcquire: true,
      url: "file:///cache/shot.png",
      decoded: false,
      ...failure,
    }),
  ).toBe("unavailable");
  const prepared = prepareMarkdownSource("Before ![image](shot.png) after", undefined, {
    supportsSvg: false,
  });
  expect(prepared.render(new Map(), new Set(["shot.png"]), new Set(["shot.png"]))).toBe(
    "Before image after",
  );
});

it("replaces the native placeholder only after the resolved URL decodes", () => {
  const url = "file:///cache/shot.png";
  expect(
    getMarkdownImageStatus({
      canAcquire: true,
      url,
      acquisitionFailed: false,
      decodeFailed: false,
      decoded: true,
    }),
  ).toBe("ready");
  const prepared = prepareMarkdownSource("![image](shot.png)", undefined, { supportsSvg: false });
  expect(prepared.render(new Map([["shot.png", url]]))).toBe(`![image](<${url}>)`);
});

it("makes the web Markdown container selectable in Safari as well as unprefixed browsers", () => {
  expect(createMarkdownStyles(lightTheme, { blockGap: 12 }).containerStyle).toEqual({
    userSelect: "text",
    WebkitUserSelect: "text",
  });
});

it("caches static markdown styles per theme and variant options", () => {
  const darkRegular1 = createMarkdownStyles(darkTheme, {
    compact: false,
    muted: false,
    blockGap: 16,
  });
  const darkRegular2 = createMarkdownStyles(darkTheme, {
    compact: false,
    muted: false,
    blockGap: 16,
  });
  const darkCompact = createMarkdownStyles(darkTheme, {
    compact: true,
    muted: false,
    blockGap: 16,
  });
  const darkCompactMuted = createMarkdownStyles(darkTheme, {
    compact: true,
    muted: true,
    blockGap: 16,
  });
  const darkTightGap = createMarkdownStyles(darkTheme, {
    compact: false,
    muted: false,
    blockGap: 12,
  });
  const lightRegular = createMarkdownStyles(lightTheme, {
    compact: false,
    muted: false,
    blockGap: 16,
  });
  const clonedDark = createMarkdownStyles({ ...darkTheme }, { compact: false, blockGap: 16 });

  expect(darkRegular2).toBe(darkRegular1);
  expect(darkRegular2.markdownStyle).toBe(darkRegular1.markdownStyle);
  expect(darkCompact).not.toBe(darkRegular1);
  expect(darkCompactMuted).not.toBe(darkCompact);
  expect(darkTightGap).not.toBe(darkRegular1);
  expect(lightRegular).not.toBe(darkRegular1);
  expect(clonedDark).not.toBe(darkRegular1);
});

it("resolves host workspaceRoot consistently for omitted, explicit undefined, and cross-host image contexts", () => {
  const envClient = {
    readFileConditional: async () => ({
      status: "not_modified" as const,
      kind: "image" as const,
      path: "shot.png",
      mime: "image/png",
      size: 0,
      modifiedAt: "2026-12-27T00:00:00.000Z",
    }),
  };
  const environment = {
    serverId: "srv_a",
    workspaceRoot: "/repo-a",
    workspace: undefined,
    client: envClient as never,
    onOpenWorkspaceFile: undefined,
  };

  // Omitted workspaceRoot inherits environment.workspaceRoot
  const omitted = resolveHostImageContext("host", {}, environment);
  expect(omitted.workspaceRoot).toBe("/repo-a");
  expect(omitted.serverId).toBe("srv_a");
  expect(omitted.client).toBeDefined();

  // Explicit workspaceRoot: undefined also inherits environment.workspaceRoot (does not wipe fallback)
  const explicitUndefined = resolveHostImageContext(
    "host",
    { serverId: "srv_a", workspaceRoot: undefined },
    environment,
  );
  expect(explicitUndefined.workspaceRoot).toBe("/repo-a");
  expect(explicitUndefined.serverId).toBe("srv_a");
  expect(explicitUndefined.client).toBeDefined();

  // Different host never inherits environment.workspaceRoot or environment.client
  const crossHost = resolveHostImageContext(
    "host",
    { serverId: "srv_b", workspaceRoot: undefined },
    environment,
  );
  expect(crossHost.workspaceRoot).toBeUndefined();
  expect(crossHost.serverId).toBe("srv_b");
  expect(crossHost.client).toBeUndefined();

  // Explicit workspaceRoot override wins
  const overridden = resolveHostImageContext(
    "host",
    { serverId: "srv_a", workspaceRoot: "/repo-override" },
    environment,
  );
  expect(overridden.workspaceRoot).toBe("/repo-override");

  // https-only strips host context
  expect(resolveHostImageContext("https", { workspaceRoot: "/repo-a" }, environment)).toEqual({});
});

it.each([false, true])(
  "scales inline code from theme tokens with its surrounding block (compact: %s)",
  (compact) => {
    const theme = {
      ...darkTheme,
      fontSize: { ...darkTheme.fontSize, code: 13, content: 17, base: 16 },
    };
    const { markdownStyle } = createMarkdownStyles(theme, { compact, blockGap: 16 });
    const bodySize = compact ? theme.fontSize.base : theme.fontSize.content;
    expect(markdownStyle.code).not.toHaveProperty("fontSize");
    expect(markdownStyle.code).toHaveProperty("fontScale", theme.fontSize.code / bodySize);
    expect(markdownStyle.codeBlock?.fontSize).toBe(theme.fontSize.code);
  },
);

describe("https-only destinations Markdown", () => {
  const httpsOnly = (source: string, forgeReferencePattern?: string) =>
    prepareMarkdownSource(source, "/repo", {
      destinations: "https",
      forgeReferencePattern,
    });

  it("recognizes no files, forge references or commands when forge shorthand is omitted", () => {
    const { linkRecognition } = httpsOnly("Needs Node.js 22 and `~/.dsh/.env`, see #12");
    expect("Needs Node.js 22, see #12".match(linkRecognition.text)).toBeNull();
    expect(linkRecognition.inlineCode.test("~/.dsh/.env")).toBe(false);
    expect("Docs at https://example.com/a.".match(linkRecognition.text)).toEqual([
      "https://example.com/a",
    ]);
  });

  it("keeps forge references alongside https URLs without recognizing local file paths", () => {
    const shorthand = createForgeShorthand({
      forge: "github",
      remoteUrl: "https://github.com/acme/widgets.git",
    });
    expect(shorthand).not.toBeNull();
    const { linkRecognition } = httpsOnly(
      "Fixes #123 and other/repo#456, touches src/index.ts and `package.json`, see https://example.com/docs",
      shorthand!.pattern,
    );
    expect(
      "Fixes #123 and other/repo#456, touches src/index.ts, see https://example.com/docs".match(
        linkRecognition.text,
      ),
    ).toEqual(["#123", "other/repo#456", "https://example.com/docs"]);
    expect(linkRecognition.inlineCode.test("package.json")).toBe(false);
    expect(linkRecognition.inlineCode.test("https://example.com/docs")).toBe(true);
  });

  it("keeps https links and leaves any other destination as its label", () => {
    expect(
      httpsOnly(
        "[Guide](docs/guide.md), [Local](/etc/passwd), [site](https://example.com), [mail](mailto:a@b.c), [ref][r]\n\n[r]: ./x",
      ).render(),
    ).toBe("Guide, Local, [site](https://example.com), mail, ref\n\n[r]: ./x");
  });

  it("keeps only https images and leaves relative, local, and UNC images as alt text", () => {
    const prepared = httpsOnly(
      "![Demo](media/demo.png) ![Local](/etc/passwd) ![Unc](\\\\host\\share\\x.png) ![Shot](https://x/a.png)",
    );
    expect(prepared.images.map((image) => image.source)).toEqual(["https://x/a.png"]);
    expect(prepared.render()).toBe("Demo Local Unc ![Shot](https://x/a.png)");
  });
});

describe("web Markdown parser preload", () => {
  it("marks the WASM parser ready and enables synchronous parsing after preload", async () => {
    await preloadMarkdownParser();
    expect(isMarkdownParserReady()).toBe(true);
    const ast = parseMarkdownSync("# Heading\n\nBody");
    expect(ast).not.toBeNull();
    expect(ast?.children?.map((node) => node.type)).toEqual(["Heading", "Paragraph"]);
  });
});

describe("math preparation compatibility with latexMath false and true", () => {
  it("renders currency literally with latexMath: false while enabling math with latexMath: true", async () => {
    const source =
      "Costs $5 and $10; inline $E = mc^2$, \\(a+b\\), \\[c+d\\], and:\n\n```math\nx^2\n```";
    const prepared = prepareMarkdownSource(source).render();

    const noMathAst = await parseMarkdown(prepared, {
      latexMath: false,
      hardSoftBreaks: true,
      admonitions: true,
    });
    const noMathText = JSON.stringify(noMathAst);
    expect(noMathText).toContain("Costs $5 and $10");
    expect(noMathText).not.toContain("LatexMath");

    const mathAst = await parseMarkdown(prepared, {
      latexMath: true,
      hardSoftBreaks: true,
      admonitions: true,
    });
    const mathNodes: { type: string; content: string }[] = [];
    const walk = (node: ASTNode) => {
      if (node.type === "LatexMathInline" || node.type === "LatexMathDisplay") {
        mathNodes.push({
          type: node.type,
          content: (node.children ?? []).map((child) => child.content ?? "").join(""),
        });
      }
      node.children?.forEach(walk);
    };
    walk(mathAst);
    expect(mathNodes.map((n) => [n.type, n.content.trim()])).toEqual([
      ["LatexMathInline", "E = mc^2"],
      ["LatexMathInline", "a+b"],
      ["LatexMathDisplay", "c+d"],
      ["LatexMathDisplay", "x^2"],
    ]);
  });
});

describe("web KaTeX .woff2-only stylesheet sync", () => {
  it("includes all 20 .woff2 fonts from katex and drops .woff/.ttf fallbacks", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const katexCssPath = require.resolve("katex/dist/katex.min.css");
    const katexFontsDir = path.join(path.dirname(katexCssPath), "fonts");
    const woff2Files = fs
      .readdirSync(katexFontsDir)
      .filter((name) => name.endsWith(".woff2"))
      .sort();
    expect(woff2Files).toHaveLength(20);

    const katexStylesSource = fs.readFileSync(
      path.resolve(__dirname, "katex-styles.web.ts"),
      "utf8",
    );
    for (const fontFile of woff2Files) {
      expect(katexStylesSource).toContain(`katex/dist/fonts/${fontFile}`);
    }
    expect(katexStylesSource).not.toContain('.woff")');
    expect(katexStylesSource).not.toContain('.ttf")');
    expect(katexStylesSource).toContain(".katex{");
    expect(katexStylesSource).toContain(".enrm-text .katex-display{margin:0}");
  });
});

describe("strikethrough tildes", () => {
  function struckText(node: ASTNode): string[] {
    const text = (child: ASTNode): string =>
      child.content ?? (child.children ?? []).map(text).join("");
    if (node.type === "Strikethrough") return [text(node)];
    return (node.children ?? []).flatMap(struckText);
  }

  function plainText(node: ASTNode): string {
    if (node.content !== undefined) return node.content;
    return (node.children ?? []).map(plainText).join("");
  }

  it.each([
    "Add sponsors (~€1,100/mo) and `example.app` (~€400/mo), and core recurring revenue...",
    "(~$500) and (~$400)",
    "(~/dev/paseo) and (~/Downloads)",
    "~/dev/paseo and ~/Downloads",
    "~10ms to ~20ms",
    "Time window: `10:00` ~ `12:00` (UTC+8 `18:00` ~ `20:00`)",
    "Versions 1.2 ~ 1.4 and 2.0 ~ 2.1",
    "A ~ B ~~ C",
    "~gone~ stays",
    "Prefix ~~~not struck~~~",
  ])("keeps single tildes and whitespace-surrounded tildes literal: %s", async (source) => {
    const tree = await parseMarkdown(source, { latexMath: false });
    expect(struckText(tree)).toEqual([]);
    expect(plainText(tree)).toBe(source.replace(/`/g, ""));
  });

  it.each([
    ["~~deleted~~", ["deleted"]],
    ["~~gone~~ stays", ["gone"]],
    ["Keep `10:00` ~ `12:00` but ~~drop this~~.", ["drop this"]],
    ["(~~a~~) and ~b~.", ["a"]],
    ["(~~€1,100/mo~~)", ["€1,100/mo"]],
  ])("strikes through only double-tilde pairs that flank text: %s", async (source, expected) => {
    const tree = await parseMarkdown(source, { latexMath: false });
    expect(struckText(tree)).toEqual(expected);
  });

  it("keeps tildes inside inline code and fenced code blocks literal", async () => {
    const inlineTree = await parseMarkdown("`~foo~` and `~~bar~~`", { latexMath: false });
    expect(struckText(inlineTree)).toEqual([]);
    expect(plainText(inlineTree)).toBe("~foo~ and ~~bar~~");

    const backtickFence = await parseMarkdown("```md\n~~not struck~~ and ~approx~\n```", {
      latexMath: false,
    });
    expect(struckText(backtickFence)).toEqual([]);

    const tildeFence = await parseMarkdown("~~~md\n~~not struck~~ and ~approx~\n~~~", {
      latexMath: false,
    });
    expect(struckText(tildeFence)).toEqual([]);
  });

  it("preserves single-tilde subscript when subscript flag is enabled", async () => {
    const tree = await parseMarkdown("H~2~O and ~~deleted~~", {
      latexMath: false,
      subscript: true,
    });
    expect(struckText(tree)).toEqual(["deleted"]);
    const collect = (node: ASTNode): ASTNode[] => [node, ...(node.children ?? []).flatMap(collect)];
    expect(collect(tree).some((node) => node.type === "Subscript")).toBe(true);
  });
});
