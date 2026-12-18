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

function repositoryMarkdown(): { name: string; body: string }[] {
  const docs = readdirSync(path.join(REPOSITORY, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`);
  return ["README.md", ...docs].map((name) => ({
    name,
    body: readFileSync(path.join(REPOSITORY, name), "utf8"),
  }));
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

/** Whether every line `after` lost from `before` belongs to `block`. */
function changesOnly({ before, after, block }: { before: string; after: string; block: string }) {
  const kept = new Set(after.split("\n"));
  const removed = before.split("\n").filter((line) => !kept.has(line));
  return removed.every((line) => block.includes(line));
}

describe("the engine codec", () => {
  describe.each(repositoryMarkdown())("$name", ({ body }) => {
    const eligibility = checkMarkdownEligibility({ body, codec: markdownCodec });
    if (eligibility.kind !== "editable") {
      it.skip(`stays read-only (${eligibility.reason})`, () => {});
      return;
    }
    const { parsed } = eligibility;
    const canonicals = parsed.blocks.map((block) => block.canonical);

    it("writes the file unchanged when nothing is edited", () => {
      expect(write(parsed, canonicals)).toBe(body);
    });

    it("rewrites only the lines of an edited block", () => {
      const { index, edited } = editFirstParagraph(nodesOf(body));
      const output = write(parsed, canonicals.with(index, writeBlock(edited)));

      const block = parsed.blocks[index].source;
      expect(changesOnly({ before: body, after: output, block })).toBe(true);
      expect(output).toContain("Edited");
    });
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
});
