import { describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { splitMarkdownPreview } from "./chunks";
import {
  parseMarkdownSync,
  preloadMarkdownParser,
} from "react-native-enriched-markdown/src/web/parseMarkdown";
import { recognizeTextLinks } from "react-native-enriched-markdown/src/web/recognizeTextLinks";
import { prepareMarkdownSource } from "@/components/markdown/source";

describe("splitMarkdownPreview", () => {
  it("keeps small documents on the original renderer path", () => {
    expect(splitMarkdownPreview("# Small\n\nText\n")).toBeNull();
  });
  it("splits large documents losslessly at complete blocks", () => {
    const source = Array.from(
      { length: 100 },
      (_, i) => `# Section ${i}\n\n${"Reading text. ".repeat(80)}\n\n`,
    ).join("");
    const chunks = splitMarkdownPreview(source)!;
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
    expect(Math.max(...chunks.map((chunk) => chunk.text.length))).toBeLessThan(9000);
  });
});

const largeDocument = (block: string) =>
  `${"Intro paragraph. ".repeat(450)}\n\n${block}\n\n${"End paragraph.\n\n".repeat(2400)}`;

describe("safe block boundaries", () => {
  it.each([
    ["backtick fence", "````text\n" + "\n# Still code\n```\n".repeat(700) + "\n````"],
    ["tilde fence", "~~~\n" + "\n# Still code\n".repeat(800) + "\n~~~"],
    ["display math", "$$\n" + "x + y\n\n".repeat(1400) + "$$"],
    [
      "list with paragraphs",
      "- First item\n\n" + "  A paragraph in the item.\n\n".repeat(500) + "- Last item",
    ],
    ["blockquote", "> A quote\n" + ">\n> A quoted paragraph.\n".repeat(500)],
    ["table", "| Key | Value |\n| --- | --- |\n" + "| One | Two |\n".repeat(800)],
    ["indented code", "    code\n" + "\n    more code\n".repeat(800)],
  ])("does not cut a %s", (_name, block) => {
    const source = largeDocument(block);
    const chunks = splitMarkdownPreview(source)!;
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(source);
    expect(chunks.filter((chunk) => chunk.text.includes(block))).toHaveLength(1);
  });

  it.each([
    "[label]: https://example.com\n",
    "[^note]: A footnote\n    continued\n",
    "> [nested]: /target\n",
    "<div>\n\n# Inside HTML\n\n</div>\n",
    "<!--\n\ncomment\n\n-->\n",
    "<?processing\n\ninstruction?>\n",
  ])("preserves document context by using the original renderer: %s", (context) => {
    expect(splitMarkdownPreview(largeDocument(context))).toBeNull();
  });
  it("keeps an unclosed fence intact through end of file", () => {
    const block = "```\n" + "\n# Not a heading\n".repeat(2600);
    const chunks = splitMarkdownPreview(largeDocument(block))!;
    expect(chunks.at(-1)!.text).toContain(block);
  });
  it("preserves CRLF and CR line endings", () => {
    for (const newline of ["\r\n", "\r"]) {
      const source = largeDocument("# Title\n\nText").replaceAll("\n", newline);
      expect(
        splitMarkdownPreview(source)!
          .map((chunk) => chunk.text)
          .join(""),
      ).toBe(source);
    }
  });
  it("retains exact keys for unchanged chunks after append and prefix edits", () => {
    const source = largeDocument("# Title\n\nText");
    const before = splitMarkdownPreview(source)!;
    const appended = splitMarkdownPreview(source + "\n# New ending\n")!;
    expect(appended.slice(0, -1)).toEqual(before.slice(0, -1));
    const edited = splitMarkdownPreview("A prefix.\n\n" + source)!;
    expect(edited.slice(1, -1)).toEqual(before.slice(1, -1));
    expect(new Set(before.map((chunk) => chunk.key)).size).toBe(before.length);
  });
  it("does not force an unsafe split in one huge paragraph", () => {
    expect(splitMarkdownPreview("A sentence. ".repeat(6000))).toBeNull();
  });
});

// Compare actual parser output, including list grouping and table structure.
function blocks(source: string): unknown[] {
  const tree = fromMarkdown(source, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  });
  return JSON.parse(
    JSON.stringify(tree.children, (key, value) => (key === "position" ? undefined : value)),
  );
}

