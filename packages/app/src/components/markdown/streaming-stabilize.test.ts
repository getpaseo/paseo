import { describe, expect, it } from "vitest";
import {
  createStreamingMarkdownStabilizer,
  PENDING_MARKDOWN_LINK,
  stabilizeStreamingMarkdown,
} from "./streaming-stabilize";

function streamAllFrames(source: string, step = 1): string[] {
  const stabilizer = createStreamingMarkdownStabilizer();
  const frames: string[] = [];
  for (let end = 0; end <= source.length; end += step) {
    frames.push(stabilizer.stabilize(source.slice(0, end)));
  }
  if (source.length % step !== 0) {
    frames.push(stabilizer.stabilize(source));
  }
  return frames;
}

describe("streaming-stabilize", () => {
  describe("HTML and TypeScript generic prose (scanHtmlToken)", () => {
    it("handles <T>-heavy TypeScript prose without misclassifying generics as open HTML", () => {
      const tsProse = [
        "Use Array<T>, Map<K, V>, Set<T>, and Record<string, Promise<Result<T, E>>> for typed collections.",
        "When a < b && b < c, transformFn<Input<T>, Output<U>>(value) returns ReadonlyArray<Partial<T>>.",
        "Nested generics like Foo<Bar<Baz<Qux<T>>>> and **bold with Map<string, Array<number>>** stay intact.",
      ].join("\n");

      const stabilizer = createStreamingMarkdownStabilizer();
      for (let end = 1; end <= tsProse.length; end++) {
        const prefix = tsProse.slice(0, end);
        const incremental = stabilizer.stabilize(prefix);
        const stateless = stabilizeStreamingMarkdown(prefix);
        expect(incremental, `mismatch at prefix ${end}`).toBe(stateless);
      }

      // Final frame should be verbatim since all constructs are closed.
      expect(stabilizeStreamingMarkdown(tsProse)).toBe(tsProse);
      // Mid-generic with no known HTML tag prefix should not be withheld.
      expect(stabilizeStreamingMarkdown("Type is Map<K, V")).toBe("Type is Map<K, V");
      expect(stabilizeStreamingMarkdown("Check a < b")).toBe("Check a < b");
      expect(stabilizeStreamingMarkdown("Check a <")).toBe("Check a <");
    });

    it("withholds incomplete HTML comments and known HTML tag prefixes, then releases once closed", () => {
      expect(stabilizeStreamingMarkdown("Hello <!")).toBe("Hello ");
      expect(stabilizeStreamingMarkdown("Hello <!-")).toBe("Hello ");
      expect(stabilizeStreamingMarkdown("Hello <!-- comment")).toBe("Hello ");
      expect(stabilizeStreamingMarkdown("Hello <!-- comment -->")).toBe("Hello <!-- comment -->");
      expect(stabilizeStreamingMarkdown("Hello <!x")).toBe("Hello <!x");

      expect(stabilizeStreamingMarkdown("Text </")).toBe("Text ");
      expect(stabilizeStreamingMarkdown("Text </d")).toBe("Text ");
      expect(stabilizeStreamingMarkdown("Text </div")).toBe("Text ");
      expect(stabilizeStreamingMarkdown("Text </div>")).toBe("Text </div>");

      expect(stabilizeStreamingMarkdown("Text <d")).toBe("Text <d");
      expect(stabilizeStreamingMarkdown("Text <di")).toBe("Text ");
      expect(stabilizeStreamingMarkdown("Text <div")).toBe("Text ");
      expect(stabilizeStreamingMarkdown('Text <div class="box"')).toBe("Text ");
      expect(stabilizeStreamingMarkdown('Text <div class="box">')).toBe('Text <div class="box">');
      expect(stabilizeStreamingMarkdown("Text <di ")).toBe("Text <di ");
      expect(stabilizeStreamingMarkdown("Text <div\nnext")).toBe("Text <div\nnext");
      expect(stabilizeStreamingMarkdown("Link <https://example.com> ok")).toBe(
        "Link <https://example.com> ok",
      );
    });

    it("handles large <T>-heavy TypeScript paragraphs consistently across frames", () => {
      const sentence =
        "Resolve Promise<Map<Key<T>, Array<Result<Value<U>, Error>>>> where a < b and c < d. ";
      const largeProse = sentence.repeat(40);
      const stabilizer = createStreamingMarkdownStabilizer();
      for (let end = 0; end <= largeProse.length; end += 37) {
        const prefix = largeProse.slice(0, end);
        expect(stabilizer.stabilize(prefix)).toBe(stabilizeStreamingMarkdown(prefix));
      }
      expect(stabilizeStreamingMarkdown(largeProse)).toBe(largeProse);
    });
  });

  describe("streaming GFM tables (collectTrailingTableLines / splitTableCells)", () => {
    function buildTable(rows: number, eol = "\n"): string {
      const lines = ["| Index | Name | Value | Notes |", "| --- | :--- | ---: | :---: |"];
      for (let i = 0; i < rows; i++) {
        lines.push(`| ${i + 1} | item-${i} | ${(i * 17) % 1000} | note \\| ${i} |`);
      }
      return `${lines.join(eol)}${eol}`;
    }

    it("stabilizes a 150-row streaming GFM table accurately across every row and partial row", () => {
      const intro = "Summary table:\n\n";
      const table = buildTable(150);
      const full = intro + table;

      const headerEnd = intro.length + "| Index | Name | Value | Notes |".length;
      expect(stabilizeStreamingMarkdown(full.slice(0, headerEnd))).toBe(intro);

      const sepStart = headerEnd + 1;
      expect(stabilizeStreamingMarkdown(full.slice(0, sepStart + 5))).toBe(intro);

      const sepLineEnd = full.indexOf("\n", sepStart);
      expect(stabilizeStreamingMarkdown(full.slice(0, sepLineEnd))).toBe(full.slice(0, sepLineEnd));

      // Walk through all 150 rows testing partial and complete states.
      const stabilizer = createStreamingMarkdownStabilizer();
      let lineStart = sepLineEnd + 1;
      let rowCount = 0;
      while (lineStart < full.length) {
        const lineEnd = full.indexOf("\n", lineStart);
        const partialOffset = lineStart + Math.floor((lineEnd - lineStart) / 2);

        const partialPrefix = full.slice(0, partialOffset);
        const partialStabilized = stabilizer.stabilize(partialPrefix);
        expect(partialStabilized).toBe(full.slice(0, lineStart));
        expect(partialStabilized).toBe(stabilizeStreamingMarkdown(partialPrefix));

        const completeRowPrefix = full.slice(0, lineEnd);
        const completeRowStabilized = stabilizer.stabilize(completeRowPrefix);
        expect(completeRowStabilized).toBe(completeRowPrefix);
        expect(completeRowStabilized).toBe(stabilizeStreamingMarkdown(completeRowPrefix));

        const withNewlinePrefix = full.slice(0, lineEnd + 1);
        expect(stabilizer.stabilize(withNewlinePrefix)).toBe(withNewlinePrefix);

        lineStart = lineEnd + 1;
        rowCount++;
      }
      expect(rowCount).toBe(150);
    });

    it("handles escaped pipes, edge-case pipe rows, CRLF, and blockquoted tables", () => {
      // Escaped trailing pipe is NOT a closing pipe -> row withheld.
      const escapedPipeRow = "| A | B |\n| --- | --- |\n| one \\| two \\|";
      expect(stabilizeStreamingMarkdown(escapedPipeRow)).toBe("| A | B |\n| --- | --- |\n");

      // Escaped backslash before trailing pipe IS a closing pipe -> row emitted.
      const doubleBackslashPipeRow = "| A | B |\n| --- | --- |\n| one | two \\\\|";
      expect(stabilizeStreamingMarkdown(doubleBackslashPipeRow)).toBe(doubleBackslashPipeRow);

      // Single pipe line is withheld as potential table header.
      expect(stabilizeStreamingMarkdown("Intro\n\n|")).toBe("Intro\n\n");
      expect(stabilizeStreamingMarkdown("Intro\n\n||")).toBe("Intro\n\n");

      // Blockquoted table
      const quotedTable = "> | A | B |\n> | --- | --- |\n> | 1 | 2";
      expect(stabilizeStreamingMarkdown(quotedTable)).toBe("> | A | B |\n> | --- | --- |\n");
      expect(stabilizeStreamingMarkdown(`${quotedTable} |`)).toBe(`${quotedTable} |`);

      // CRLF table
      const crlfTable = buildTable(5, "\r\n");
      const trimmedCrlf = crlfTable.slice(0, -5); // partial last row
      const lastRowStart = crlfTable.lastIndexOf("\r\n", crlfTable.length - 3) + 2;
      expect(stabilizeStreamingMarkdown(trimmedCrlf)).toBe(crlfTable.slice(0, lastRowStart));
      expect(stabilizeStreamingMarkdown(crlfTable)).toBe(crlfTable);
    });
  });

  describe("multi-line paragraphs and active inline block boundaries (findActiveInlineBlockStart)", () => {
    it("stabilizes multi-line plain paragraphs without blockquote prefix", () => {
      const lines: string[] = [];
      for (let i = 0; i < 40; i++) {
        lines.push(
          `Line ${i + 1} with plain prose and \`code_${i}\` plus [link](https://x.test/${i}).`,
        );
      }
      lines.push("Final line with **unclosed bold and [pending");
      const source = lines.join("\n");

      const expected = `${lines.slice(0, -1).join("\n")}\nFinal line with **unclosed bold and [pending](${PENDING_MARKDOWN_LINK})**`;
      expect(stabilizeStreamingMarkdown(source)).toBe(expected);

      const stabilizer = createStreamingMarkdownStabilizer();
      for (let end = 0; end <= source.length; end += 29) {
        const prefix = source.slice(0, end);
        expect(stabilizer.stabilize(prefix)).toBe(stabilizeStreamingMarkdown(prefix));
      }
      expect(stabilizer.stabilize(source)).toBe(expected);
    });

    it("handles blockquotes, headings, thematic breaks, lists, and task items", () => {
      // Multi-line blockquote with emphasis spanning across lines
      const quoted = "> First line with **bold\n> second line continues";
      expect(stabilizeStreamingMarkdown(quoted)).toBe(
        "> First line with **bold\n> second line continues**",
      );

      // Heading boundary: emphasis in heading is closed, previous heading does not bleed into paragraph
      expect(stabilizeStreamingMarkdown("## Heading with **bold")).toBe("## Heading with **bold**");
      expect(stabilizeStreamingMarkdown("## Heading\nParagraph with *italic")).toBe(
        "## Heading\nParagraph with *italic*",
      );
      // 7 hashes is not a heading, stays part of paragraph
      expect(stabilizeStreamingMarkdown("####### **bold\ncontinues")).toBe(
        "####### **bold\ncontinues**",
      );

      // Thematic break boundary
      expect(stabilizeStreamingMarkdown("---\nParagraph *em")).toBe("---\nParagraph *em*");
      expect(stabilizeStreamingMarkdown("* * *\nParagraph **strong")).toBe(
        "* * *\nParagraph **strong**",
      );

      // List and task list items
      expect(stabilizeStreamingMarkdown("- item with **bold")).toBe("- item with **bold**");
      expect(stabilizeStreamingMarkdown("- [x] task with `code")).toBe("- [x] task with `code`");
      expect(stabilizeStreamingMarkdown("1. ordered with *em")).toBe("1. ordered with *em*");
      expect(stabilizeStreamingMarkdown("- [ ] **bold\n  continuation")).toBe(
        "- [ ] **bold\n  continuation**",
      );
    });

    it("produces identical frames incrementally and statelessly on a mixed multi-block document", () => {
      const mixed = [
        "# Overview of Map<K, V>",
        "",
        "First paragraph line 1 with **bold** and Array<T>.",
        "First paragraph line 2 with `code` and a < b.",
        "",
        "> Quoted line 1 with *italic",
        "> Quoted line 2* and <span>tag</span>.",
        "",
        "- [x] Checked item with Promise<T>",
        "- [ ] Open item with **emphasis**",
        "",
        "| Col A | Col B |",
        "| --- | --- |",
        "| x | y |",
        "| p | q |",
        "",
        "---",
        "",
        "Trailing paragraph with [a link](https://example.com) and ~~strike~~.",
      ].join("\n");

      const incrementalFrames = streamAllFrames(mixed, 1);
      for (let i = 0; i <= mixed.length; i++) {
        expect(incrementalFrames[i], `frame ${i}`).toBe(
          stabilizeStreamingMarkdown(mixed.slice(0, i)),
        );
      }
    });
  });
});
