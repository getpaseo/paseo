import { describe, expect, it } from "vitest";
import { detectTerminalLocalLinks, getTerminalLinkSuffix } from "./terminal-local-link-parsing";

describe("getTerminalLinkSuffix", () => {
  it("parses row, column, and end ranges across supported formats", () => {
    expect(getTerminalLinkSuffix("file.ts:42:7-45.9")).toMatchObject({
      row: 42,
      col: 7,
      rowEnd: 45,
      colEnd: 9,
      suffix: { index: 7, text: ":42:7-45.9" },
    });

    expect(getTerminalLinkSuffix('file.py", line 12-18, col 3-9')).toMatchObject({
      row: 12,
      col: 3,
      rowEnd: 18,
      colEnd: 9,
    });

    expect(getTerminalLinkSuffix("file.ts (14, 2)")).toMatchObject({
      row: 14,
      col: 2,
      rowEnd: undefined,
      colEnd: undefined,
    });

    expect(getTerminalLinkSuffix("file.ts[8:3]")).toMatchObject({
      row: 8,
      col: 3,
    });

    expect(getTerminalLinkSuffix("plain-file.ts")).toBeNull();
  });
});

describe("detectTerminalLocalLinks", () => {
  it("detects VS Code-style filename and line suffixes", () => {
    expect(detectTerminalLocalLinks("file.ts:42")).toMatchObject([
      {
        path: { index: 0, text: "file.ts" },
        suffix: { row: 42, col: undefined, rowEnd: undefined },
      },
    ]);
  });

  it("detects line and column suffixes", () => {
    expect(detectTerminalLocalLinks("src/file.ts:42:7")).toMatchObject([
      {
        path: { index: 0, text: "src/file.ts" },
        suffix: { row: 42, col: 7, rowEnd: undefined },
      },
    ]);
  });

  it("detects quoted Python traceback paths", () => {
    expect(detectTerminalLocalLinks('  File "pkg/file.py", line 12')).toMatchObject([
      {
        path: { index: 8, text: "pkg/file.py" },
        suffix: { row: 12 },
      },
    ]);
  });

  it("detects paths without suffixes", () => {
    expect(detectTerminalLocalLinks("changed packages/app/src/file.ts")).toMatchObject([
      {
        path: { index: 8, text: "packages/app/src/file.ts" },
        suffix: undefined,
      },
    ]);
  });

  it("returns empty array for empty, single-char, and plain lines without paths or numbers", () => {
    expect(detectTerminalLocalLinks("")).toEqual([]);
    expect(detectTerminalLocalLinks("a")).toEqual([]);
    expect(detectTerminalLocalLinks("/")).toEqual([]);
    expect(detectTerminalLocalLinks("plain log output without paths or digits")).toEqual([]);
  });

  it("handles plain lines with numbers the same as suffix syntax", () => {
    expect(detectTerminalLocalLinks("Processed 42 items")).toMatchObject([
      {
        path: { index: 0, text: "Processed" },
        suffix: { row: 42 },
      },
    ]);
  });

  it("detects Unix and Windows paths and git diff headers", () => {
    expect(detectTerminalLocalLinks("see ./src/a.ts ../lib/b.ts ~/notes/c.md /etc/hosts")).toEqual([
      { path: { index: 4, text: "./src/a.ts" }, prefix: undefined, suffix: undefined },
      { path: { index: 15, text: "../lib/b.ts" }, prefix: undefined, suffix: undefined },
      { path: { index: 27, text: "~/notes/c.md" }, prefix: undefined, suffix: undefined },
      { path: { index: 40, text: "/etc/hosts" }, prefix: undefined, suffix: undefined },
    ]);

    expect(
      detectTerminalLocalLinks("C:\\Users\\dev\\app.ts and D:\\src\\index.ts:24:8"),
    ).toMatchObject([
      { path: { index: 0, text: "C:\\Users\\dev\\app.ts" }, suffix: undefined },
      { path: { index: 24, text: "D:\\src\\index.ts" }, suffix: { row: 24, col: 8 } },
    ]);

    expect(detectTerminalLocalLinks("--- a/src/a.ts")).toEqual([
      { path: { index: 6, text: "src/a.ts" }, prefix: undefined, suffix: undefined },
    ]);
    expect(detectTerminalLocalLinks("+++ b/src/b.ts")).toEqual([
      { path: { index: 6, text: "src/b.ts" }, prefix: undefined, suffix: undefined },
    ]);
    expect(detectTerminalLocalLinks("diff --git a/src/a.ts b/src/b.ts")).toEqual([
      { path: { index: 13, text: "src/a.ts" }, prefix: undefined, suffix: undefined },
      { path: { index: 24, text: "src/b.ts" }, prefix: undefined, suffix: undefined },
    ]);
  });

  it("preserves exact conflict precedence across suffix, unix, and windows detectors", () => {
    // Suffix link suppresses overlapping unix/windows matches
    expect(detectTerminalLocalLinks("src/a.ts:10:2")).toHaveLength(1);

    // Unix match wins over overlapping Windows match on forward-slash pipe/drive strings
    expect(detectTerminalLocalLinks("a|b/c")).toEqual([
      { path: { index: 0, text: "a|b/c" }, prefix: undefined, suffix: undefined },
    ]);
    expect(detectTerminalLocalLinks("C:/foo/bar")).toEqual([
      { path: { index: 2, text: "/foo/bar" }, prefix: undefined, suffix: undefined },
    ]);

    // When suffix link suppresses unix match, non-overlapping windows match after | or // still survives
    expect(detectTerminalLocalLinks("x:1|bar/baz")).toMatchObject([
      { path: { index: 0, text: "x" }, suffix: { row: 1 } },
      { path: { index: 4, text: "bar/baz" }, suffix: undefined },
    ]);
    expect(detectTerminalLocalLinks("x:1//b")).toMatchObject([
      { path: { index: 0, text: "x" }, suffix: { row: 1 } },
      { path: { index: 4, text: "/b" }, suffix: undefined },
    ]);
  });

  it("handles nested brackets, quote trimming, and out-of-order suffix links", () => {
    // Empty brackets are skipped, non-empty brackets emit sub-links
    expect(detectTerminalLocalLinks("fn():10 fn[]:20 wrap(inner/file.ts:30")).toMatchObject([
      { path: { index: 0, text: "fn()" }, suffix: { row: 10 } },
      { path: { index: 8, text: "fn[]" }, suffix: { row: 20 } },
      { path: { index: 16, text: "wrap(inner/file.ts" }, suffix: { row: 30 } },
      { path: { index: 21, text: "inner/file.ts" }, suffix: { row: 30 } },
    ]);

    // Out-of-order suffix links with brackets are still returned sorted by path.index
    const outOfOrder = detectTerminalLocalLinks("a(b:1,c:2");
    expect(outOfOrder.map((link) => link.path)).toEqual([
      { index: 0, text: "a(b" },
      { index: 0, text: "a(b:1,c" },
      { index: 2, text: "b" },
      { index: 2, text: "b:1,c" },
    ]);

    // Nested existing interval: wide suffix link [0, 14) must block unix path inside it even after shorter sub-link
    const nested = detectTerminalLocalLinks("a(b/c.ts:10:2 d/e.ts");
    expect(nested.map((link) => link.path.text)).toEqual(["a(b/c.ts", "b/c.ts", "d/e.ts"]);

    // Quote prefix trimming when suffix starts with matching quote
    expect(detectTerminalLocalLinks('""pkg/file.py", line 12')).toMatchObject([
      {
        path: { index: 2, text: "pkg/file.py" },
        prefix: { index: 1, text: '"' },
        suffix: { row: 12 },
      },
    ]);
    expect(detectTerminalLocalLinks('"":12')).toEqual([]);
  });

  it("handles file:/// prefixes and Unicode whitespace delimiters", () => {
    expect(detectTerminalLocalLinks("file:///tmp/a.ts:5:1")).toMatchObject([
      { path: { index: 0, text: "file:///tmp/a.ts" }, suffix: { row: 5, col: 1 } },
    ]);
    expect(detectTerminalLocalLinks("prefix\u00A0src/a.ts:8\u3000src/b.ts:9")).toMatchObject([
      { path: { index: 7, text: "src/a.ts" }, suffix: { row: 8 } },
      { path: { index: 18, text: "src/b.ts" }, suffix: { row: 9 } },
    ]);
  });

  it("parses long compiler and minified lines accurately", () => {
    const count = 2_000;
    const compilerLine = Array.from(
      { length: count },
      (_, idx) => `src/mod${idx}/file.ts:${idx + 1}:${(idx % 40) + 1}`,
    ).join(" ");
    const compilerLinks = detectTerminalLocalLinks(compilerLine);
    expect(compilerLinks).toHaveLength(count);
    expect(compilerLinks[0]).toMatchObject({
      path: { index: 0, text: "src/mod0/file.ts" },
      suffix: { row: 1, col: 1 },
    });
    expect(compilerLinks[count - 1]).toMatchObject({
      path: { text: `src/mod${count - 1}/file.ts` },
      suffix: { row: count, col: ((count - 1) % 40) + 1 },
    });

    const minifiedLine = Array.from({ length: 200 }, (_, idx) => `v${idx}:${idx + 1}`).join(",");
    const minifiedLinks = detectTerminalLocalLinks(minifiedLine);
    expect(minifiedLinks).toHaveLength(200);
    expect(minifiedLinks[0]).toMatchObject({
      path: { index: 0, text: "v0" },
      suffix: { row: 1 },
    });
    expect(minifiedLinks[199]).toMatchObject({
      path: { index: 0 },
      suffix: { row: 200 },
    });
  });
});
