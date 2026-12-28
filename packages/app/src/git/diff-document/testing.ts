import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { InlineReviewActions } from "@/review";
import type { BuildDiffDocumentModelInput, DiffPalette, TextMeasurer } from "./types";

export const testDiffPalette: DiffPalette = {
  surface: "#000",
  headerSurface: "#111",
  border: "#222",
  foreground: "#fff",
  foregroundMuted: "#aaa",
  addition: "green",
  deletion: "red",
  additionBackground: "#010",
  deletionBackground: "#100",
  emptyBackground: "#111",
  selection: "blue",
  headerActiveSurface: "#222",
  headerBorder: "#333",
  statusSuccess: "green",
  statusDanger: "red",
  statusWarning: "orange",
  syntax: { keyword: "purple" },
};

/** A one-line added file at `src/a.ts`. Each call returns a new file. */
export function createTestDiffFile(): ParsedDiffFile {
  return {
    path: "src/a.ts",
    isNew: false,
    isDeleted: false,
    additions: 1,
    deletions: 0,
    hunks: [
      {
        oldStart: 1,
        oldCount: 0,
        newStart: 1,
        newCount: 1,
        lines: [{ type: "add", content: "const answer = 42;" }],
      },
    ],
  };
}

export function createTestDiffModelInput(
  files: readonly ParsedDiffFile[],
  measureText: TextMeasurer,
  overrides: Partial<BuildDiffDocumentModelInput> = {},
): BuildDiffDocumentModelInput {
  return {
    files,
    collapsedFilePaths: new Set(),
    layout: "unified",
    wrapLines: false,
    viewportWidth: 800,
    typography: { family: "monospace", size: 12, lineHeight: 18 },
    measureText,
    palette: testDiffPalette,
    labels: { binary: "Binary", tooLarge: "Too large" },
    ...overrides,
  };
}

/** Review actions that do nothing, with an empty editor open on `target`. */
export function createTestReviewActions(
  target: NonNullable<InlineReviewActions["editor"]>["target"] | null,
): InlineReviewActions {
  return {
    commentsByTarget: new Map(),
    editor: target ? { target, body: "", commentId: null } : null,
    onStartComment() {},
    onChangeEditorBody() {},
    onCancelEditor() {},
    onSaveEditor() {},
    onEditComment() {},
    onDeleteComment() {},
  };
}
