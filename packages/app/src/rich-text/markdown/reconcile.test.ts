import { describe, expect, it } from "vitest";
import type { MarkdownCodec, ParsedMarkdown } from "./codec";
import { createCountingCodec, createLineCodec } from "./codec.test-support";
import { checkMarkdownEligibility } from "./eligibility";
import { mergeBlockSource, reconcileMarkdown } from "./reconcile";
import type { MarkdownLineSeparator } from "./types";

const codec = createLineCodec();

function open(body: string, withCodec: MarkdownCodec = codec): ParsedMarkdown {
  const eligibility = checkMarkdownEligibility({ body, codec: withCodec });
  if (eligibility.kind !== "editable") throw new Error(`Not editable: ${eligibility.reason}`);
  return eligibility.parsed;
}

function canonicalBlocks(parsed: ParsedMarkdown): string[] {
  return parsed.blocks.map((block) => block.canonical);
}

/** Opens `body`, lets `change` edit the editor's canonical blocks, and returns the written body. */
function write({
  body,
  change,
  lineSeparator = "\n",
  withCodec = codec,
}: {
  body: string;
  change(blocks: string[]): string[];
  lineSeparator?: MarkdownLineSeparator;
  withCodec?: MarkdownCodec;
}): string {
  const baseline = open(body, withCodec);
  const blocks = change(canonicalBlocks(baseline));
  return reconcileMarkdown({ codec: withCodec, baseline, blocks, lineSeparator }).text;
}

function replaceBlock(index: number, from: string, to: string) {
  return (blocks: string[]) =>
    blocks.map((block, position) => (position === index ? block.replace(from, to) : block));
}

function changedLines(before: string, after: string): number[] {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  expect(afterLines).toHaveLength(beforeLines.length);
  return beforeLines.flatMap((line, index) => (line === afterLines[index] ? [] : [index]));
}

