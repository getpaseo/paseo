import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { ToastApiProvider } from "@/contexts/toast-context";
import { SILENT_TOASTS, surfaceProps } from "./gpui-surface-fixtures";
import { DiffSurface } from "./surface.gpui";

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

function renderSurface(overrides: Partial<Parameters<typeof surfaceProps>[0]> = {}): string {
  const props = surfaceProps({ files: [GREETING_FILE], wrapLines: true, ...overrides });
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

  it("shows a renamed file with its old path and renamed icon", () => {
    const renamed: ParsedDiffFile = {
      ...GREETING_FILE,
      path: "src/new-name.ts",
      oldPath: "src/old-name.ts",
    };
    const markup = renderSurface({ files: [renamed] });

    expect(markup).toContain("← src/old-name.ts");
    expect(markup).toContain('data-icon="ArrowRightLeft"');
  });

  it("keeps the destination directory when a renamed file moves across directories", () => {
    const renamed: ParsedDiffFile = {
      ...GREETING_FILE,
      path: "lib/new-name.ts",
      oldPath: "src/old-name.ts",
    };
    const markup = renderSurface({ files: [renamed] });

    expect(markup).toContain("lib ← src/old-name.ts");
  });

  it("lets the rename old-path label take only the remaining row width", () => {
    const renamed: ParsedDiffFile = {
      ...GREETING_FILE,
      path: "src/new-name.ts",
      oldPath: "src/old-name.ts",
    };
    const markup = renderSurface({ files: [renamed] });
    const oldPathTag = markup.match(/<[^>]*data-testid="diff-file-0-old-path"[^>]*>/)?.[0] ?? "";

    expect(oldPathTag, `old-path element style was: ${oldPathTag}`).toMatch(
      /(?:flex|flex-grow):1[; "]/,
    );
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
    const markup = renderSurface({ layout: "split" });

    expect(markup).toContain('data-testid="diff-line-remove"');
    expect(markup).toContain('data-testid="diff-line-add"');
  });

  it("keeps scrollable space below the last line for floating controls", () => {
    expect(renderSurface({ contentInsetBottom: 73 })).toContain("padding-bottom:73px");
  });

  it("assigns stable scroll testIDs for vertical and unwrapped horizontal views", () => {
    const markup = renderSurface({ wrapLines: false });
    expect(markup).toContain('data-testid="git-diff-scroll"');
    expect(markup).toContain('data-testid="diff-file-0-horizontal-scroll"');
  });
});
