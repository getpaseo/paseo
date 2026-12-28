import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import {
  characterOffsetAtPoint,
  graphemeOffsetAtPoint,
  hitTestDiffDocument,
  orderedSelection,
  selectAllSource,
  selectCellSource,
  selectedSourceText,
  selectionRectangles,
} from "./hit-testing";
import { buildDiffDocumentModel } from "./model";
import type { BuildDiffDocumentModelInput, DiffCell, DiffSelection } from "./types";

const measurer = { measure: (text: string) => Array.from(text).length * 10 };

describe("diff hit testing", () => {
  it("locates the closest character from measured wrapped geometry", () => {
    const cell = changedCell(buildModel("abcdef", { viewportWidth: 90 }));
    expect(characterOffsetAtPoint({ cell, x: 6, y: 20, lineHeight: 18 })).toBe(5);
  });

  it("never places a character hit inside combining or ZWJ graphemes", () => {
    const cell = changedCell(buildModel("a👨‍👩‍👧‍👦éb", { viewportWidth: 300 }));
    const emoji = cell.fragments[0]?.graphemes.find((grapheme) => grapheme.text.includes("👨"));
    const combining = cell.fragments[0]?.graphemes.find((grapheme) => grapheme.text === "é");
    expect(emoji).toBeDefined();
    expect(combining).toBeDefined();
    expect([emoji?.start, emoji?.end]).toContain(
      characterOffsetAtPoint({ cell, x: 15, y: 0, lineHeight: 18 }),
    );
    const combiningIndex = cell.fragments[0]!.graphemes.indexOf(combining!);
    const beforeCombining = cell.fragments[0]!.graphemes.slice(0, combiningIndex).reduce(
      (width, grapheme) => width + grapheme.width,
      0,
    );
    expect(
      characterOffsetAtPoint({
        cell,
        x: beforeCombining + combining!.width / 2 + 1,
        y: 0,
        lineHeight: 18,
      }),
    ).toBe(combining?.end);
  });

  it("keeps the nearest caret for character drags but hits the grapheme under word gestures", () => {
    const cell = changedCell(buildModel("call(foo)", { wrapLines: false, viewportWidth: 300 }));
    const graphemes = cell.fragments[0]!.graphemes;
    const lastOfWord = graphemes[3]!;
    const punctuation = graphemes[4]!;
    const beforeLastOfWord = graphemes
      .slice(0, 3)
      .reduce((width, grapheme) => width + grapheme.width, 0);
    const rightHalfOfWord = beforeLastOfWord + lastOfWord.width * 0.75;
    const leftHalfOfPunctuation = beforeLastOfWord + lastOfWord.width + punctuation.width * 0.1;

    expect(characterOffsetAtPoint({ cell, x: rightHalfOfWord, y: 0, lineHeight: 18 })).toBe(
      punctuation.start,
    );
    expect(graphemeOffsetAtPoint({ cell, x: rightHalfOfWord, y: 0, lineHeight: 18 })).toBe(
      lastOfWord.start,
    );
    expect(characterOffsetAtPoint({ cell, x: leftHalfOfPunctuation, y: 0, lineHeight: 18 })).toBe(
      punctuation.start,
    );
    expect(graphemeOffsetAtPoint({ cell, x: leftHalfOfPunctuation, y: 0, lineHeight: 18 })).toBe(
      punctuation.start,
    );
  });

  it("keeps wrapped fragment boundaries from stealing the grapheme under the pointer", () => {
    const cell = changedCell(buildModel("abcdef", { viewportWidth: 90 }));
    const firstFragment = cell.fragments[0]!;
    expect(cell.fragments.length).toBeGreaterThan(1);
    const lastGrapheme = firstFragment.graphemes.at(-1)!;
    const beforeLastGrapheme = firstFragment.graphemes
      .slice(0, -1)
      .reduce((width, grapheme) => width + grapheme.width, 0);
    const rightHalfOfLastGrapheme = beforeLastGrapheme + lastGrapheme.width * 0.75;

    expect(characterOffsetAtPoint({ cell, x: rightHalfOfLastGrapheme, y: 0, lineHeight: 18 })).toBe(
      firstFragment.end,
    );
    expect(graphemeOffsetAtPoint({ cell, x: rightHalfOfLastGrapheme, y: 0, lineHeight: 18 })).toBe(
      lastGrapheme.start,
    );
  });

  it("normalizes backwards selection and copies exact source including empty lines", () => {
    const model = buildModel("", { wrapLines: false });
    const cell = changedCell(model);
    const nextCell = model.rows
      .filter((row) => row.kind === "line")
      .flatMap((row) => row.cells)
      .find((candidate) => candidate?.content === "tail");
    expect(nextCell).toBeDefined();
    const selection: DiffSelection = {
      anchor: position(model, nextCell!, nextCell!.content.length),
      focus: position(model, cell, 0),
    };
    expect(orderedSelection(selection).start.sourceOffset).toBe(0);
    expect(selectedSourceText(model, selection)).toBe("\ntail");
  });

  it("serializes exact canonical source for forward and backward wrapped selections", () => {
    const model = buildModel("A\t中👨‍👩‍👧‍👦éZ", { viewportWidth: 90 });
    const cell = changedCell(model);
    const start = position(model, cell, 1);
    const end = position(model, cell, cell.content.length - 1);
    expect(selectedSourceText(model, { anchor: start, focus: end })).toBe("\t中👨‍👩‍👧‍👦é");
    expect(selectedSourceText(model, { anchor: end, focus: start })).toBe("\t中👨‍👩‍👧‍👦é");
  });

  it("serializes one split side without interleaving the opposite side", () => {
    const model = buildModel("unused", { files: [splitFile()], layout: "split" });
    const lineRows = model.rows.filter(
      (row) => row.kind === "line" && row.cells.length === 2 && row.cells.every(Boolean),
    );
    const first = lineRows[0];
    const second = lineRows[1];
    expect(first?.kind).toBe("line");
    expect(second?.kind).toBe("line");
    const firstRight = first!.kind === "line" ? first!.cells[1]! : null;
    const secondRight = second!.kind === "line" ? second!.cells[1]! : null;
    expect(firstRight).not.toBeNull();
    expect(secondRight).not.toBeNull();
    const selection = {
      anchor: position(model, firstRight!, 1),
      focus: position(model, secondRight!, secondRight!.content.length),
    };
    expect(selectedSourceText(model, selection)).toBe("ew-one\nnew-two");
    expect(selectedSourceText(model, { anchor: selection.focus, focus: selection.anchor })).toBe(
      "ew-one\nnew-two",
    );
  });

  it("does not hit-test reserved review geometry as source text", () => {
    const model = buildModel("review me", { reviewActions: reviewActionsForFirstAddition() });
    const row = model.rows.find(
      (candidate) => candidate.kind === "line" && candidate.reviewHeight > 0,
    );
    expect(row?.kind).toBe("line");
    expect(
      hitTestDiffDocument({
        model,
        x: 20,
        documentY: row!.top + row!.height - 1,
        horizontalOffset: 0,
      }),
    ).toBeNull();
  });

  it("hits the pinned file header, not the line it covers", () => {
    const content = "covered line that wraps below the pinned header";
    const model = buildModel(content, {
      reviewActions: { ...reviewActionsForFirstAddition(), editor: null },
    });
    const file = model.files[0]!;
    const covered = model.rows.find(
      (row) => row.kind === "line" && row.cells[0]?.content === content,
    );
    const visible = model.rows.find(
      (row) => row.kind === "line" && row.cells[0]?.content === "tail",
    );
    expect(covered?.kind).toBe("line");
    expect(visible?.kind).toBe("line");
    const scrollTop = covered!.top;
    expect(scrollTop + file.headerHeight).toBeLessThanOrEqual(file.bottom);
    expect(visible!.top).toBeGreaterThanOrEqual(scrollTop + file.headerHeight);
    const coveredPoint = { model, x: 20, documentY: covered!.top + 1, horizontalOffset: 0 };

    expect(hitTestDiffDocument(coveredPoint)).toMatchObject({
      kind: "cell",
      target: { filePath: file.path },
    });
    expect(hitTestDiffDocument({ ...coveredPoint, scrollTop })).toEqual({
      kind: "header",
      path: file.path,
    });
    expect(
      hitTestDiffDocument({ ...coveredPoint, documentY: visible!.top + 1, scrollTop }),
    ).toMatchObject({ kind: "cell", position: { rowIndex: visible!.index } });
  });

  it("hits the active pinned header while an incoming header slides underneath it", () => {
    const fileAInput = singleAdditionFile("src/a.ts", "first line");
    const fileBInput = singleAdditionFile("src/b.ts", "second line");
    const model = buildModel("unused", { files: [fileAInput, fileBInput], wrapLines: false });
    const fileA = model.files[0]!;
    const fileB = model.files[1]!;
    // Scroll so fileB's header is halfway underneath fileA's stationary pinned header (overlap = 15px).
    const scrollTop = fileB.top - 15;
    expect(scrollTop).toBeGreaterThan(fileA.top);
    expect(scrollTop).toBeLessThan(fileA.bottom);

    // Upper half (0..15) hits the active pinned fileA.
    expect(
      hitTestDiffDocument({
        model,
        x: 20,
        documentY: scrollTop + 5,
        horizontalOffset: 0,
        scrollTop,
      }),
    ).toEqual({ kind: "header", path: fileA.path });

    // Lower half (15..30) is still covered by fileA on top, so it hits fileA (NOT fileB underneath).
    expect(
      hitTestDiffDocument({
        model,
        x: 20,
        documentY: scrollTop + 20,
        horizontalOffset: 0,
        scrollTop,
      }),
    ).toEqual({ kind: "header", path: fileA.path });

    // Exposed portion below the pinned header (30..45) hits fileB's inline header.
    expect(
      hitTestDiffDocument({
        model,
        x: 20,
        documentY: scrollTop + 35,
        horizontalOffset: 0,
        scrollTop,
      }),
    ).toEqual({ kind: "header", path: fileB.path });

    // At scrollTop === fileB.top, fileB swaps in as the sole active pinned header.
    expect(
      hitTestDiffDocument({
        model,
        x: 20,
        documentY: fileB.top + 5,
        horizontalOffset: 0,
        scrollTop: fileB.top,
      }),
    ).toEqual({ kind: "header", path: fileB.path });
  });

  it("selects one source line for context-menu copy", () => {
    const model = buildModel("copy this", { wrapLines: false });
    const cell = changedCell(model);

    expect(selectedSourceText(model, selectCellSource(model, position(model, cell, 4)))).toBe(
      "copy this",
    );
  });

  it("selects all diff source in document order", () => {
    const model = buildModel("first", { wrapLines: false });

    expect(selectedSourceText(model, selectAllSource(model)!)).toBe("@@ -1,0 +1,2 @@\nfirst\ntail");
  });

  it("selects all source from one split side without interleaving panes", () => {
    const model = buildModel("unused", { files: [splitFile()], layout: "split" });
    const changedRow = model.rows.find(
      (row) => row.kind === "line" && row.cells.length === 2 && row.cells.every(Boolean),
    );
    expect(changedRow?.kind).toBe("line");

    const left = changedRow!.kind === "line" ? changedRow!.cells[0]! : null;
    const right = changedRow!.kind === "line" ? changedRow!.cells[1]! : null;
    expect(selectedSourceText(model, selectAllSource(model, position(model, left!, 0))!)).toBe(
      "@@ -1,2 +1,2 @@\nold-one\nold-two",
    );
    expect(selectedSourceText(model, selectAllSource(model, position(model, right!, 0))!)).toBe(
      "new-one\nnew-two",
    );
  });

  it("defaults split hunk-header select-all to the new pane", () => {
    const model = buildModel("unused", { files: [splitFile()], layout: "split" });
    const header = model.rows
      .filter((row) => row.kind === "line")
      .flatMap((row) => row.cells)
      .find((cell) => cell?.type === "header");
    expect(header).toBeDefined();

    expect(selectedSourceText(model, selectAllSource(model, position(model, header!, 0))!)).toBe(
      "new-one\nnew-two",
    );
  });

  it("falls back to the old pane for a deletion-only split hunk", () => {
    const model = buildModel("unused", { files: [deletedSplitFile()], layout: "split" });
    const header = model.rows
      .filter((row) => row.kind === "line")
      .flatMap((row) => row.cells)
      .find((cell) => cell?.type === "header");
    expect(header).toBeDefined();

    expect(selectedSourceText(model, selectAllSource(model, position(model, header!, 0))!)).toBe(
      "@@ -1,2 +1,0 @@\nold-one\nold-two",
    );
  });

  it("clamps selectionRectangles to visibleRowRange identically to filtering full rectangles", () => {
    const file: ParsedDiffFile = {
      path: "src/many.ts",
      isNew: false,
      isDeleted: false,
      additions: 12,
      deletions: 0,
      hunks: [
        {
          oldStart: 1,
          oldCount: 0,
          newStart: 1,
          newCount: 12,
          lines: [
            { type: "header", content: "@@ -1,0 +1,12 @@" },
            ...Array.from({ length: 12 }, (_, index) => ({
              type: "add" as const,
              content: `line-${index} wrapped content for selection clamping check`,
            })),
          ],
        },
      ],
    };
    const model = buildModel("unused", { files: [file], viewportWidth: 140, wrapLines: true });
    const allSelection = selectAllSource(model)!;
    const partialSelection: DiffSelection = {
      anchor: { fileIndex: 0, rowIndex: 10, cellIndex: 0, side: "new", sourceOffset: 12 },
      focus: { fileIndex: 0, rowIndex: 2, cellIndex: 0, side: "new", sourceOffset: 5 },
    };

    for (const selection of [allSelection, partialSelection]) {
      const full = selectionRectangles({ model, selection });
      for (const range of [
        { start: 0, end: model.rows.length },
        { start: 0, end: 4 },
        { start: 3, end: 8 },
        { start: 7, end: model.rows.length },
        { start: 5, end: 5 },
        { start: 100, end: 110 },
      ]) {
        const clamped = selectionRectangles({ model, selection, visibleRowRange: range });
        const visibleTopMin =
          range.start < range.end && range.start < model.rows.length
            ? model.rows[range.start]!.top
            : Number.POSITIVE_INFINITY;
        const lastVisible =
          range.start < range.end
            ? model.rows[Math.min(range.end, model.rows.length) - 1]
            : undefined;
        const visibleBottomMax = lastVisible
          ? lastVisible.top + lastVisible.height
          : Number.NEGATIVE_INFINITY;
        const filtered = full.filter(
          (rect) => rect.y >= visibleTopMin && rect.y + rect.height <= visibleBottomMax,
        );
        expect(clamped).toEqual(filtered);
      }
    }
  });

  it("clamps split-layout selectionRectangles to visibleRowRange identically to full rectangles", () => {
    const model = buildModel("unused", { files: [splitFile()], layout: "split", wrapLines: false });
    const lineRows = model.rows.filter(
      (row) => row.kind === "line" && row.cells.length === 2 && row.cells.every(Boolean),
    );
    const firstRight = lineRows[0]!.kind === "line" ? lineRows[0]!.cells[1]! : null;
    const secondRight = lineRows[1]!.kind === "line" ? lineRows[1]!.cells[1]! : null;
    const selection: DiffSelection = {
      anchor: position(model, firstRight!, 2),
      focus: position(model, secondRight!, 5),
    };
    const full = selectionRectangles({ model, selection });
    for (let rowIndex = 0; rowIndex < model.rows.length; rowIndex += 1) {
      const range = { start: rowIndex, end: rowIndex + 1 };
      const row = model.rows[rowIndex]!;
      const clamped = selectionRectangles({ model, selection, visibleRowRange: range });
      const filtered = full.filter(
        (rect) => rect.y >= row.top && rect.y + rect.height <= row.top + row.height,
      );
      expect(clamped).toEqual(filtered);
    }
  });
});

