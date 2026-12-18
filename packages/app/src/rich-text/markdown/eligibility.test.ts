import { describe, expect, it } from "vitest";
import type { MarkdownCodec } from "./codec";
import { createLineCodec } from "./codec.test-support";
import { checkMarkdownEligibility, MAX_EDITABLE_MARKDOWN_LENGTH } from "./eligibility";
import type { MarkdownReadOnlyReason } from "./types";

const codec = createLineCodec();

function reasonFor(body: string, withCodec: MarkdownCodec = codec): MarkdownReadOnlyReason | null {
  const eligibility = checkMarkdownEligibility({ body, codec: withCodec });
  return eligibility.kind === "read-only" ? eligibility.reason : null;
}

describe("checkMarkdownEligibility", () => {
  it("opens plain Markdown with its blocks", () => {
    const eligibility = checkMarkdownEligibility({ body: "# Notes\n\nSome text.\n", codec });
    expect(eligibility).toEqual({
      kind: "editable",
      parsed: {
        leading: "",
        blocks: [
          { source: "# Notes", separator: "\n\n", canonical: "# Notes" },
          { source: "Some text.", separator: "\n", canonical: "Some text." },
        ],
      },
    });
  });

  it("works in LF whatever the file's line endings", () => {
    const eligibility = checkMarkdownEligibility({ body: "A\r\n\r\nB\rC\r\n", codec });
    expect(eligibility).toEqual({
      kind: "editable",
      parsed: {
        leading: "",
        blocks: [
          { source: "A", separator: "\n\n", canonical: "A" },
          { source: "B\nC", separator: "\n", canonical: "B\nC" },
        ],
      },
    });
  });

  it("refuses a body over the size limit", () => {
    expect(reasonFor("a".repeat(MAX_EDITABLE_MARKDOWN_LENGTH + 1))).toBe("too-large");
    expect(reasonFor("a".repeat(MAX_EDITABLE_MARKDOWN_LENGTH))).toBeNull();
  });

  const readOnly: Record<string, [string, MarkdownReadOnlyReason]> = {
    "an HTML tag": ['<p align="center">Logo</p>\n', "html"],
    "a self-closing JSX element": ["Intro\n\n<Callout />\n", "html"],
    "an HTML comment": ["<!-- generated -->\n# Notes\n", "html"],
    "an import line": ["import { Chart } from './chart'\n\n# Notes\n", "html"],
    "an export line": ["export const meta = {}\n", "html"],
    "an expression block": ["# Notes\n\n{props.title}\n", "html"],
    "a footnote definition": ["Text[^1]\n\n[^1]: The note.\n", "footnotes"],
    "a reference link definition": [
      "See [docs][d].\n\n[d]: https://example.com\n",
      "reference-links",
    ],
    "display math": ["$$\nx^2\n$$\n", "embeds"],
    "inline math": ["Euler: $e^{i\\pi} + 1 = 0$.\n", "embeds"],
    "an admonition": ["> [!NOTE]\n> Read this.\n", "embeds"],
  };

  for (const [name, [body, reason]] of Object.entries(readOnly)) {
    it(`keeps ${name} read-only`, () => {
      expect(reasonFor(body)).toBe(reason);
    });
  }

  const editable: Record<string, string> = {
    "HTML inside a code fence": "```html\n<div>\n```\n",
    "HTML inside a code span": "Use `<div>` here.\n",
    "a fence holding a fence-like line": "````md\n```\n<b>\n```\n````\n",
    "an autolink": "<https://example.com>\n",
    "dollar amounts": "It costs $5 and $10.\n",
    "a comparison": "When a < b and b > c.\n",
    "a link with an inline destination": "[docs](https://example.com)\n",
  };

  for (const [name, body] of Object.entries(editable)) {
    it(`opens ${name}`, () => {
      expect(reasonFor(body)).toBeNull();
    });
  }

  it("keeps a body read-only when the codec finds a mermaid or math code block", () => {
    for (const language of ["mermaid", "math"]) {
      const finds: MarkdownCodec = { ...codec, codeLanguages: () => ["ts", language] };
      expect(reasonFor("Text\n", finds)).toBe("embeds");
    }
  });

  it("is unstable when the codec cannot attribute the source", () => {
    expect(reasonFor("Text\n", { ...codec, parse: () => null })).toBe("unstable");
  });

  it("is unstable when the blocks do not tile the source", () => {
    const dropsSeparators: MarkdownCodec = {
      ...codec,
      parse: (source) => ({
        leading: "",
        blocks: [{ source: source.trim(), separator: "", canonical: source.trim() }],
      }),
    };
    expect(reasonFor("Text\n", dropsSeparators)).toBe("unstable");
  });

  it("is unstable when canonical text is not a fixed point", () => {
    const drifting: MarkdownCodec = {
      ...codec,
      parse: (source) => ({
        leading: "",
        blocks: [{ source, separator: "", canonical: `${source}!` }],
      }),
    };
    expect(reasonFor("Text", drifting)).toBe("unstable");
  });
});
