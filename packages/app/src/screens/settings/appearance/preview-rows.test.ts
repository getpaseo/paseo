import { highlightCode } from "@getpaseo/highlight";
import { SYNTAX_THEME_IDS, resolveSyntaxColors } from "@getpaseo/highlight/themes";
import { describe, expect, it } from "vitest";
import { buildPreviewRows } from "./preview-rows";
import { PREVIEW_AFTER, PREVIEW_BEFORE } from "./preview-snippet";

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

function tokensOf(rows: Row[]) {
  return rows.flatMap((row) => row.tokens);
}

function lineTexts(lines: typeof PREVIEW_BEFORE): string[] {
  return lines.map((line) => line.map((token) => token.text).join(""));
}

describe("the appearance preview snippet", () => {
  it("reads as the TypeScript change it shows", () => {
    expect(lineTexts(PREVIEW_BEFORE)).toEqual(BEFORE_TEXT);
    expect(lineTexts(PREVIEW_AFTER)).toEqual(AFTER_TEXT);
  });

  it("is what the highlighter produces for it, so it cannot drift from the real colors", () => {
    expect(PREVIEW_BEFORE).toEqual(highlightCode(BEFORE_TEXT.join("\n"), "preview.ts"));
    expect(PREVIEW_AFTER).toEqual(highlightCode(AFTER_TEXT.join("\n"), "preview.ts"));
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

  it("keys every row and token uniquely", () => {
    const rows = buildPreviewRows();
    const keys = [...rows.map((row) => row.key), ...tokensOf(rows).map((token) => token.key)];

    expect(new Set(keys).size).toBe(keys.length);
  });

  it("uses only roles every syntax theme paints, in light and dark", () => {
    const roles = new Set(tokensOf(buildPreviewRows()).map((token) => token.style));
    roles.delete(null);

    for (const id of SYNTAX_THEME_IDS) {
      for (const scheme of ["light", "dark"] as const) {
        const colors = resolveSyntaxColors(id, scheme);
        for (const role of roles) {
          expect(colors[role as keyof typeof colors], `${id} ${scheme} ${role}`).toMatch(/^#|^rgb/);
        }
      }
    }
  });
});