function buildModel(changedContent: string, overrides: Partial<BuildDiffDocumentModelInput> = {}) {
  const file: ParsedDiffFile = {
    path: "src/a.ts",
    isNew: false,
    isDeleted: false,
    additions: 2,
    deletions: 0,
    hunks: [
      {
        oldStart: 1,
        oldCount: 0,
        newStart: 1,
        newCount: 2,
        lines: [
          { type: "header", content: "@@ -1,0 +1,2 @@" },
          { type: "add", content: changedContent },
          { type: "add", content: "tail" },
        ],
      },
    ],
  };
  return buildDiffDocumentModel({
    files: [file],
    collapsedFilePaths: new Set(),
    layout: "unified",
    wrapLines: true,
    viewportWidth: 180,
    typography: { family: "monospace", size: 12, lineHeight: 18 },
    measureText: measurer,
    palette: {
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
      syntax: {},
    },
    labels: { binary: "Binary", tooLarge: "Too large" },
    ...overrides,
  });
}

function changedCell(model: ReturnType<typeof buildModel>): DiffCell {
  const cell = model.rows
    .filter((row) => row.kind === "line")
    .flatMap((row) => row.cells)
    .find((candidate) => candidate?.type === "add");
  if (!cell) throw new Error("Expected an added cell");
  return cell;
}

