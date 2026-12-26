import { parseMarkdown } from "react-native-enriched-markdown/src/web/parseMarkdown";
import type { ASTNode } from "react-native-enriched-markdown/src/web/types";
import { describe, expect, it } from "vitest";

import { normalizeMarkdownHtml } from "./html";
import { adaptMarkdownMath, findBlockMathSpans, scanMarkdownMath } from "./math";
import { prepareMarkdownSource } from "./source";

const MATH_FLAGS = { latexMath: true, hardSoftBreaks: true, admonitions: true };
const NO_MATH_FLAGS = { latexMath: false, hardSoftBreaks: true, admonitions: true };

function collectNodes(node: ASTNode, result: ASTNode[] = []): ASTNode[] {
  result.push(node);
  node.children?.forEach((child) => collectNodes(child, result));
  return result;
}

function collectMathNodes(ast: ASTNode): { type: string; content: string }[] {
  return collectNodes(ast)
    .filter((node) => node.type === "LatexMathInline" || node.type === "LatexMathDisplay")
    .map((node) => ({
      type: node.type,
      content: (node.children ?? []).map((child) => child.content ?? "").join(""),
    }));
}

function collectText(node: ASTNode): string {
  if (node.type === "LatexMathInline" || node.type === "LatexMathDisplay") return "";
  if (node.type === "Text") return node.content ?? "";
  return (node.children ?? []).map(collectText).join("");
}