describe("reconcileMarkdown", () => {
  const bodies: Record<string, string> = {
    "LF with a trailing newline": "# Title\n\nText _here_.\n",
    "no trailing newline": "# Title\n\nText",
    "several blank lines between blocks": "A\n\n\n\nB\n\n\nC\n",
    "blank lines before the first block": "\n\n# Title\n",
    "an empty body": "",
    "only blank lines": "\n\n",
    "setext and padded tables": "Title\n=====\n\n|  a  | b |\n|:---|---|\n|  1  | 2 |\n",
  };

  for (const [name, body] of Object.entries(bodies)) {
    it(`writes an unchanged document back byte for byte: ${name}`, () => {
      expect(write({ body, change: (blocks) => blocks })).toBe(body);
    });
  }

  it("writes an unchanged CRLF document back byte for byte", () => {
    const body = "# Title\r\n\r\nLine one\r\nline two\r\n";
    expect(write({ body, change: (blocks) => blocks, lineSeparator: "\r\n" })).toBe(body);
  });

  it("writes an edit with the file's line separator", () => {
    const body = "# Title\r\n\r\nOld text\r\n";
    const text = write({
      body,
      change: replaceBlock(1, "Old", "New"),
      lineSeparator: "\r\n",
    });
    expect(text).toBe("# Title\r\n\r\nNew text\r\n");
  });

  it("edits the first block without touching the rest", () => {
    const body = "Intro _one_\n\n* keep\n* this\n\nEnd\n";
    expect(write({ body, change: replaceBlock(0, "Intro", "Opening") })).toBe(
      "Opening _one_\n\n* keep\n* this\n\nEnd\n",
    );
  });

  it("edits the last block of a file without a trailing newline", () => {
    const body = "* keep\n\nLast words";
    expect(write({ body, change: replaceBlock(1, "words", "lines") })).toBe("* keep\n\nLast lines");
  });

  it("keeps a block's own formatting around the edited word", () => {
    const body = "Some _em_ text, then more\n";
    expect(write({ body, change: replaceBlock(0, "more", "less") })).toBe(
      "Some _em_ text, then less\n",
    );
  });

  it("keeps a setext heading when the block after it changes", () => {
    const body = "Title\n=====\n\nBody _text_\n";
    expect(write({ body, change: replaceBlock(1, "Body", "Main") })).toBe(
      "Title\n=====\n\nMain _text_\n",
    );
  });

  it("keeps a setext heading's underline when its text changes", () => {
    const body = "Title\n=====\n\nBody\n";
    expect(write({ body, change: replaceBlock(0, "Title", "Topic") })).toBe(
      "Topic\n=====\n\nBody\n",
    );
  });

  it("changes one line when one item of a 50-item star list changes", () => {
    const items = Array.from({ length: 50 }, (_, index) => `* item ${index + 1}`);
    const body = `${items.join("\n")}\n`;
    const text = write({ body, change: replaceBlock(0, "item 37", "entry 37") });
    expect(changedLines(body, text)).toEqual([36]);
    expect(text.split("\n")[36]).toBe("* entry 37");
  });

  it("changes one row when one cell of a padded table changes", () => {
    const body =
      "|  name  |  value  |\n|:-------|--------:|\n|  alpha |  1      |\n|  beta  |  2      |\n";
    const text = write({ body, change: replaceBlock(0, "| beta |", "| gamma |") });
    expect(changedLines(body, text)).toEqual([3]);
    expect(text.split("\n")[3]).toBe("|  gamma  |  2      |");
  });

  it("changes one line when one word of a hard-wrapped paragraph changes", () => {
    const body =
      "The first line of a paragraph\nthat wraps onto a second line\nand ends on a third.\n";
    const text = write({ body, change: replaceBlock(0, "second", "next") });
    expect(changedLines(body, text)).toEqual([1]);
  });

  it("keeps the blank lines around an edited block", () => {
    const body = "A\n\n\n\nB\n\n\nC\n";
    expect(write({ body, change: replaceBlock(1, "B", "Bee") })).toBe("A\n\n\n\nBee\n\n\nC\n");
  });

  it("adds a block after the last one of a file without a trailing newline", () => {
    expect(write({ body: "A\n\nB", change: (blocks) => [...blocks, "C"] })).toBe("A\n\nB\n\nC");
  });

  it("adds a block between two others", () => {
    expect(write({ body: "A\n\nC\n", change: ([a, c]) => [a, "B", c] })).toBe("A\n\nB\n\nC\n");
  });

  it("removes the last block and keeps the file's ending", () => {
    expect(write({ body: "A\n\n\nB\n", change: ([a]) => [a] })).toBe("A\n");
  });

  it("removes a middle block with its separator", () => {
    expect(write({ body: "A\n\n\nB\n\nC\n", change: ([a, , c]) => [a, c] })).toBe("A\n\n\nC\n");
  });

  it("writes the first text of an empty file", () => {
    expect(write({ body: "", change: () => ["Hello"] })).toBe("Hello");
  });

  it("writes a block in canonical form when the merge would not parse back to it", () => {
    // Base `# Title`, ours `Title\n=====`, theirs a plain paragraph: keeping the underline would
    // make it a heading again.
    expect(write({ body: "Title\n=====\n", change: () => ["Title"] })).toBe("Title\n");
  });

  it("separates a block that would otherwise run into its neighbour", () => {
    // The added block is written after a block whose separator was the end of the file.
    expect(write({ body: "A", change: (blocks) => [...blocks, "B"] })).toBe("A\n\nB");
  });

  it("parses at most three times for one key press in one block", () => {
    const counting = createCountingCodec();
    const body = Array.from({ length: 40 }, (_, index) => `Paragraph ${index}`).join("\n\n");
    const baseline = open(body, counting);
    counting.reset();
    const blocks = canonicalBlocks(baseline).map((block, index) =>
      index === 20 ? `${block}!` : block,
    );
    reconcileMarkdown({ codec: counting, baseline, blocks, lineSeparator: "\n" });
    expect(counting.parses).toBeLessThanOrEqual(3);
  });

  it("returns a baseline the next edit builds on", () => {
    const baseline = open("* one\n\n* two\n");
    const first = reconcileMarkdown({
      codec,
      baseline,
      blocks: ["- one!", "- two"],
      lineSeparator: "\n",
    });
    const second = reconcileMarkdown({
      codec,
      baseline: first.baseline,
      blocks: ["- one!", "- two!"],
      lineSeparator: "\n",
    });
    expect(second.text).toBe("* one!\n\n* two!\n");
  });
});

describe("mergeBlockSource", () => {
  it("applies the user's change to the source's own formatting", () => {
    expect(
      mergeBlockSource({
        base: "- a\n- *b*\n- c",
        ours: "* a\n* _b_\n* c",
        theirs: "- a\n- *bee*\n- c",
      }),
    ).toBe("* a\n* _bee_\n* c");
  });

  it("lets the user's text win where both sides changed the same characters", () => {
    expect(mergeBlockSource({ base: "x", ours: "y", theirs: "z" })).toBe("z");
  });
});