function position(
  model: ReturnType<typeof buildModel>,
  cell: DiffCell,
  cellOffset: number,
): DiffSelection["anchor"] {
  const row = model.rows.find(
    (candidate) => candidate.kind === "line" && candidate.cells.includes(cell),
  );
  if (!row || row.kind !== "line") throw new Error("Expected cell row");
  const cellIndex = row.cells.indexOf(cell);
  return {
    fileIndex: row.fileIndex,
    rowIndex: row.index,
    cellIndex,
    side: cell.reviewTarget?.side ?? (cellIndex === 0 ? "old" : "new"),
    sourceOffset: cellOffset,
  };
}

function singleAdditionFile(path: string, content: string): ParsedDiffFile {
  return {
    path,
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
        lines: [
          { type: "header", content: "@@ -1,0 +1,1 @@" },
          { type: "add", content },
        ],
      },
    ],
  };
}

function splitFile(): ParsedDiffFile {
  return {
    path: "src/split.ts",
    isNew: false,
    isDeleted: false,
    additions: 2,
    deletions: 2,
    hunks: [
      {
        oldStart: 1,
        oldCount: 2,
        newStart: 1,
        newCount: 2,
        lines: [
          { type: "header", content: "@@ -1,2 +1,2 @@" },
          { type: "remove", content: "old-one" },
          { type: "remove", content: "old-two" },
          { type: "add", content: "new-one" },
          { type: "add", content: "new-two" },
        ],
      },
    ],
  };
}

