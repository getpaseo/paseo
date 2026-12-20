import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-context";
import { DiffSurface } from "./surface.gpui";
import type { DiffPalette, DiffSurfaceProps } from "./types";

const PALETTE: DiffPalette = {
  surface: "rgb(1, 2, 3)",
  headerSurface: "rgb(1, 2, 3)",
  border: "rgb(9, 9, 9)",
  foreground: "rgb(240, 240, 240)",
  foregroundMuted: "rgb(120, 120, 120)",
  addition: "rgb(0, 200, 0)",
  deletion: "rgb(200, 0, 0)",
  additionBackground: "rgba(0, 128, 0, 0.15)",
  deletionBackground: "rgba(128, 0, 0, 0.1)",
  emptyBackground: "rgb(1, 2, 3)",
  selection: "rgb(0, 0, 255)",
  headerActiveSurface: "rgb(4, 5, 6)",
  headerBorder: "rgb(7, 8, 9)",
  statusSuccess: "rgb(0, 200, 0)",
  statusDanger: "rgb(200, 0, 0)",
  statusWarning: "rgb(200, 200, 0)",
  syntax: { keyword: "rgb(255, 0, 255)" },
};

const GREETING_FILE: ParsedDiffFile = {
  path: "src/greeting.ts",
  isNew: false,
  isDeleted: false,
  additions: 1,
  deletions: 1,
  hunks: [
    {
      oldStart: 10,
      oldCount: 2,
      newStart: 10,
      newCount: 2,
      lines: [
        { type: "header", content: "@@ -10,2 +10,2 @@ export function greet()" },
        { type: "context", content: "const greeting = prefix;" },
        { type: "remove", content: 'return "hello";' },
        {
          type: "add",
          content: "return `hi`;",
          tokens: [
            { text: "return", style: "keyword" },
            { text: " `hi`;", style: null },
          ],
        },
      ],
    },
  ],
};

const SILENT_TOASTS: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };

function renderSurface(overrides: Partial<DiffSurfaceProps> = {}): string {
  const props = {
    files: [GREETING_FILE],
    mode: { kind: "commit" },
    displayPreferences: {
      layout: "unified",
      wrapLines: true,
      codeFontSize: 13,
      monoFontFamily: "Menlo",
    },
    palette: PALETTE,
    headerTypography: { family: "Inter", size: 14, statSize: 12 },
    collapsedFilePaths: new Set<string>(),
    onToggleFile: () => {},
    selectedPath: null,
    onSelectPath: () => {},
    ...overrides,
  } as DiffSurfaceProps;
  return renderToStaticMarkup(
    <ToastApiProvider api={SILENT_TOASTS}>
      <DiffSurface {...props} />
    </ToastApiProvider>,
  );
}

describe("GPUI DiffSurface", () => {
  it("renders hunk headers and added, removed, and context lines with their line numbers", () => {
    const markup = renderSurface();

    expect(markup).toContain("@@ -10,2 +10,2 @@ export function greet()");
    expect(markup).toContain("const greeting = prefix;");
    expect(markup).toContain("hello");
    expect(markup).toContain("hi");
    expect(markup).toContain('data-testid="diff-line-context"');
    expect(markup).toContain('data-testid="diff-line-remove"');
    expect(markup).toContain('data-testid="diff-line-add"');
    // context line 10 (old and new), removed old line 11, added new line 11
    expect(markup).toMatch(/>10</);
    expect(markup).toMatch(/>11</);
  });

  it("paints added and removed rows with the palette backgrounds", () => {
    const markup = renderSurface();

    expect(markup).toContain("rgba(0,128,0,0.15)");
    expect(markup).toContain("rgba(128,0,0,0.10)");
  });

  it("colors syntax tokens from the palette and leaves unstyled tokens in the foreground", () => {
    const markup = renderSurface();

    expect(markup).toMatch(/color:rgba\(255,0,255,1\.00\)[^>]*>return</);
  });

  it("renders every file in the document", () => {
    const other: ParsedDiffFile = {
      ...GREETING_FILE,
      path: "src/other.ts",
      hunks: [
        {
          oldStart: 1,
          oldCount: 0,
          newStart: 1,
          newCount: 1,
          lines: [
            { type: "header", content: "@@ -0,0 +1 @@" },
            { type: "add", content: "export const other = 1;" },
          ],
        },
      ],
    };
    const markup = renderSurface({ files: [GREETING_FILE, other] });

    expect(markup).toContain("greeting.ts");
    expect(markup).toContain("other.ts");
    expect(markup).toContain("export const other = 1;");
  });

  it("hides the body of a collapsed file", () => {
    const markup = renderSurface({ collapsedFilePaths: new Set(["src/greeting.ts"]) });

    expect(markup).toContain("greeting.ts");
    expect(markup).not.toContain("const greeting = prefix;");
  });

  it("colors line numbers by line type", () => {
    const markup = renderSurface();

    expect(markup).toMatch(/color:rgba\(0,200,0,1\.00\)[^>]*>11</);
    expect(markup).toMatch(/color:rgba\(200,0,0,1\.00\)[^>]*>11</);
    expect(markup).toMatch(/color:rgba\(120,120,120,1\.00\)[^>]*>10</);
  });

  it("renders no rows for an empty diff", () => {
    const markup = renderSurface({ files: [] });

    expect(markup).not.toContain("diff-line-");
  });

  it("explains files whose diff is not shown", () => {
    const binary: ParsedDiffFile = { ...GREETING_FILE, hunks: [], status: "binary" };
    const markup = renderSurface({ files: [binary] });

    expect(markup).toContain('data-testid="diff-status"');
    expect(markup).not.toContain("diff-line-");
  });

  it("renders split preferences as unified rows", () => {
    const markup = renderSurface({
      displayPreferences: {
        layout: "split",
        wrapLines: true,
        codeFontSize: 13,
        monoFontFamily: "Menlo",
      },
    });

    expect(markup).toContain('data-testid="diff-line-remove"');
    expect(markup).toContain('data-testid="diff-line-add"');
  });

  it("keeps scrollable space below the last line for floating controls", () => {
    expect(renderSurface({ contentInsetBottom: 73 })).toContain("padding-bottom:73px");
  });

  it("assigns stable scroll testIDs for vertical and unwrapped horizontal views", () => {
    const markup = renderSurface({
      displayPreferences: {
        layout: "unified",
        wrapLines: false,
        codeFontSize: 13,
        monoFontFamily: "Menlo",
      },
    });
    expect(markup).toContain('data-testid="git-diff-scroll"');
    expect(markup).toContain('data-testid="diff-file-0-horizontal-scroll"');
  });
});