it("renders the same block tree across mixed top-level boundaries", () => {
  const samples = [
    "A paragraph with **strong** and [inline links](https://example.com).",
    "# Heading",
    "Title\n---",
    "***",
    "- First\n\n  Second paragraph\n\n- Next",
    "> Quote\n>\n> More\ncontinued lazily",
    "    indented\n\n    still code",
    "```text\n\n# code\n```",
    "~~~text\n\ncode\n~~~",
    "| A | B |\n| - | - |\n| C | D |",
  ];
  const source = Array.from(
    { length: 1600 },
    (_, index) => samples[(index * 7) % samples.length],
  ).join("\n\n");
  const chunks = splitMarkdownPreview(source)!;
  expect(chunks.length).toBeGreaterThan(2);
  expect(chunks.flatMap((chunk) => blocks(chunk.text))).toEqual(blocks(source));
});

it("does not treat literal definitions or HTML inside code as document context", () => {
  const fenced = "```html\n<div>\n[label]: https://example.com\n</div>\n```";
  expect(
    splitMarkdownPreview(largeDocument(fenced))!.some((chunk) => chunk.text.includes(fenced)),
  ).toBe(true);
  expect(splitMarkdownPreview(largeDocument("    <div>literal</div>"))!.length).toBeGreaterThan(1);
});

function renderedBlocks(source: string) {
  const prepared = prepareMarkdownSource(source);
  return (
    recognizeTextLinks(
      parseMarkdownSync(prepared.render(), { hardSoftBreaks: true })!,
      prepared.linkRecognition.text,
      prepared.linkRecognition.inlineCode,
    ).children ?? []
  );
}

it.each([
  "Use `Promise<string>`, `Array<string>` and `<View>` in code.",
  "Use ``a ` <View> [Foo]::bar`` and ```a `` <path>``` in code.",
  "A literal `[Foo]::bar` and `[ref]: /literal` stay code.",
  "Read <https://example.com> or <http://example.com> and <mailto:user@example.com> or <user@example.com>.",
  "| Item | Value |\n| --- | --- |\n| First | One<br>Two |\n| Next | Three<br/>Four |",
  "A line<br>break.<hr/><br />Another line.",
  'A local image <img src="https://example.com/pixel.png" alt="Pixel"/>.',
  'An empty <widget title="a > b" /> element.',
  "Before <!-- <details> stays inside the comment --> after.",
  "An inline [ref]: /ordinary-text is not a definition.",
  "Escaped \\<details> remains text.",
])("virtualizes local syntax without changing the real renderer tree: %s", async (block) => {
  await preloadMarkdownParser();
  const source = largeDocument(block);
  const chunks = splitMarkdownPreview(source);
  expect(chunks).not.toBeNull();
  expect(chunks!.length).toBeGreaterThan(1);
  expect(chunks!.map((chunk) => chunk.text).join("")).toBe(source);
  expect(chunks!.flatMap((chunk) => renderedBlocks(chunk.text))).toEqual(renderedBlocks(source));
});

it.each([
  "   [ref]: https://example.com",
  "  [^1]: Footnote",
  "- [nested]: https://example.com",
  "> - [nested]: /target",
  "[multi\nline]: /target",
  "<details>\n\n# Nested heading\n\n</details>",
  "<!-- An unfinished comment\n\n# Still a comment",
  "<details\nopen>\n\ncontent\n\n</details>",
  "Unmatched ` before <details>",
])("retains document context for definitions and paired HTML: %s", (block) => {
  expect(splitMarkdownPreview(largeDocument(block))).toBeNull();
});