function deletedSplitFile(): ParsedDiffFile {
  return {
    path: "src/deleted.ts",
    isNew: false,
    isDeleted: true,
    additions: 0,
    deletions: 2,
    hunks: [
      {
        oldStart: 1,
        oldCount: 2,
        newStart: 1,
        newCount: 0,
        lines: [
          { type: "header", content: "@@ -1,2 +1,0 @@" },
          { type: "remove", content: "old-one" },
          { type: "remove", content: "old-two" },
        ],
      },
    ],
  };
}

function reviewActionsForFirstAddition(): NonNullable<
  BuildDiffDocumentModelInput["reviewActions"]
> {
  const target = {
    key: "src/a.ts:new:1",
    filePath: "src/a.ts",
    hunkHeader: "@@ -1,0 +1,2 @@",
    hunkIndex: 0,
    lineIndex: 1,
    oldLineNumber: null,
    newLineNumber: 1,
    side: "new" as const,
    lineNumber: 1,
    lineType: "add" as const,
    content: "review me",
  };
  return {
    commentsByTarget: new Map(),
    editor: { target, commentId: null, body: "" },
    onStartComment() {},
    onChangeEditorBody() {},
    onCancelEditor() {},
    onSaveEditor() {},
    onEditComment() {},
    onDeleteComment() {},
  };
}
