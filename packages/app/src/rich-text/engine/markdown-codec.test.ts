import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { JSONContent } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import type { ParsedMarkdown } from "../markdown/codec";
import { checkMarkdownEligibility } from "../markdown/eligibility";
import { reconcileMarkdown } from "../markdown/reconcile";
import { markdownCodec, readMarkdown, writeBlock } from "./markdown-codec";

// The pure core run with the engine's real codec, on hand-written cases and on the repository's own
// Markdown.

const REPOSITORY = path.resolve(__dirname, "../../../../..");

interface EditableDocument {
  name: string;
  body: string;
  parsed: ParsedMarkdown;
}

/** The repository's Markdown that opens editable. A read-only file has no edit to write. */
function editableRepositoryMarkdown(): EditableDocument[] {
  const docs = readdirSync(path.join(REPOSITORY, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`);
  const documents: EditableDocument[] = [];
  for (const name of ["README.md", ...docs]) {
    const body = readFileSync(path.join(REPOSITORY, name), "utf8");
    const eligibility = checkMarkdownEligibility({ body, codec: markdownCodec });
    if (eligibility.kind === "editable") documents.push({ name, body, parsed: eligibility.parsed });
  }
  return documents;
}

function editable(body: string): ParsedMarkdown {
  const eligibility = checkMarkdownEligibility({ body, codec: markdownCodec });
  if (eligibility.kind !== "editable") throw new Error(`read-only: ${eligibility.reason}`);
  return eligibility.parsed;
}

function nodesOf(body: string): readonly JSONContent[] {
  const document = readMarkdown(body);
  if (!document) throw new Error("not attributable");
  return document.nodes;
}

function write(baseline: ParsedMarkdown, blocks: readonly string[]): string {
  return reconcileMarkdown({ codec: markdownCodec, baseline, blocks }).text;
}

/** The node with its first text that has a word in it changed, as typing would. */
function withEditedWord(node: JSONContent): JSONContent | null {
  if (typeof node.text === "string") {
    const match = /[A-Za-z]{3,}/.exec(node.text);
    if (!match) return null;
    const text = `${node.text.slice(0, match.index)}Edited${node.text.slice(match.index + match[0].length)}`;
    return { ...node, text };
  }
  if (node.type === "codeBlock") return null;
  const content = node.content ?? [];
  for (const [index, child] of content.entries()) {
    const edited = withEditedWord(child);
    if (edited) return { ...node, content: content.with(index, edited) };
  }
  return null;
}

/** The first paragraph that has a word to edit, with that word changed. */
function editFirstParagraph(nodes: readonly JSONContent[]): { index: number; edited: JSONContent } {
  for (const [index, node] of nodes.entries()) {
    if (node.type !== "paragraph") continue;
    const edited = withEditedWord(node);
    if (edited) return { index, edited };
  }
  throw new Error("No paragraph has a word to edit");
}

/** Where block `index` sits in the body it was parsed from. */
function blockRange(parsed: ParsedMarkdown, index: number): { start: number; end: number } {
  let start = parsed.leading.length;
  for (const block of parsed.blocks.slice(0, index)) {
    start += block.source.length + block.separator.length;
  }
  return { start, end: start + parsed.blocks[index].source.length };
}

/** Edits the first paragraph with a word in it, and checks every byte outside it is kept. */
function expectOnlyEditedBlockRewritten(body: string): void {
  const parsed = editable(body);
  const { index, edited } = editFirstParagraph(nodesOf(body));
  const canonicals = parsed.blocks.map((block) => block.canonical);
  const output = write(parsed, canonicals.with(index, writeBlock(edited)));

  const { start, end } = blockRange(parsed, index);
  const suffix = body.slice(end);
  expect(output.slice(0, start)).toBe(body.slice(0, start));
  expect(output.slice(output.length - suffix.length)).toBe(suffix);
  expect(output.slice(start, output.length - suffix.length)).toContain("Edited");
}

// Files the editor must keep editable, with every kind of block it edits around the paragraph that
// changes. The repository's own Markdown below adds coverage, but a parser regression could make it
// all read-only; these fail instead.
const REPRESENTATIVE: readonly [string, string][] = [
  [
    "a document of headings, lists and code",
    "Title\n=====\n\nIntro with _emphasis_, __strong__ and `code`.\n\n* one\n* two\n\n1) first\n2) second\n\n```sh\nnpm i\n```\n\nLast words here.\n",
  ],
  [
    "a document of quotes, tables and tasks",
    '# Notes #\n\n> quoted *text*\n\n| a | b |\n|---|:-:|\n| c | d |\n\n- [ ] todo\n- [x] done\n\nClosing paragraph [link](./a.md "Title") ![logo](./logo.png).\n',
  ],
  [
    "a paragraph between blocks",
    "Setext two\n----------\n\n***\n\nMiddle text\nover two lines.\n\n    indented code\n\n+ plus\n+ list\n",
  ],
  ["no final line feed", "## Heading\n\nOnly paragraph text"],
];

describe("the engine codec", () => {
  describe.each(editableRepositoryMarkdown())("$name", ({ body, parsed }) => {
    const canonicals = parsed.blocks.map((block) => block.canonical);

    it("writes the file unchanged when nothing is edited", () => {
      expect(write(parsed, canonicals)).toBe(body);
    });

    it("rewrites only the edited block", () => {
      expectOnlyEditedBlockRewritten(body);
    });
  });

  it.each(REPRESENTATIVE)("rewrites only the edited block of %s", (_name, body) => {
    expectOnlyEditedBlockRewritten(body);
  });

  it("keeps the formatting of blocks around an edit", () => {
    const body = "Title\n=====\n\n_Keep_ __this__.\n\n* one\n* two\n\nChange me.\n";
    const parsed = editable(body);
    const blocks = parsed.blocks.map((block) => block.canonical);
    expect(write(parsed, blocks.with(3, "Changed."))).toBe(
      "Title\n=====\n\n_Keep_ __this__.\n\n* one\n* two\n\nChanged.\n",
    );
  });

  it("keeps the formatting of the untouched parts of an edited block", () => {
    const parsed = editable("_Keep_ this and __that__.\n");
    const [block] = parsed.blocks;
    expect(write(parsed, [block.canonical.replace("this", "these")])).toBe(
      "_Keep_ these and __that__.\n",
    );
  });

  it.each([
    ["no trailing line feed", "One\n\nTwo"],
    ["blank lines around the body", "\n\n# Title\n\nText\n\n\n"],
    ["an empty body", ""],
    ["nested lists", "- one\n  - two\n    1. three\n- four\n"],
    ["a fence inside a fence", "````md\n```js\ncode\n```\n````\n"],
    ["a task list", "- [ ] todo\n- [x] done\n"],
    ["a table", "| a | b |\n| - | :-: |\n| `c` | **d** |\n"],
    ["a quote with a list", "> quoted\n>\n> - item\n"],
    ["an image in text", 'Look: ![alt](./a.png "Title") here.\n'],
  ])("writes %s unchanged", (_name, body) => {
    const parsed = editable(body);
    expect(
      write(
        parsed,
        parsed.blocks.map((block) => block.canonical),
      ),
    ).toBe(body);
  });

  it("closes a fence left open at the end of the file when a block is added after it", () => {
    const parsed = editable("```js\ncode");
    const blocks = [...parsed.blocks.map((block) => block.canonical), "After"];
    const output = write(parsed, blocks);
    expect(editable(output).blocks.map((block) => block.canonical)).toEqual(blocks);
  });

  // The parser leaves text after a fence in a list item bare, which the schema refuses.
  it.each([
    "- ```\n  code\n  ```\n  after\n",
    "- item\n  ```\n  code\n  ```\n  after\n",
    "1. item\n   ```js\n   x\n   ```\n   tail text\n",
  ])("keeps %j read-only, since the editor cannot hold it", (body) => {
    expect(checkMarkdownEligibility({ body, codec: markdownCodec })).toEqual({
      kind: "read-only",
      reason: "unstable",
    });
  });

  it.each([
    "# not a heading",
    "- not a list",
    "1. not a list",
    "| not | a table |",
    "<b>not html</b>",
    "> not a quote",
    "```not a fence",
    "    not code",
    "---",
  ])("keeps typed %j as text after a reload", (typed) => {
    const paragraph: JSONContent = { type: "paragraph", content: [{ type: "text", text: typed }] };
    const written = writeBlock(paragraph);
    expect(nodesOf(written)).toEqual([paragraph]);
  });

  it.each(["Title #", "Title ##", "#", "Title\t#", "C#"])(
    "keeps a heading's typed %j after a reload",
    (typed) => {
      const heading: JSONContent = {
        type: "heading",
        attrs: { level: 2 },
        content: [{ type: "text", text: typed }],
      };
      expect(nodesOf(writeBlock(heading))).toEqual([heading]);
    },
  );
});