describe("math source adaptation — currency, shell, regex, and literal prose", () => {
  it.each([
    ["Costs $5 and $10.", "Costs $5 and $10."],
    ["Costs $5 and 10$", "Costs $5 and 10$"],
    ["From $100/mo to $200/mo", "From $100/mo to $200/mo"],
    ["Costs $100/mo (or 200$)", "Costs $100/mo (or 200$)"],
    ["Total: $5 ($)", "Total: $5 ($)"],
    ["Costs $5. Run $ ls", "Costs $5. Run $ ls"],
    ["Pay $10 and get $ back", "Pay $10 and get $ back"],
    ["I have $ 5 and $ 10", "I have $ 5 and $ 10"],
    ["Price is US$5 or CA$10", "Price is US$5 or CA$10"],
    ["Set $PATH and $HOME", "Set $PATH and $HOME"],
    ["Use $PATH with /^foo$/", "Use $PATH with /^foo$/"],
    ["Save $5 with sed s/foo$/bar/", "Save $5 with sed s/foo$/bar/"],
    ["Check $HOME then foo$", "Check $HOME then foo$"],
    ["$3$4", "$3$4"],
    ["Costs $50k or $10M or $2B today", "Costs $50k or $10M or $2B today"],
    ["Costs $5! Or $10)?", "Costs $5! Or $10)?"],
    ["Escaped \\$x\\$", "Escaped $x$"],
    ["See citation \\[1, 2\\]", "See citation [1, 2]"],
  ])(
    "keeps %s literal when parsed with latexMath: true and latexMath: false",
    async (source, expectedText) => {
      const rendered = prepareMarkdownSource(source).render();
      for (const flags of [MATH_FLAGS, NO_MATH_FLAGS]) {
        const ast = await parseMarkdown(rendered, flags);
        expect(collectMathNodes(ast)).toEqual([]);
        expect(collectText(ast)).toBe(expectedText);
      }
    },
  );

  it("leaves inline code and latex/tex code fences literal", async () => {
    const inlineCode = "Use `$x$` and ``$$y$$`` and `\\(z\\)`";
    const preparedInline = prepareMarkdownSource(inlineCode).render();
    expect(preparedInline).toBe(inlineCode);
    const inlineAst = await parseMarkdown(preparedInline, MATH_FLAGS);
    expect(collectMathNodes(inlineAst)).toEqual([]);

    for (const lang of ["latex", "tex"]) {
      const fence = `\`\`\`${lang}\n\\documentclass{article}\n$x = 1$\n\`\`\``;
      const preparedFence = prepareMarkdownSource(fence).render();
      expect(preparedFence).toBe(fence);
      const fenceAst = await parseMarkdown(preparedFence, MATH_FLAGS);
      expect(collectMathNodes(fenceAst)).toEqual([]);
      expect(collectNodes(fenceAst).some((node) => node.type === "CodeBlock")).toBe(true);
    }
  });

  it("preserves list-nested fenced code blocks containing blank lines, $, \\(, and $$ verbatim", async () => {
    const nested = [
      "1. Install:",
      "   - Run this:",
      "",
      "     ```bash",
      '     export PATH="$HOME/bin:$PATH"',
      "",
      "     grep -E '\\(foo\\)' log.txt",
      "     ```",
    ].join("\n");
    const renderedNested = prepareMarkdownSource(nested).render();
    expect(renderedNested).toBe(nested);
    const nestedAst = await parseMarkdown(renderedNested, MATH_FLAGS);
    expect(collectMathNodes(nestedAst)).toEqual([]);
    const nestedCodeBlock = collectNodes(nestedAst).find((node) => node.type === "CodeBlock");
    expect(nestedCodeBlock).toBeDefined();
    expect(collectText(nestedCodeBlock!)).toBe(
      "export PATH=\"$HOME/bin:$PATH\"\n\ngrep -E '\\(foo\\)' log.txt\n",
    );

    const deepNested = [
      "1. Outer:",
      "   1. Inner:",
      "      - Leaf:",
      "",
      "        ```sh",
      "        echo $HOME",
      "",
      "        printf '%s\\n' '\\(a+b\\)' '$$x^2$$'",
      "        ```",
    ].join("\n");
    const renderedDeep = prepareMarkdownSource(deepNested).render();
    expect(renderedDeep).toBe(deepNested);
    const deepAst = await parseMarkdown(renderedDeep, MATH_FLAGS);
    expect(collectMathNodes(deepAst)).toEqual([]);
    const deepCodeBlock = collectNodes(deepAst).find((node) => node.type === "CodeBlock");
    expect(deepCodeBlock).toBeDefined();
    expect(collectText(deepCodeBlock!)).toBe(
      "echo $HOME\n\nprintf '%s\\n' '\\(a+b\\)' '$$x^2$$'\n",
    );
    expect(scanMarkdownMath(deepNested)).toEqual([]);
    expect(findBlockMathSpans(deepNested)).toEqual([]);
  });

  it("preserves CommonMark 4-space and tab indented code blocks verbatim", async () => {
    const atStart = [
      '    export PATH="$HOME/bin:$PATH"',
      "    grep -E '\\(foo\\)' log.txt",
      "    echo $$x^2$$",
    ].join("\n");
    const renderedStart = prepareMarkdownSource(atStart).render();
    expect(renderedStart).toBe(atStart);
    const startAst = await parseMarkdown(renderedStart, MATH_FLAGS);
    expect(collectMathNodes(startAst)).toEqual([]);
    const startCode = collectNodes(startAst).find((node) => node.type === "CodeBlock");
    expect(startCode).toBeDefined();
    expect(collectText(startCode!)).toBe(
      "export PATH=\"$HOME/bin:$PATH\"\ngrep -E '\\(foo\\)' log.txt\necho $$x^2$$\n",
    );

    const afterBlank = [
      "Run this:",
      "",
      "    echo $HOME",
      "    echo \\(foo\\)",
      "    echo $$x^2$$",
      "",
      "\techo $USER",
    ].join("\n");
    const renderedAfterBlank = prepareMarkdownSource(afterBlank).render();
    expect(renderedAfterBlank).toBe(afterBlank);
    const afterBlankAst = await parseMarkdown(renderedAfterBlank, MATH_FLAGS);
    expect(collectMathNodes(afterBlankAst)).toEqual([]);
    const afterBlankCodes = collectNodes(afterBlankAst).filter((node) => node.type === "CodeBlock");
    expect(afterBlankCodes).toHaveLength(1);
    expect(collectText(afterBlankCodes[0]!)).toBe(
      "echo $HOME\necho \\(foo\\)\necho $$x^2$$\n\necho $USER\n",
    );
    expect(scanMarkdownMath(afterBlank)).toEqual([]);
    expect(findBlockMathSpans(afterBlank)).toEqual([]);
  });

  it("preserves later non-math fences after prose", async () => {
    const source = "Intro.\n\n~~~sh\necho $PATH\n~~~";
    const rendered = prepareMarkdownSource(source).render();
    expect(rendered).toBe(source);
    const ast = await parseMarkdown(rendered, MATH_FLAGS);
    expect(collectMathNodes(ast)).toEqual([]);
    const codeBlock = collectNodes(ast).find((node) => node.type === "CodeBlock");
    expect(collectText(codeBlock!)).toBe("echo $PATH\n");
  });

  it("exits an unclosed list-nested fence when the enclosing list ends and adapts later math", async () => {
    const withBlank = "- ~~~sh\n  echo ok\n\nOutside \\(x+1\\).";
    const renderedWithBlank = prepareMarkdownSource(withBlank).render();
    expect(renderedWithBlank).toBe("- ~~~sh\n  echo ok\n\nOutside $x+1$.");
    const astWithBlank = await parseMarkdown(renderedWithBlank, MATH_FLAGS);
    expect(collectMathNodes(astWithBlank)).toEqual([{ type: "LatexMathInline", content: "x+1" }]);

    const noBlank = "- ~~~sh\n  echo ok\nOutside \\(x+1\\).";
    const astRaw = await parseMarkdown(noBlank, MATH_FLAGS);
    // Verify md4c closes the list fence immediately on unindented non-blank lines too.
    expect(collectNodes(astRaw).some((node) => node.type === "CodeBlock")).toBe(true);
    const renderedNoBlank = prepareMarkdownSource(noBlank).render();
    const astNoBlank = await parseMarkdown(renderedNoBlank, MATH_FLAGS);
    expect(collectMathNodes(astNoBlank)).toEqual([{ type: "LatexMathInline", content: "x+1" }]);
  });

  it("ignores escaped \\\\( and \\\\[ and HTML comments", async () => {
    const source = "Literal \\\\(x\\\\) and \\\\[y\\\\] and <!-- $hidden$ -->";
    const rendered = prepareMarkdownSource(source).render();
    const ast = await parseMarkdown(rendered, MATH_FLAGS);
    expect(collectMathNodes(ast)).toEqual([]);
    expect(collectText(ast)).toContain("\\(x\\)");
    expect(collectText(ast)).toContain("\\[y\\]");
  });

  it("protects <autolinks> containing dollar signs", async () => {
    const source = "Visit <https://example.com/$5> and pay $10";
    const rendered = prepareMarkdownSource(source).render();
    expect(rendered).toContain("<https://example.com/$5>");
    const ast = await parseMarkdown(rendered, MATH_FLAGS);
    expect(collectMathNodes(ast)).toEqual([]);
    const link = collectNodes(ast).find((node) => node.type === "Link");
    expect(link?.attributes?.url).toBe("https://example.com/$5");
  });
});

