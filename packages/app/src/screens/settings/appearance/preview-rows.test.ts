import { highlightCode } from "@getpaseo/highlight";
import { describe, expect, it } from "vitest";
import { buildPreviewRows } from "./preview-rows";
import { PREVIEW_LINES, type PreviewLine } from "./preview-snippet";

const BEFORE_TEXT = [
  "// Format a price for display",
  "export function formatPrice(cents: number) {",
  "  const amount = cents / 100;",
  '  return "$" + amount;',
  "}",
];

const AFTER_TEXT = [
  "// Format a price for display",
  "export function formatPrice(cents: number): string {",
  "  const amount = cents / 100;",
  "  return `$${amount.toFixed(2)}`;",
  "}",
];

type Row = ReturnType<typeof buildPreviewRows>[number];

function rowText(row: Row): string {
  return row.tokens.map((token) => token.text).join("");
}

function isHighlighted(row: Row): boolean {
  return row.tokens.some((token) => token.style !== null);
}

function beforeLines(lines: PreviewLine[]) {
  return lines.map((line) => (line.kind === "context" ? line.tokens : line.before));
}

function afterLines(lines: PreviewLine[]) {
  return lines.map((line) => (line.kind === "context" ? line.tokens : line.after));
}

function lineTexts(lines: ReturnType<typeof beforeLines>): string[] {
  return lines.map((line) => line.map((token) => token.text).join(""));
}

describe("the appearance preview snippet", () => {
  it("reads as the TypeScript change it shows", () => {
    expect(lineTexts(beforeLines(PREVIEW_LINES))).toEqual(BEFORE_TEXT);
    expect(lineTexts(afterLines(PREVIEW_LINES))).toEqual(AFTER_TEXT);
  });

  it("is what the highlighter produces for it, so it cannot drift from the real colors", () => {
    expect(beforeLines(PREVIEW_LINES)).toEqual(highlightCode(BEFORE_TEXT.join("\n"), "preview.ts"));
    expect(afterLines(PREVIEW_LINES)).toEqual(highlightCode(AFTER_TEXT.join("\n"), "preview.ts"));
  });
});

describe("buildPreviewRows", () => {
  it("shows the change as a unified diff, highlighted without loading an engine", () => {
    const rows = buildPreviewRows();

    expect(rows.map((row) => [row.type, row.marker, rowText(row)])).toEqual([
      ["context", "  ", BEFORE_TEXT[0]],
      ["remove", "- ", BEFORE_TEXT[1]],
      ["add", "+ ", AFTER_TEXT[1]],
      ["context", "  ", BEFORE_TEXT[2]],
      ["remove", "- ", BEFORE_TEXT[3]],
      ["add", "+ ", AFTER_TEXT[3]],
      ["context", "  ", BEFORE_TEXT[4]],
    ]);
    expect(rows.every(isHighlighted)).toBe(true);
  });

  it("keys every row uniquely, and the tokens within each row", () => {
    const rows = buildPreviewRows();
    const rowKeys = rows.map((row) => row.key);

    expect(new Set(rowKeys).size).toBe(rowKeys.length);
    for (const row of rows) {
      const tokenKeys = row.tokens.map((token) => token.key);
      expect(new Set(tokenKeys).size, row.key).toBe(tokenKeys.length);
    }
  });
});