describe("code languages", () => {
  const cases: Record<string, [string, readonly string[]]> = {
    "a top-level fence": ["```Mermaid extra\ngraph TD\n```\n", ["mermaid"]],
    "a tilde fence": ["~~~math\nx\n~~~\n", ["math"]],
    "a fence without a language": ["```\ncode\n```\n", [""]],
    "a fence in a quote": ["> ```mermaid\n> graph TD\n> ```\n", ["mermaid"]],
    "a fence in a list item": ["- Flow:\n\n  ```mermaid\n  graph TD\n  ```\n", ["mermaid"]],
    "a fence in a numbered item": ["1. ~~~math\n   x\n   ~~~\n", ["math"]],
    "a fence shown inside a quoted fence": [
      "> ````md\n> ```mermaid\n> graph TD\n> ```\n> ````\n",
      ["md"],
    ],
    "a fence shown inside a listed fence": [
      "- Example:\n\n  ````md\n  ~~~math\n  x\n  ~~~\n  ````\n",
      ["md"],
    ],
    "two quotes, the first with a fence left open": [
      "> ```text\n> example\n\nOutside\n\n> ```mermaid\n> graph TD\n> ```\n",
      ["text", "mermaid"],
    ],
    "fence markers in indented code": ["    ```mermaid\n    graph TD\n    ```\n", []],
  };

  for (const [name, [body, languages]] of Object.entries(cases)) {
    it(`reads ${name}`, () => {
      expect(markdownCodec.codeLanguages(body)).toEqual(languages);
    });
  }

  it("keeps a body with a mermaid fence in a later quote read-only", () => {
    const body = "> ```text\n> example\n\nOutside\n\n> ```mermaid\n> graph TD\n> ```\n";
    expect(checkMarkdownEligibility({ body, codec: markdownCodec })).toEqual({
      kind: "read-only",
      reason: "embeds",
    });
  });

  it("opens indented code that shows a mermaid fence", () => {
    expect(editable("Example:\n\n    ```mermaid\n    graph TD\n    ```\n").blocks).toHaveLength(2);
  });
});