describe("math source adaptation — valid inline and display math", () => {
  it.each([
    ["$x$", "x"],
    ["$a_i$", "a_i"],
    ["$E = mc^2$", "E = mc^2"],
    ["$2^k$", "2^k"],
    ["$3x + 1$", "3x + 1"],
    ["$0.5\\theta$", "0.5\\theta"],
    ["$1/2$", "1/2"],
    ["$5+2$", "5+2"],
    ["$10 \\times 20$", "10 \\times 20"],
    ["$\\theta \\in [0.5, 1.0]$", "\\theta \\in [0.5, 1.0]"],
    ["$k$-means", "k"],
    ["公式$x=1$的值", "x=1"],
    ["\\(a^2 + b^2 = c^2\\)", "a^2 + b^2 = c^2"],
    ["$x < y$ and $a > b$", "x < y"],
    ["$a < b > c$", "a < b > c"],
    ["Paragraph line\n    with 4-space indented continuation $x$", "x"],
    ["$0.931$", "0.931"],
    ["reaches **$0.931$** here", "0.931"],
    ["**$0.42$–$0.53$**", "0.42"],
    ["（$0.25$）", "0.25"],
    ["$1,000$.", "1,000"],
  ])("parses inline math %s through md4c", async (source, firstContent) => {
    const rendered = prepareMarkdownSource(source).render();
    const ast = await parseMarkdown(rendered, MATH_FLAGS);
    const mathNodes = collectMathNodes(ast);
    expect(mathNodes.length).toBeGreaterThanOrEqual(1);
    expect(mathNodes[0]).toMatchObject({
      type: "LatexMathInline",
      content: firstContent,
    });
  });

  it("parses both $x < y$ and $a > b$ without HTML mangling", async () => {
    const source = "$x < y$ and $a > b$";
    const ast = await parseMarkdown(prepareMarkdownSource(source).render(), MATH_FLAGS);
    expect(collectMathNodes(ast)).toEqual([
      { type: "LatexMathInline", content: "x < y" },
      { type: "LatexMathInline", content: "a > b" },
    ]);
  });

  it("inserts hair space around CJK-flanked math and preserves surrounding CJK text", async () => {
    const source = "公式$x=1$的值";
    const rendered = prepareMarkdownSource(source).render();
    expect(rendered).toBe("公式\u200A$x=1$\u200A的值");
    const ast = await parseMarkdown(rendered, MATH_FLAGS);
    expect(collectMathNodes(ast)).toEqual([{ type: "LatexMathInline", content: "x=1" }]);
    expect(collectText(ast)).toBe("公式\u200A\u200A的值");
  });

  it("escapes GFM table pipes inside math without splitting columns", async () => {
    const source = [
      "| Metric | Formula | Norm |",
      "| --- | --- | --- |",
      "| Cond | $P(A|B)$ | $\\|x\\|$ |",
    ].join("\n");
    const rendered = prepareMarkdownSource(source).render();
    const ast = await parseMarkdown(rendered, MATH_FLAGS);
    const table = collectNodes(ast).find((node) => node.type === "Table");
    const bodyRow = table?.children?.find((node) => node.type === "TableBody")?.children?.[0];
    expect(bodyRow?.children).toHaveLength(3);
    expect(collectMathNodes(bodyRow!)).toEqual([
      { type: "LatexMathInline", content: "P(A\\vert B)" },
      { type: "LatexMathInline", content: "\\Vert x\\Vert " },
    ]);
  });

  it("keeps matrix & and || intact inside math when mdast runs", async () => {
    const source = [
      "Before &amp; ||spoiler||",
      "",
      "$$",
      "\\begin{pmatrix}",
      "a & b \\\\",
      "c & d",
      "\\end{pmatrix}",
      "$$",
      "",
      "Norm $\\|x\\| + ||y||$ and &lt;end&gt;.",
    ].join("\n");
    const rendered = prepareMarkdownSource(source).render();
    const ast = await parseMarkdown(rendered, MATH_FLAGS);
    const mathNodes = collectMathNodes(ast);
    expect(mathNodes).toHaveLength(2);
    expect(mathNodes[0].type).toBe("LatexMathDisplay");
    expect(mathNodes[0].content).toContain("a & b \\\\");
    expect(mathNodes[1]).toEqual({
      type: "LatexMathInline",
      content: "\\|x\\| + ||y||",
    });
    const text = collectText(ast);
    expect(text).toContain("Before & ||spoiler||");
    expect(text).toContain("<end>.");
  });

  it("parses display math syntaxes: $$, multiline $$ with blank lines/comments, \\[...\\], and ```math", async () => {
    const single = await parseMarkdown(prepareMarkdownSource("$$E = mc^2$$").render(), MATH_FLAGS);
    expect(collectMathNodes(single)).toEqual([{ type: "LatexMathDisplay", content: "E = mc^2" }]);

    const multilineBlank = [
      "$$",
      "x = 1 % first variable",
      "% whole line comment",
      "",
      "y = 50\\% + 2 % trailing comment",
      "$$",
    ].join("\n");
    const multiAst = await parseMarkdown(
      prepareMarkdownSource(multilineBlank).render(),
      MATH_FLAGS,
    );
    const multiMath = collectMathNodes(multiAst);
    expect(multiMath).toHaveLength(1);
    expect(multiMath[0].type).toBe("LatexMathDisplay");
    expect(multiMath[0].content).toContain("x = 1");
    expect(multiMath[0].content).toContain("y = 50\\% + 2");
    expect(multiMath[0].content).not.toContain("first variable");
    expect(multiMath[0].content).not.toContain("whole line comment");
    expect(multiMath[0].content).not.toContain("trailing comment");

    const bracketSource = "\\[ \\int_0^1 x^2\\,dx \\]";
    const bracketAst = await parseMarkdown(
      prepareMarkdownSource(bracketSource).render(),
      MATH_FLAGS,
    );
    expect(collectMathNodes(bracketAst)).toEqual([
      { type: "LatexMathDisplay", content: " \\int_0^1 x^2\\,dx " },
    ]);

    const fencedMath = "```math\n\\sum_{i=1}^n i\n```";
    const fencedAst = await parseMarkdown(prepareMarkdownSource(fencedMath).render(), MATH_FLAGS);
    expect(collectMathNodes(fencedAst)).toHaveLength(1);
    expect(collectMathNodes(fencedAst)[0].type).toBe("LatexMathDisplay");
    expect(collectMathNodes(fencedAst)[0].content?.trim()).toBe("\\sum_{i=1}^n i");

    const tildeMath = "~~~math\na^2 + b^2 = c^2\n~~~";
    const tildeAst = await parseMarkdown(prepareMarkdownSource(tildeMath).render(), MATH_FLAGS);
    expect(collectMathNodes(tildeAst)).toHaveLength(1);
    expect(collectMathNodes(tildeAst)[0].type).toBe("LatexMathDisplay");
    expect(collectMathNodes(tildeAst)[0].content?.trim()).toBe("a^2 + b^2 = c^2");

    const proseThenMath = "Intro.\n\n~~~math\nx=1\n~~~";
    const proseThenMathAst = await parseMarkdown(
      prepareMarkdownSource(proseThenMath).render(),
      MATH_FLAGS,
    );
    expect(collectMathNodes(proseThenMathAst)).toHaveLength(1);
    expect(collectMathNodes(proseThenMathAst)[0].type).toBe("LatexMathDisplay");
    expect(collectMathNodes(proseThenMathAst)[0].content?.trim()).toBe("x=1");

    const listMathFence = "1. Compute:\n\n   ```math\n   x = 1\n   ```";
    const listMathAst = await parseMarkdown(
      prepareMarkdownSource(listMathFence).render(),
      MATH_FLAGS,
    );
    expect(collectMathNodes(listMathAst)).toHaveLength(1);
    expect(collectMathNodes(listMathAst)[0].type).toBe("LatexMathDisplay");
    expect(collectMathNodes(listMathAst)[0].content?.trim()).toBe("x = 1");
    expect(collectNodes(listMathAst).some((node) => node.type === "OrderedList")).toBe(true);

    const nestedListMathFence = "1. Outer:\n   - Inner:\n\n     ```math\n     y = 2\n     ```";
    const nestedListMathAst = await parseMarkdown(
      prepareMarkdownSource(nestedListMathFence).render(),
      MATH_FLAGS,
    );
    expect(collectMathNodes(nestedListMathAst)).toHaveLength(1);
    expect(collectMathNodes(nestedListMathAst)[0].type).toBe("LatexMathDisplay");
    expect(collectMathNodes(nestedListMathAst)[0].content?.trim()).toBe("y = 2");
    expect(collectNodes(nestedListMathAst).some((node) => node.type === "UnorderedList")).toBe(
      true,
    );
  });

  it("keeps multiline display math whole when a body line reads as a Markdown block marker", async () => {
    // Alone on a line, "=" and "-" underline the lines above as a setext heading; "+ c" starts a list.
    const body = ["\\underbrace{a}_{F/m}", "=", "\\frac{F}{\\rho V}", "-", "b", "+ c"];
    const expected = "\\underbrace{a}_{F/m} = \\frac{F}{\\rho V} - b + c";
    const sources = [
      ["$$", ...body, "$$"].join("\n"),
      ["\\[", ...body, "\\]"].join("\n"),
      ["```math", ...body, "```"].join("\n"),
      ["> $$", ...body.map((line) => `> ${line}`), "> $$"].join("\n"),
    ];
    for (const source of sources) {
      const ast = await parseMarkdown(prepareMarkdownSource(source).render(), MATH_FLAGS);
      const math = collectMathNodes(ast);
      expect(math, source).toHaveLength(1);
      expect(math[0].type).toBe("LatexMathDisplay");
      expect(math[0].content.replace(/\s+/g, " ").trim(), source).toBe(expected);
      expect(collectText(ast).trim(), source).toBe("");
      expect(
        collectNodes(ast).some((node) => node.type === "Heading" || node.type === "UnorderedList"),
        source,
      ).toBe(false);
    }
  });

  it("escapes internal unescaped $ inside \\(...\\), \\[...\\], and ```math", async () => {
    const paren = prepareMarkdownSource("\\(\\text{cost } $5\\)").render();
    expect(paren).toBe("$\\text{cost } \\$5$");
    const parenAst = await parseMarkdown(paren, MATH_FLAGS);
    expect(collectMathNodes(parenAst)).toEqual([
      { type: "LatexMathInline", content: "\\text{cost } \\$5" },
    ]);

    const bracket = prepareMarkdownSource("\\[\\text{cost } $5\\]").render();
    const bracketAst = await parseMarkdown(bracket, MATH_FLAGS);
    expect(collectMathNodes(bracketAst)).toEqual([
      { type: "LatexMathDisplay", content: "\\text{cost } \\$5" },
    ]);

    const fenced = prepareMarkdownSource("```math\n\\text{cost } $5\n```").render();
    const fencedAst = await parseMarkdown(fenced, MATH_FLAGS);
    expect(collectMathNodes(fencedAst)[0].content?.trim()).toBe("\\text{cost } \\$5");
  });

  it("keeps unclosed ```math, $$, \\[, \\(, and $ literal", () => {
    expect(adaptMarkdownMath("```math\n\\frac{a}{").source).toBe("```math\n\\frac{a}{");
    expect(adaptMarkdownMath("$$\n\\frac{a}{").source).toBe("\\$\\$\n\\frac{a}{");
    expect(adaptMarkdownMath("\\[\n\\frac{a}{").source).toBe("\\[\n\\frac{a}{");
    expect(adaptMarkdownMath("$\\alpha +").source).toBe("\\$\\alpha +");
    expect(adaptMarkdownMath("\\(\\alpha +").source).toBe("\\(\\alpha +");
  });

  it("protects math ranges in normalizeMarkdownHtml", () => {
    expect(normalizeMarkdownHtml("$a < b > c$ and <b>bold</b>")).toBe("$a < b > c$ and **bold**");
    expect(normalizeMarkdownHtml("$$\n<div>x</div>\n$$")).toBe("$$\n<div>x</div>\n$$");
    expect(
      normalizeMarkdownHtml("<details><summary>Proof</summary>\n\n$a < b > c$\n</details>"),
    ).toBe("**Proof**\n\n\n\n$a < b > c$\n");
  });
});

describe("math fast path invariants", () => {
  it("bails out immediately on plain prose without math triggers", () => {
    const prose = "Plain markdown with **bold**, `code`, and [link](https://example.com).";
    expect(scanMarkdownMath(prose)).toEqual([]);
    const adapted = adaptMarkdownMath(prose);
    expect(adapted.source).toBe(prose);
    expect(adapted.mathRanges).toEqual([]);
  });

  it("preserves plain prose and canonicalizes math-only prose synchronously through prepareMarkdownSource", () => {
    const plain = "Plain prose without special triggers.";
    expect(prepareMarkdownSource(plain).render()).toBe(plain);

    const mathSource =
      "Inline $E = mc^2$, paren \\(a+b\\), display $$x^2 + y^2$$.\n\n```math\nz = 1\n```";
    const rendered = prepareMarkdownSource(mathSource).render();
    expect(rendered).toContain("$E = mc^2$");
    expect(rendered).toContain("$a+b$");
    expect(rendered).toContain("$$z = 1$$");
  });
});

describe("adversarial O(N²) regression tests", () => {
  it("handles many `<` generics, comparisons, HTML tags, and unclosed comments in linear time", () => {
    const line =
      "Map<string, Array<Record<K, V>>> where a < b && c < d <span>ok</span> <!-- unclosed <https://a.test/x>\n";
    const source = `Start $x < y$\n${line.repeat(600)}End $a < b$`;

    const start = performance.now();
    const adapted = adaptMarkdownMath(source);
    const scanned = scanMarkdownMath(source);
    const blocks = findBlockMathSpans(source);
    const elapsed = performance.now() - start;

    expect(adapted.source).toBe(source);
    expect(adapted.mathRanges).toHaveLength(2);
    expect(scanned).toHaveLength(2);
    expect(blocks).toEqual([]);
    expect(elapsed).toBeLessThan(1000);
  });

  it("handles many unclosed backticks of distinct lengths followed by closed code spans and math", () => {
    const distinctBackticks = Array.from(
      { length: 120 },
      (_, idx) => `${"`".repeat(idx + 2)} tok_${idx}`,
    ).join(" ");
    const source = `${distinctBackticks} \`code $not_math$\` $x + y$\n\nNext paragraph \`$skip$\` and $z^2$.`;

    const start = performance.now();
    const adapted = adaptMarkdownMath(source);
    const scanned = scanMarkdownMath(source);
    const blocks = findBlockMathSpans(source);
    const elapsed = performance.now() - start;

    expect(adapted.source).toBe(source);
    expect(adapted.mathRanges).toHaveLength(2);
    expect(scanned).toHaveLength(2);
    expect(blocks).toEqual([]);
    expect(elapsed).toBeLessThan(1000);
  });

  it("handles many unclosed `\\[`, `$$`, `\\(`, and `![` delimiters without quadratic rescanning", () => {
    const unclosedBrackets = `${"unclosed \\[ x + y\n".repeat(500)}\`\`\`ts\nconst a = 1;\n\`\`\`\n\\]\n`;
    const unclosedParens = `${"\\( unclosed ".repeat(800)}\n$a + b$\n`;
    const unclosedDollars = `${"$$ a $$$ ".repeat(500)}\n$$x^2$$\n`;
    const unclosedImages = `${"![alt ".repeat(800)}$k + 1$\n`;

    const start = performance.now();
    expect(scanMarkdownMath(unclosedBrackets)).toEqual([]);
    expect(findBlockMathSpans(unclosedBrackets)).toEqual([]);
    expect(adaptMarkdownMath(unclosedBrackets).source).toBe(unclosedBrackets);

    expect(scanMarkdownMath(unclosedParens)).toHaveLength(1);
    expect(adaptMarkdownMath(unclosedParens).mathRanges).toHaveLength(1);

    expect(scanMarkdownMath(unclosedDollars)).toHaveLength(1);
    expect(adaptMarkdownMath(unclosedDollars).mathRanges).toHaveLength(1);

    expect(scanMarkdownMath(unclosedImages)).toHaveLength(1);
    expect(adaptMarkdownMath(unclosedImages).mathRanges).toHaveLength(1);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(1000);
  });

  it("handles currency `$` prose efficiently without false math matches", () => {
    const line = "Plan costs $10/mo, upgrade is $25.50, enterprise is $1,200, and $HOME is set.\n";
    const source = line.repeat(1000);

    const start = performance.now();
    const adapted = adaptMarkdownMath(source);
    const scanned = scanMarkdownMath(source);
    const blocks = findBlockMathSpans(source);
    const elapsed = performance.now() - start;

    expect(scanned).toEqual([]);
    expect(blocks).toEqual([]);
    expect(adapted.mathRanges).toEqual([]);
    expect(adapted.source).toContain("\\$10/mo");
    expect(adapted.source).toContain("\\$HOME");
    expect(elapsed).toBeLessThan(1000);
  });

  it("preserves exact source identity when no math spans are rewritten and handles nested math + code spans", () => {
    const source = [
      "Inline $x + y$ next to `` `$not_math$` `` and ![alt `$skip$`](https://example.com/img.png).",
      "",
      "```ts",
      "// math keyword in code fence should not rewrite",
      "const cost = $100;",
      "```",
      "",
      "Single-line display $$a^2 + b^2 = c^2$$.",
    ].join("\n");

    const adapted = adaptMarkdownMath(source);
    expect(adapted.source).toBe(source);
    expect(adapted.mathRanges).toHaveLength(2);
    expect(source.slice(adapted.mathRanges[0].start, adapted.mathRanges[0].end)).toBe("$x + y$");
    expect(source.slice(adapted.mathRanges[1].start, adapted.mathRanges[1].end)).toBe(
      "$$a^2 + b^2 = c^2$$",
    );
  });
});
