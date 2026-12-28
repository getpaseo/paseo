import { lineNumberGutterWidth } from "@/components/code-insets";
import { findClusterBreak } from "@marijn/find-cluster-break";
import type { ReviewableDiffTarget } from "@/utils/diff-layout";
import { compactHighlightTokens } from "@/utils/diff-rendering";
import { getInlineReviewThreadState, getSplitInlineReviewThreadState } from "@/review/geometry";
import {
  advancesFor,
  asciiChunkEnd,
  getUnshapedAsciiAdvanceCache,
  requiresShaping,
  type UnshapedAsciiAdvanceCache,
} from "./text-measurement";
import type {
  BuildDiffDocumentModelInput,
  DiffCell,
  DiffDocumentModel,
  DiffFileSection,
  DiffFragment,
  DiffGrapheme,
  DiffLineRow,
  DiffRow,
  DiffScrollAnchor,
  DiffSourceIdentity,
  DiffTokenRun,
  TextMeasurer,
} from "./types";

export const FILE_HEADER_HEIGHT = 30;
export const DIFF_BODY_BORDER_HEIGHT = 1;
const CODE_HORIZONTAL_PADDING = 16;
const EMPTY_TOKENS: DiffTokenRun[] = Object.freeze([]) as unknown as DiffTokenRun[];
const EMPTY_FRAGMENTS: DiffFragment[] = Object.freeze([]) as unknown as DiffFragment[];

interface ReusableModelIndex {
  model: DiffDocumentModel;
  filesBySource: Map<BuildDiffDocumentModelInput["files"][number], DiffFileSection>;
  measuredFiles: Set<DiffFileSection>;
}

interface ReusableFileRows {
  model: DiffDocumentModel;
  file: DiffFileSection;
}

interface FileRowsResult {
  bottom: number;
  maximumHorizontalOverflow: number;
}

export function buildDiffDocumentModel(input: BuildDiffDocumentModelInput): DiffDocumentModel {
  const rows: DiffRow[] = [];
  const files: DiffFileSection[] = [];
  const reusableModels = indexReusableModels(input.reuseFrom);
  const currentReviewGeometryKey = reviewGeometryKey(input.reviewActions);
  let documentTop = 0;

  for (const [fileIndex, file] of input.files.entries()) {
    const fileTop = documentTop;
    const isCollapsed = input.collapsedFilePaths.has(file.path);
    documentTop += FILE_HEADER_HEIGHT;
    const bodyTop = documentTop;
    const rowStart = rows.length;
    const gutterWidth = lineNumberGutterWidth(maximumLineNumber(file), input.typography.size);
    let maximumHorizontalOverflow = 0;

    const reusable = findReusableFileRows({
      indexes: reusableModels,
      buildInput: input,
      sourceFile: file,
      fileTop,
      bodyTop,
    });
    const reusableModel = reusable?.model;
    const reusableFile = reusable?.file;

    if (!isCollapsed) {
      const result =
        reusableModel && reusableFile
          ? appendReusableFileRows({
              rows,
              input,
              model: reusableModel,
              file: reusableFile,
              fileIndex,
              fileTop,
              bodyTop,
              reviewGeometryKey: currentReviewGeometryKey,
            })
          : appendNewFileRows({
              rows,
              input,
              file,
              fileIndex,
              fileTop,
              bodyTop,
              gutterWidth,
            });
      documentTop = result.bottom;
      maximumHorizontalOverflow = result.maximumHorizontalOverflow;
    }

    files.push({
      file,
      fileIndex,
      path: file.path,
      top: fileTop,
      headerHeight: FILE_HEADER_HEIGHT,
      bodyTop,
      bodyHeight: documentTop - bodyTop,
      bottom: documentTop,
      gutterWidth,
      contentWidth: input.wrapLines
        ? input.viewportWidth
        : input.viewportWidth + Math.max(0, maximumHorizontalOverflow),
      rowStart,
      rowEnd: rows.length,
      isCollapsed,
    });
  }

  return {
    files,
    rows,
    height: documentTop,
    lineHeight: input.typography.lineHeight,
    layout: input.layout,
    wrapLines: input.wrapLines,
    viewportWidth: input.viewportWidth,
    reviewGeometryKey: currentReviewGeometryKey,
  };
}

function appendReusableFileRows(candidate: {
  rows: DiffRow[];
  input: BuildDiffDocumentModelInput;
  model: DiffDocumentModel;
  file: DiffFileSection;
  fileIndex: number;
  fileTop: number;
  bodyTop: number;
  reviewGeometryKey: string;
}): FileRowsResult {
  const reusedRows = candidate.model.rows.slice(candidate.file.rowStart, candidate.file.rowEnd);
  const retainsRowGeometry =
    candidate.model.reviewGeometryKey === candidate.reviewGeometryKey &&
    candidate.file.top === candidate.fileTop &&
    candidate.file.fileIndex === candidate.fileIndex &&
    candidate.file.rowStart === candidate.rows.length;
  let top = candidate.bodyTop;
  for (const reusedRow of reusedRows) {
    let nextRow =
      retainsRowGeometry && reusedRow.top === top
        ? reusedRow
        : repositionReusedRow(reusedRow, candidate, top);
    if (
      nextRow.kind === "line" &&
      (intersectsMaterializationWindow(candidate.input, top, top + nextRow.height) ||
        containsMaterializationAnchor(candidate.input, candidate.file.path, nextRow.cells)) &&
      nextRow.cells.some((cell) => cell && cell.fragments.length === 0)
    ) {
      const cells = materializeCells(
        nextRow.cells,
        candidate.file.file,
        candidate.file.gutterWidth,
        candidate.input,
      );
      nextRow = {
        ...nextRow,
        cells,
        height: materializedRowHeight(
          cells,
          candidate.input.typography.lineHeight,
          nextRow.reviewHeight,
        ),
      };
    }
    candidate.rows.push(nextRow);
    top += nextRow.height;
  }
  return {
    bottom: top + DIFF_BODY_BORDER_HEIGHT,
    maximumHorizontalOverflow: Math.max(
      0,
      candidate.file.contentWidth - candidate.input.viewportWidth,
    ),
  };
}

function materializedRowHeight(
  cells: DiffLineRow["cells"],
  lineHeight: number,
  reviewHeight: number,
): number {
  let maxFragments = 1;
  const cell0 = cells[0];
  if (cell0 && cell0.fragments.length > maxFragments) {
    maxFragments = cell0.fragments.length;
  }
  if (cells.length === 2) {
    const cell1 = cells[1];
    if (cell1 && cell1.fragments.length > maxFragments) {
      maxFragments = cell1.fragments.length;
    }
  }
  return maxFragments * lineHeight + reviewHeight;
}

function repositionReusedRow(
  row: DiffRow,
  candidate: Pick<Parameters<typeof appendReusableFileRows>[0], "rows" | "input" | "fileIndex">,
  top: number,
): DiffRow {
  if (row.kind !== "line") {
    return { ...row, index: candidate.rows.length, fileIndex: candidate.fileIndex, top };
  }
  const reviewHeight = reviewHeightForCells(row.cells, candidate.input);
  return {
    ...row,
    index: candidate.rows.length,
    fileIndex: candidate.fileIndex,
    top,
    height: row.height - row.reviewHeight + reviewHeight,
    reviewHeight,
  };
}

function createDiffReviewTarget(
  keyPrefix: string,
  filePath: string,
  hunkHeader: string,
  hunkIndex: number,
  lineIndex: number,
  oldLineNumber: number | null,
  newLineNumber: number | null,
  side: "old" | "new",
  lineNumber: number,
  lineType: "add" | "remove" | "context",
  content: string,
): ReviewableDiffTarget {
  return {
    key: keyPrefix + lineNumber,
    filePath,
    hunkHeader,
    hunkIndex,
    lineIndex,
    oldLineNumber,
    newLineNumber,
    side,
    lineNumber,
    lineType,
    content,
  };
}

function createUnmaterializedCell(
  type: DiffCell["type"],
  content: string,
  lineNumber: number | null,
  estimatedWrapColumns: number,
  reviewTarget: ReviewableDiffTarget | null,
  hunkIndex: number,
  lineIndex: number,
  side: "old" | "new",
): DiffCell {
  return {
    type,
    content,
    lineNumber,
    tokens: EMPTY_TOKENS,
    fragments: EMPTY_FRAGMENTS,
    estimatedWrapColumns,
    reviewTarget,
    sourceIdentity: { hunkIndex, lineIndex, side },
  };
}

interface FileRowAppendContext {
  rows: DiffRow[];
  input: BuildDiffDocumentModelInput;
  file: BuildDiffDocumentModelInput["files"][number];
  filePath: string;
  fileIndex: number;
  gutterWidth: number;
  wrapLines: boolean;
  lineHeight: number;
  singleColumns: number;
  splitColumns: number;
  hasReviewActivity: boolean;
  anchorIdentity: DiffSourceIdentity | null;
  hasWindow: boolean;
  windowTop: number;
  windowBottom: number;
}

function splitReviewHeight(
  leftCell: DiffCell | null,
  rightCell: DiffCell | null,
  ctx: FileRowAppendContext,
): number {
  if (!ctx.hasReviewActivity) return 0;
  const leftTarget = leftCell?.reviewTarget;
  const rightTarget = rightCell?.reviewTarget;
  if (!leftTarget && !rightTarget) return 0;
  return (
    getSplitInlineReviewThreadState({
      left: leftTarget,
      right: rightTarget,
      reviewActions: ctx.input.reviewActions,
    })?.height ?? 0
  );
}

function estimateSplitLineCount(
  leftCell: DiffCell | null,
  rightCell: DiffCell | null,
  ctx: FileRowAppendContext,
): number {
  if (!ctx.wrapLines) return 1;
  let estimatedLines = 1;
  if (leftCell) {
    const lines = Math.ceil(estimatedDisplayOffset(leftCell.content) / ctx.splitColumns);
    if (lines > estimatedLines) estimatedLines = lines;
  }
  if (rightCell) {
    const lines = Math.ceil(estimatedDisplayOffset(rightCell.content) / ctx.splitColumns);
    if (lines > estimatedLines) estimatedLines = lines;
  }
  return estimatedLines;
}

function matchesAnchor(cell: DiffCell | null, anchorIdentity: DiffSourceIdentity | null): boolean {
  return (
    anchorIdentity !== null &&
    cell !== null &&
    sameSourceIdentity(cell.sourceIdentity, anchorIdentity)
  );
}

function pushSingleCellRow(ctx: FileRowAppendContext, cell: DiffCell, top: number): number {
  const reviewHeight =
    ctx.hasReviewActivity && cell.reviewTarget
      ? (getInlineReviewThreadState({
          reviewTarget: cell.reviewTarget,
          reviewActions: ctx.input.reviewActions,
        })?.height ?? 0)
      : 0;
  const estimatedLines = ctx.wrapLines
    ? Math.max(1, Math.ceil(estimatedDisplayOffset(cell.content) / ctx.singleColumns))
    : 1;
  const estimatedHeight = ctx.lineHeight * estimatedLines + reviewHeight;

  const shouldMaterialize =
    !ctx.hasWindow ||
    (top < ctx.windowBottom && top + estimatedHeight > ctx.windowTop) ||
    matchesAnchor(cell, ctx.anchorIdentity);

  let cells: [DiffCell] = [cell];
  let height = estimatedHeight;
  if (shouldMaterialize) {
    cells = materializeCells(cells, ctx.file, ctx.gutterWidth, ctx.input) as [DiffCell];
    height = materializedRowHeight(cells, ctx.lineHeight, reviewHeight);
  }

  ctx.rows.push({
    kind: "line",
    index: ctx.rows.length,
    fileIndex: ctx.fileIndex,
    path: ctx.filePath,
    top,
    height,
    cells,
    reviewHeight,
  });
  return top + height;
}

function pushSplitPairRow(
  ctx: FileRowAppendContext,
  leftCell: DiffCell | null,
  rightCell: DiffCell | null,
  top: number,
): number {
  const reviewHeight = splitReviewHeight(leftCell, rightCell, ctx);
  const estimatedLines = estimateSplitLineCount(leftCell, rightCell, ctx);
  const estimatedHeight = ctx.lineHeight * estimatedLines + reviewHeight;

  const shouldMaterialize =
    !ctx.hasWindow ||
    (top < ctx.windowBottom && top + estimatedHeight > ctx.windowTop) ||
    matchesAnchor(leftCell, ctx.anchorIdentity) ||
    matchesAnchor(rightCell, ctx.anchorIdentity);

  let cells: [DiffCell | null, DiffCell | null] = [leftCell, rightCell];
  let height = estimatedHeight;
  if (shouldMaterialize) {
    cells = materializeCells(cells, ctx.file, ctx.gutterWidth, ctx.input) as [
      DiffCell | null,
      DiffCell | null,
    ];
    height = materializedRowHeight(cells, ctx.lineHeight, reviewHeight);
  }

  ctx.rows.push({
    kind: "line",
    index: ctx.rows.length,
    fileIndex: ctx.fileIndex,
    path: ctx.filePath,
    top,
    height,
    cells,
    reviewHeight,
  });
  return top + height;
}

function findHunkHeader(hunk: BuildDiffDocumentModelInput["files"][number]["hunks"][number]): {
  content: string;
  lineIndex: number;
} {
  const hunkLines = hunk.lines;
  for (let i = 0; i < hunkLines.length; i += 1) {
    const line = hunkLines[i]!;
    if (line.type === "header") {
      return { content: line.content, lineIndex: i };
    }
  }
  return { content: "@@", lineIndex: 0 };
}

function appendSplitFileRows(ctx: FileRowAppendContext, startTop: number): number {
  let top = startTop;
  const hunks = ctx.file.hunks;
  const filePath = ctx.filePath;
  const oldKeyPrefix = `${filePath}:old:`;
  const newKeyPrefix = `${filePath}:new:`;
  const splitColumns = ctx.splitColumns;
  const pendingRemovals: DiffCell[] = [];
  const pendingAdditions: DiffCell[] = [];

  const flushPendingRows = () => {
    const removalCount = pendingRemovals.length;
    const additionCount = pendingAdditions.length;
    if (removalCount === 0 && additionCount === 0) return;
    const pairCount = removalCount > additionCount ? removalCount : additionCount;
    for (let i = 0; i < pairCount; i += 1) {
      top = pushSplitPairRow(
        ctx,
        i < removalCount ? pendingRemovals[i]! : null,
        i < additionCount ? pendingAdditions[i]! : null,
        top,
      );
    }
    pendingRemovals.length = 0;
    pendingAdditions.length = 0;
  };

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]!;
    const hunkLines = hunk.lines;
    const header = findHunkHeader(hunk);
    const hunkHeader = header.content;

    top = pushSingleCellRow(
      ctx,
      createUnmaterializedCell(
        "header",
        hunkHeader,
        null,
        ctx.singleColumns,
        null,
        hunkIndex,
        header.lineIndex,
        "new",
      ),
      top,
    );

    let oldLineNo = hunk.oldStart;
    let newLineNo = hunk.newStart;

    for (let lineIndex = 0; lineIndex < hunkLines.length; lineIndex += 1) {
      const line = hunkLines[lineIndex]!;
      const type = line.type;

      if (type === "header") continue;

      if (type === "remove") {
        const oldLineNumber = oldLineNo;
        oldLineNo += 1;
        pendingRemovals.push(
          createUnmaterializedCell(
            "remove",
            line.content,
            oldLineNumber,
            splitColumns,
            createDiffReviewTarget(
              oldKeyPrefix,
              filePath,
              hunkHeader,
              hunkIndex,
              lineIndex,
              oldLineNumber,
              null,
              "old",
              oldLineNumber,
              "remove",
              line.content,
            ),
            hunkIndex,
            lineIndex,
            "old",
          ),
        );
        continue;
      }

      if (type === "add") {
        const newLineNumber = newLineNo;
        newLineNo += 1;
        pendingAdditions.push(
          createUnmaterializedCell(
            "add",
            line.content,
            newLineNumber,
            splitColumns,
            createDiffReviewTarget(
              newKeyPrefix,
              filePath,
              hunkHeader,
              hunkIndex,
              lineIndex,
              null,
              newLineNumber,
              "new",
              newLineNumber,
              "add",
              line.content,
            ),
            hunkIndex,
            lineIndex,
            "new",
          ),
        );
        continue;
      }

      flushPendingRows();

      if (type === "context") {
        const oldLineNumber = oldLineNo;
        const newLineNumber = newLineNo;
        oldLineNo += 1;
        newLineNo += 1;
        top = pushSplitPairRow(
          ctx,
          createUnmaterializedCell(
            "context",
            line.content,
            oldLineNumber,
            splitColumns,
            createDiffReviewTarget(
              oldKeyPrefix,
              filePath,
              hunkHeader,
              hunkIndex,
              lineIndex,
              oldLineNumber,
              newLineNumber,
              "old",
              oldLineNumber,
              "context",
              line.content,
            ),
            hunkIndex,
            lineIndex,
            "old",
          ),
          createUnmaterializedCell(
            "context",
            line.content,
            newLineNumber,
            splitColumns,
            createDiffReviewTarget(
              newKeyPrefix,
              filePath,
              hunkHeader,
              hunkIndex,
              lineIndex,
              oldLineNumber,
              newLineNumber,
              "new",
              newLineNumber,
              "context",
              line.content,
            ),
            hunkIndex,
            lineIndex,
            "new",
          ),
          top,
        );
      }
    }

    flushPendingRows();
  }

  return top;
}

function appendUnifiedFileRows(ctx: FileRowAppendContext, startTop: number): number {
  let top = startTop;
  const hunks = ctx.file.hunks;
  const filePath = ctx.filePath;
  const oldKeyPrefix = `${filePath}:old:`;
  const newKeyPrefix = `${filePath}:new:`;
  const singleColumns = ctx.singleColumns;

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]!;
    const hunkLines = hunk.lines;
    const hunkHeader = findHunkHeader(hunk).content;
    let oldLineNo = hunk.oldStart;
    let newLineNo = hunk.newStart;

    for (let lineIndex = 0; lineIndex < hunkLines.length; lineIndex += 1) {
      const line = hunkLines[lineIndex]!;
      const type = line.type;
      let lineNumber: number | null = null;
      let side: "old" | "new" = "new";
      let reviewTarget: ReviewableDiffTarget | null = null;

      if (type === "remove") {
        const oldLineNumber = oldLineNo;
        oldLineNo += 1;
        lineNumber = oldLineNumber;
        side = "old";
        reviewTarget = createDiffReviewTarget(
          oldKeyPrefix,
          filePath,
          hunkHeader,
          hunkIndex,
          lineIndex,
          oldLineNumber,
          null,
          "old",
          oldLineNumber,
          "remove",
          line.content,
        );
      } else if (type === "add") {
        const newLineNumber = newLineNo;
        newLineNo += 1;
        lineNumber = newLineNumber;
        reviewTarget = createDiffReviewTarget(
          newKeyPrefix,
          filePath,
          hunkHeader,
          hunkIndex,
          lineIndex,
          null,
          newLineNumber,
          "new",
          newLineNumber,
          "add",
          line.content,
        );
      } else if (type === "context") {
        const oldLineNumber = oldLineNo;
        const newLineNumber = newLineNo;
        oldLineNo += 1;
        newLineNo += 1;
        lineNumber = newLineNumber;
        reviewTarget = createDiffReviewTarget(
          newKeyPrefix,
          filePath,
          hunkHeader,
          hunkIndex,
          lineIndex,
          oldLineNumber,
          newLineNumber,
          "new",
          newLineNumber,
          "context",
          line.content,
        );
      }

      top = pushSingleCellRow(
        ctx,
        createUnmaterializedCell(
          type,
          line.content,
          lineNumber,
          singleColumns,
          reviewTarget,
          hunkIndex,
          lineIndex,
          side,
        ),
        top,
      );
    }
  }

  return top;
}

function measureFileHorizontalOverflow(
  rows: readonly DiffRow[],
  startRowIndex: number,
  viewportWidth: number,
  gutterWidth: number,
  measureText: TextMeasurer,
): number {
  let maximumHorizontalOverflow = 0;
  const gutterPlusPadding = gutterWidth + CODE_HORIZONTAL_PADDING;
  for (let r = startRowIndex; r < rows.length; r += 1) {
    const row = rows[r] as DiffLineRow;
    const cells = row.cells;
    const columnWidth = viewportWidth / cells.length;
    for (let c = 0; c < cells.length; c += 1) {
      const cell = cells[c];
      if (!cell) continue;
      const width =
        cell.fragments.length > 0
          ? measureCellWidth(cell)
          : measureText.measure(displayLineText(cell.content));
      const overflow = gutterPlusPadding + width - columnWidth;
      if (overflow > maximumHorizontalOverflow) {
        maximumHorizontalOverflow = overflow;
      }
    }
  }
  return maximumHorizontalOverflow;
}

function appendNewFileRows(candidate: {
  rows: DiffRow[];
  input: BuildDiffDocumentModelInput;
  file: BuildDiffDocumentModelInput["files"][number];
  fileIndex: number;
  fileTop: number;
  bodyTop: number;
  gutterWidth: number;
}): FileRowsResult {
  const { rows, input, file, fileIndex, gutterWidth } = candidate;
  const filePath = file.path;

  if (file.status === "binary" || file.status === "too_large") {
    const height = input.typography.lineHeight + 24;
    rows.push({
      kind: "status",
      index: rows.length,
      fileIndex,
      path: filePath,
      top: candidate.bodyTop,
      height,
      label: file.status === "binary" ? input.labels.binary : input.labels.tooLarge,
    });
    return {
      bottom: candidate.bodyTop + height + DIFF_BODY_BORDER_HEIGHT,
      maximumHorizontalOverflow: 0,
    };
  }

  const wrapLines = input.wrapLines;
  const viewportWidth = input.viewportWidth;
  const characterWidth = wrapLines ? input.measureText.measure("M") : 0;
  const singleColumns = wrapLines
    ? Math.max(
        1,
        Math.floor((viewportWidth - gutterWidth - CODE_HORIZONTAL_PADDING) / characterWidth),
      )
    : Infinity;
  const splitColumns = wrapLines
    ? Math.max(
        1,
        Math.floor((viewportWidth / 2 - gutterWidth - CODE_HORIZONTAL_PADDING) / characterWidth),
      )
    : Infinity;

  const reviewActions = input.reviewActions;
  const anchor = input.materializationAnchor;
  const materializationWindow = input.materializationWindow;
  const ctx: FileRowAppendContext = {
    rows,
    input,
    file,
    filePath,
    fileIndex,
    gutterWidth,
    wrapLines,
    lineHeight: input.typography.lineHeight,
    singleColumns,
    splitColumns,
    hasReviewActivity: Boolean(
      reviewActions && (reviewActions.commentsByTarget.size > 0 || reviewActions.editor !== null),
    ),
    anchorIdentity:
      anchor && anchor.kind === "text" && anchor.path === filePath ? anchor.sourceIdentity : null,
    hasWindow: materializationWindow !== undefined,
    windowTop: materializationWindow ? materializationWindow.top : 0,
    windowBottom: materializationWindow
      ? materializationWindow.top + materializationWindow.height
      : 0,
  };

  const startRowIndex = rows.length;
  const top =
    input.layout === "split"
      ? appendSplitFileRows(ctx, candidate.bodyTop)
      : appendUnifiedFileRows(ctx, candidate.bodyTop);

  const bottom = top + DIFF_BODY_BORDER_HEIGHT;
  const maximumHorizontalOverflow =
    !wrapLines && intersectsMaterializationWindow(input, candidate.fileTop, bottom)
      ? measureFileHorizontalOverflow(
          rows,
          startRowIndex,
          viewportWidth,
          gutterWidth,
          input.measureText,
        )
      : 0;

  return { bottom, maximumHorizontalOverflow };
}

function materializeCells(
  cells: DiffLineRow["cells"],
  file: BuildDiffDocumentModelInput["files"][number],
  gutterWidth: number,
  input: BuildDiffDocumentModelInput,
): DiffLineRow["cells"] {
  const availableWidth = Math.max(
    input.measureText.measure("M"),
    input.viewportWidth / cells.length - gutterWidth - CODE_HORIZONTAL_PADDING,
  );
  if (cells.length === 1) {
    const cell0 = cells[0];
    if (cell0.fragments.length > 0) return cells;
    return [materializeSingleCell(cell0, file, availableWidth, input)];
  }
  const cell0 = cells[0];
  const cell1 = cells[1];
  const next0 =
    cell0 && cell0.fragments.length === 0
      ? materializeSingleCell(cell0, file, availableWidth, input)
      : cell0;
  const next1 =
    cell1 && cell1.fragments.length === 0
      ? materializeSingleCell(cell1, file, availableWidth, input)
      : cell1;
  return [next0, next1];
}

function materializeSingleCell(
  cell: DiffCell,
  file: BuildDiffDocumentModelInput["files"][number],
  availableWidth: number,
  input: BuildDiffDocumentModelInput,
): DiffCell {
  const tokenText =
    cell.type === "header"
      ? []
      : compactHighlightTokens(
          file.hunks[cell.sourceIdentity.hunkIndex]!.lines[cell.sourceIdentity.lineIndex]!.tokens ??
            [],
        );
  return measureCell(cell, tokenText, availableWidth, input);
}

function displayLineText(text: string): string {
  if (!text.includes("\t")) return text;
  const segments = segmentGraphemes(text);
  let result = "";
  for (let i = 0; i < segments.length; i += 1) {
    result += segments[i]!.text;
  }
  return result;
}

export function reviewGeometryKey(
  reviewActions: BuildDiffDocumentModelInput["reviewActions"],
): string {
  if (!reviewActions) return "";
  const comments = [...reviewActions.commentsByTarget.entries()]
    .map(([target, targetComments]) => [target, targetComments.map((comment) => comment.id).sort()])
    .sort(([left], [right]) => String(left).localeCompare(String(right)));
  const editor = reviewActions.editor
    ? [reviewActions.editor.target.key, reviewActions.editor.commentId]
    : null;
  return JSON.stringify([comments, editor]);
}

export function expandedBodyBorderTop(file: DiffFileSection): number | null {
  "worklet";
  return file.isCollapsed ? null : file.bottom - DIFF_BODY_BORDER_HEIGHT;
}

export function retainReusableModels(
  previous: readonly DiffDocumentModel[] | undefined,
  next: DiffDocumentModel,
): DiffDocumentModel[] {
  const sources = new Set(next.files.map((file) => file.file));
  const compatible = previous?.filter((model) =>
    model.files.every((file) => sources.has(file.file)),
  );
  const fullest = [...(compatible ?? []), next].reduce((best, candidate) =>
    measuredFileCount(candidate) > measuredFileCount(best) ? candidate : best,
  );
  return fullest === next ? [next] : [fullest, next];
}

// Use the same tab expansion and column count for estimated heights and anchors.
function estimatedDisplayOffset(text: string): number {
  let tabIndex = text.indexOf("\t");
  if (tabIndex === -1) return text.length;
  let tabs = 0;
  while (tabIndex !== -1) {
    tabs += 1;
    tabIndex = text.indexOf("\t", tabIndex + 1);
  }
  return text.length + tabs * 3;
}

function estimatedVisualLine(cell: DiffCell, sourceOffset: number): number {
  return Math.floor(
    estimatedDisplayOffset(cell.content.slice(0, sourceOffset)) /
      (cell.estimatedWrapColumns ?? Infinity),
  );
}

function estimatedFragment(cell: DiffCell, visualIndex: number, lineHeight: number) {
  const columns = cell.estimatedWrapColumns ?? Infinity;
  const lastIndex = Math.max(0, Math.ceil(estimatedDisplayOffset(cell.content) / columns) - 1);
  const index = Math.min(visualIndex, lastIndex);
  const displayOffset = index === 0 ? 0 : index * columns;
  let start = Math.min(displayOffset, cell.content.length);
  if (cell.content.includes("\t")) {
    let offset = 0;
    start = 0;
    while (start < cell.content.length && offset < displayOffset) {
      offset += cell.content[start] === "\t" ? 4 : 1;
      start += 1;
    }
  }
  return { start, top: index * lineHeight };
}

// A resize can move the anchor outside the old window. Measure that row in the
// same pass: estimated columns cannot identify exact shaped-text fragments.
function containsMaterializationAnchor(
  input: BuildDiffDocumentModelInput,
  path: string,
  cells: DiffLineRow["cells"],
): boolean {
  const anchor = input.materializationAnchor;
  return (
    anchor?.kind === "text" &&
    anchor.path === path &&
    cells.some((cell) => cell && sameSourceIdentity(cell.sourceIdentity, anchor.sourceIdentity))
  );
}

function intersectsMaterializationWindow(
  input: BuildDiffDocumentModelInput,
  fileTop: number,
  fileBottom: number,
): boolean {
  const window = input.materializationWindow;
  if (!window) return true;
  return fileTop < window.top + window.height && fileBottom > window.top;
}

function hasMeasuredFileRows(model: DiffDocumentModel, file: DiffFileSection): boolean {
  if (file.isCollapsed) return false;
  return model.rows.slice(file.rowStart, file.rowEnd).some((row) => {
    if (row.kind !== "line") return true;
    return row.cells.some((cell) => cell && cell.fragments.length > 0);
  });
}

function indexReusableModels(
  models: readonly DiffDocumentModel[] | undefined,
): ReusableModelIndex[] {
  // The latest model includes text prepared by later scroll windows.
  return (models ?? []).toReversed().map((model) => {
    const filesBySource = new Map<BuildDiffDocumentModelInput["files"][number], DiffFileSection>();
    const measuredFiles = new Set<DiffFileSection>();
    for (const file of model.files) {
      filesBySource.set(file.file, file);
      if (hasMeasuredFileRows(model, file)) measuredFiles.add(file);
    }
    return { model, filesBySource, measuredFiles };
  });
}

function findReusableFileRows(candidate: {
  indexes: readonly ReusableModelIndex[];
  buildInput: BuildDiffDocumentModelInput;
  sourceFile: BuildDiffDocumentModelInput["files"][number];
  fileTop: number;
  bodyTop: number;
}): ReusableFileRows | null {
  for (const index of candidate.indexes) {
    const file = index.filesBySource.get(candidate.sourceFile);
    if (
      file &&
      canReuseFileRows({
        buildInput: candidate.buildInput,
        file,
        isMeasured: index.measuredFiles.has(file),
        fileTop: candidate.fileTop,
        bodyTop: candidate.bodyTop,
      })
    ) {
      return { model: index.model, file };
    }
  }
  return null;
}

function canReuseFileRows(candidate: {
  buildInput: BuildDiffDocumentModelInput;
  file: DiffFileSection;
  isMeasured: boolean;
  fileTop: number;
  bodyTop: number;
}): boolean {
  if (candidate.file.isCollapsed) return false;
  if (candidate.isMeasured) return true;
  return !intersectsMaterializationWindow(
    candidate.buildInput,
    candidate.fileTop,
    candidate.bodyTop + candidate.file.bodyHeight,
  );
}

function measuredFileCount(model: DiffDocumentModel): number {
  return model.files.filter((file) => hasMeasuredFileRows(model, file)).length;
}

function measureCell(
  source: DiffCell,
  tokenText: readonly { text: string; style?: string | null }[],
  availableWidth: number,
  input: BuildDiffDocumentModelInput,
): DiffCell {
  const fragments = measureFragments({
    text: source.content,
    availableWidth,
    wrapLines: input.wrapLines,
    lineHeight: input.typography.lineHeight,
    measureText: input.measureText,
  });
  return {
    type: source.type,
    content: source.content,
    lineNumber: source.lineNumber,
    tokens: tokenRuns(tokenText, input.palette),
    fragments,
    reviewTarget: source.reviewTarget,
    sourceIdentity: source.sourceIdentity,
  };
}

function tokenRuns(
  tokenText: readonly { text: string; style?: string | null }[],
  palette: BuildDiffDocumentModelInput["palette"],
): DiffTokenRun[] {
  const len = tokenText.length;
  if (len === 0) return EMPTY_TOKENS;
  const runs: DiffTokenRun[] = [];
  let offset = 0;
  for (let i = 0; i < len; i += 1) {
    const token = tokenText[i]!;
    const end = offset + token.text.length;
    const color = token.style
      ? (palette.syntax[token.style] ?? palette.foreground)
      : palette.foreground;
    runs.push({ start: offset, end, color });
    offset = end;
  }
  return runs;
}

export function measureFragments(input: {
  text: string;
  availableWidth: number;
  wrapLines: boolean;
  lineHeight: number;
  measureText: TextMeasurer;
}): DiffFragment[] {
  const text = input.text;
  if (text.length === 0) {
    return [
      {
        start: 0,
        end: 0,
        text: "",
        width: 0,
        top: 0,
        baseline: input.lineHeight * 0.78,
        graphemes: [],
      },
    ];
  }

  const shaped = requiresShaping(text);
  const measureText = input.measureText;

  if (!shaped && !measureText.measureAdvances && !measureText.measureWidth) {
    return measureAsciiAdditiveFragments(input);
  }

  if (input.wrapLines && !shaped && measureText.measureAdvances && measureText.measureWidth) {
    return measureAsciiAdvancesWrappedFragments(
      text,
      input.availableWidth,
      input.lineHeight,
      measureText,
    );
  }

  const hasTab = text.includes("\t");

  if (!input.wrapLines && !shaped && !hasTab) {
    return measureAsciiAdvancesSingleFragment(text, input.lineHeight, measureText);
  }

  const displayGraphemes: string[] = [];
  const graphemes = segmentGraphemes(text, displayGraphemes);

  if (!input.wrapLines) {
    return [
      createFragment(
        graphemes,
        displayGraphemes,
        0,
        graphemes.length,
        0,
        input.lineHeight,
        measureText,
        text,
        hasTab,
      ),
    ];
  }

  return measureWrappedFragments({
    text,
    graphemes,
    displayGraphemes,
    availableWidth: input.availableWidth,
    lineHeight: input.lineHeight,
    measureText,
    shaped,
    hasTab,
  });
}

function sliceDisplayGraphemes(
  displayGraphemes: readonly string[],
  start: number,
  end: number,
): readonly string[] {
  return start === 0 && end === displayGraphemes.length
    ? displayGraphemes
    : displayGraphemes.slice(start, end);
}

function measureWrappedFragments(input: {
  text: string;
  graphemes: DiffGrapheme[];
  displayGraphemes: readonly string[];
  availableWidth: number;
  lineHeight: number;
  measureText: TextMeasurer;
  shaped: boolean;
  hasTab: boolean;
}): DiffFragment[] {
  const { graphemes, displayGraphemes, availableWidth, lineHeight, measureText, shaped, hasTab } =
    input;
  const fragments: DiffFragment[] = [];
  const hasMeasureWidth = typeof measureText.measureWidth === "function";
  const measureSliceWidth = (slice: readonly string[]): number =>
    hasMeasureWidth
      ? measureText.measureWidth!(slice)
      : (advancesFor(measureText)(slice).at(-1) ?? 0);
  let graphemeIndex = 0;
  while (graphemeIndex < graphemes.length) {
    let low = graphemeIndex + 1;
    // Preserve the search order for short shaped runs, whose widths can shrink
    // when another character joins them. Start long searches near the viewport
    // boundary so each wrap does not measure the entire remaining line.
    let high = Math.min(graphemes.length, graphemeIndex + 64);
    let fitting = low;
    if (!shaped || high < graphemes.length) {
      while (
        measureSliceWidth(sliceDisplayGraphemes(displayGraphemes, graphemeIndex, high)) <=
        availableWidth
      ) {
        fitting = high;
        low = high + 1;
        if (high === graphemes.length) break;
        high = Math.min(graphemes.length, graphemeIndex + (high - graphemeIndex) * 2);
      }
    }
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const width = measureSliceWidth(
        sliceDisplayGraphemes(displayGraphemes, graphemeIndex, middle),
      );
      if (width <= availableWidth || middle === graphemeIndex + 1) {
        fitting = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    fragments.push(
      createFragment(
        graphemes,
        displayGraphemes,
        graphemeIndex,
        fitting,
        fragments.length,
        lineHeight,
        measureText,
        input.text,
        hasTab,
      ),
    );
    graphemeIndex = fitting;
  }
  return fragments;
}

const TAB_SIZE = 4;
const TAB_SPACES = ["", " ", "  ", "   ", "    "] as const;
const ASCII_CHARS: readonly string[] = Array.from({ length: 128 }, (_, code) =>
  String.fromCharCode(code),
);

interface AdditiveWidthCache {
  ascii: Float64Array;
  tabs: Float64Array;
}

const additiveWidthCaches = new WeakMap<TextMeasurer, AdditiveWidthCache>();

function getAdditiveWidthCache(measureText: TextMeasurer): AdditiveWidthCache {
  let cache = additiveWidthCaches.get(measureText);
  if (!cache) {
    const ascii = new Float64Array(128);
    ascii.fill(Number.NaN);
    const tabs = new Float64Array(TAB_SIZE + 1);
    tabs.fill(Number.NaN);
    cache = { ascii, tabs };
    additiveWidthCaches.set(measureText, cache);
  }
  return cache;
}

function measureAsciiCharWidth(
  cache: AdditiveWidthCache,
  measureText: TextMeasurer,
  code: number,
): number {
  let width = cache.ascii[code]!;
  if (Number.isNaN(width)) {
    width = measureText.measure(ASCII_CHARS[code]!);
    cache.ascii[code] = width;
  }
  return width;
}

function measureTabWidth(
  cache: AdditiveWidthCache,
  measureText: TextMeasurer,
  spaces: number,
): number {
  let width = cache.tabs[spaces]!;
  if (Number.isNaN(width)) {
    width = measureText.measure(TAB_SPACES[spaces]!);
    cache.tabs[spaces] = width;
  }
  return width;
}

function measureAsciiAdditiveFragments(input: {
  text: string;
  availableWidth: number;
  wrapLines: boolean;
  lineHeight: number;
  measureText: TextMeasurer;
}): DiffFragment[] {
  const { text, availableWidth, wrapLines, lineHeight, measureText } = input;
  const len = text.length;
  const cache = getAdditiveWidthCache(measureText);
  const hasTab = text.includes("\t");

  if (!wrapLines) {
    const graphemes: DiffGrapheme[] = [];
    let width = 0;
    let column = 0;
    let displayText = "";
    for (let i = 0; i < len; i += 1) {
      const code = text.charCodeAt(i);
      let charText: string;
      let charWidth: number;
      if (code === 0x09) {
        const spaces = TAB_SIZE - (column % TAB_SIZE);
        charText = TAB_SPACES[spaces]!;
        charWidth = measureTabWidth(cache, measureText, spaces);
        column += spaces;
      } else {
        charText = ASCII_CHARS[code]!;
        charWidth = measureAsciiCharWidth(cache, measureText, code);
        column += 1;
      }
      const nextWidth = width + charWidth;
      graphemes.push({
        start: i,
        end: i + 1,
        text: charText,
        width: nextWidth - width,
      });
      width = nextWidth;
      if (hasTab) displayText += charText;
    }
    return [
      {
        start: 0,
        end: len,
        text: hasTab ? displayText : text,
        width,
        top: 0,
        baseline: lineHeight * 0.78,
        graphemes,
      },
    ];
  }

  const fragments: DiffFragment[] = [];
  let currentGraphemes: DiffGrapheme[] = [];
  let fragmentStart = 0;
  let fragmentWidth = 0;
  let fragmentText = "";
  let column = 0;

  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    let charText: string;
    let charWidth: number;
    if (code === 0x09) {
      const spaces = TAB_SIZE - (column % TAB_SIZE);
      charText = TAB_SPACES[spaces]!;
      charWidth = measureTabWidth(cache, measureText, spaces);
      column += spaces;
    } else {
      charText = ASCII_CHARS[code]!;
      charWidth = measureAsciiCharWidth(cache, measureText, code);
      column += 1;
    }

    if (currentGraphemes.length > 0 && fragmentWidth + charWidth > availableWidth) {
      const top = fragments.length * lineHeight;
      fragments.push({
        start: fragmentStart,
        end: i,
        text: hasTab ? fragmentText : text.slice(fragmentStart, i),
        width: fragmentWidth,
        top,
        baseline: top + lineHeight * 0.78,
        graphemes: currentGraphemes,
      });
      currentGraphemes = [];
      fragmentStart = i;
      fragmentWidth = 0;
      fragmentText = "";
    }

    const nextWidth = fragmentWidth + charWidth;
    currentGraphemes.push({
      start: i,
      end: i + 1,
      text: charText,
      width: nextWidth - fragmentWidth,
    });
    fragmentWidth = nextWidth;
    if (hasTab) fragmentText += charText;
  }

  if (currentGraphemes.length > 0) {
    const top = fragments.length * lineHeight;
    fragments.push({
      start: fragmentStart,
      end: len,
      text: hasTab ? fragmentText : text.slice(fragmentStart, len),
      width: fragmentWidth,
      top,
      baseline: top + lineHeight * 0.78,
      graphemes: currentGraphemes,
    });
  }

  return fragments;
}

function measureAsciiAdvancesSingleFragment(
  text: string,
  lineHeight: number,
  measureText: TextMeasurer,
): DiffFragment[] {
  const len = text.length;
  const displayGraphemes: string[] = [];
  for (let i = 0; i < len; i += 1) {
    displayGraphemes.push(ASCII_CHARS[text.charCodeAt(i)]!);
  }
  const advances = advancesFor(measureText)(displayGraphemes);
  const graphemes: DiffGrapheme[] = [];
  let prev = 0;
  for (let i = 0; i < len; i += 1) {
    const advance = advances[i] ?? 0;
    graphemes.push({
      start: i,
      end: i + 1,
      text: displayGraphemes[i]!,
      width: advance - prev,
    });
    prev = advance;
  }
  return [
    {
      start: 0,
      end: len,
      text,
      width: advances.at(-1) ?? 0,
      top: 0,
      baseline: lineHeight * 0.78,
      graphemes,
    },
  ];
}

function measureCachedTabWidth(
  asciiCache: UnshapedAsciiAdvanceCache,
  charText: string,
  spaces: number,
): number {
  if (spaces === 1) {
    let width = asciiCache.ascii[0x20]!;
    if (width !== width) {
      width = asciiCache.measure(charText);
      asciiCache.ascii[0x20] = width;
    }
    return width;
  }
  let cached = asciiCache.fallbackWidths.get(charText);
  if (cached === undefined) {
    cached = asciiCache.measure(charText);
    asciiCache.fallbackWidths.set(charText, cached);
  }
  return cached;
}

function measureAsciiCachedWrappedFragments(
  text: string,
  availableWidth: number,
  lineHeight: number,
  hasTab: boolean,
  asciiCache: UnshapedAsciiAdvanceCache,
): DiffFragment[] {
  const len = text.length;
  const { ascii, measure } = asciiCache;
  const fragments: DiffFragment[] = [];
  let currentGraphemes: DiffGrapheme[] = [];
  let fragmentStart = 0;
  let fragmentWidth = 0;
  let fragmentText = "";
  let column = 0;
  let base = 0;
  let chunkAdvance = 0;
  let prevAdvance = 0;
  let chunkEndIndex = 0;

  for (let i = 0; i < len; i += 1) {
    if (i === chunkEndIndex) {
      if (i > 0) base = prevAdvance;
      chunkAdvance = 0;
      chunkEndIndex = asciiChunkEnd(text, i);
    }

    const code = text.charCodeAt(i);
    let charText: string;
    let rawWidth: number;
    if (hasTab && code === 0x09) {
      const spaces = TAB_SIZE - (column % TAB_SIZE);
      charText = TAB_SPACES[spaces]!;
      column += spaces;
      rawWidth = measureCachedTabWidth(asciiCache, charText, spaces);
    } else {
      charText = ASCII_CHARS[code]!;
      rawWidth = ascii[code]!;
      if (rawWidth !== rawWidth) {
        rawWidth = measure(charText);
        ascii[code] = rawWidth;
      }
      column += 1;
    }

    chunkAdvance += rawWidth;
    const advance = base + chunkAdvance;
    const charWidth = advance - prevAdvance;
    prevAdvance = advance;

    if (currentGraphemes.length > 0 && fragmentWidth + charWidth > availableWidth) {
      const top = fragments.length * lineHeight;
      fragments.push({
        start: fragmentStart,
        end: i,
        text: hasTab ? fragmentText : text.slice(fragmentStart, i),
        width: fragmentWidth,
        top,
        baseline: top + lineHeight * 0.78,
        graphemes: currentGraphemes,
      });
      currentGraphemes = [];
      fragmentStart = i;
      fragmentWidth = 0;
      fragmentText = "";
    }

    const nextWidth = fragmentWidth + charWidth;
    currentGraphemes.push({
      start: i,
      end: i + 1,
      text: charText,
      width: nextWidth - fragmentWidth,
    });
    fragmentWidth = nextWidth;
    if (hasTab) fragmentText += charText;
  }

  if (currentGraphemes.length > 0) {
    const top = fragments.length * lineHeight;
    fragments.push({
      start: fragmentStart,
      end: len,
      text: hasTab ? fragmentText : text.slice(fragmentStart, len),
      width: fragmentWidth,
      top,
      baseline: top + lineHeight * 0.78,
      graphemes: currentGraphemes,
    });
  }

  return fragments;
}

function measureAsciiAdvancesWrappedFragments(
  text: string,
  availableWidth: number,
  lineHeight: number,
  measureText: TextMeasurer,
): DiffFragment[] {
  const len = text.length;
  const hasTab = text.includes("\t");
  const asciiCache = getUnshapedAsciiAdvanceCache(measureText.measureAdvances!);
  if (asciiCache) {
    return measureAsciiCachedWrappedFragments(text, availableWidth, lineHeight, hasTab, asciiCache);
  }

  const displayGraphemes: string[] = [];
  if (!hasTab) {
    for (let i = 0; i < len; i += 1) {
      displayGraphemes.push(ASCII_CHARS[text.charCodeAt(i)]!);
    }
  } else {
    let column = 0;
    for (let i = 0; i < len; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 0x09) {
        const spaces = TAB_SIZE - (column % TAB_SIZE);
        displayGraphemes.push(TAB_SPACES[spaces]!);
        column += spaces;
      } else {
        displayGraphemes.push(ASCII_CHARS[code]!);
        column += 1;
      }
    }
  }

  const advances = measureText.measureAdvances!(displayGraphemes);
  const fragments: DiffFragment[] = [];
  let currentGraphemes: DiffGrapheme[] = [];
  let fragmentStart = 0;
  let fragmentWidth = 0;
  let fragmentText = "";
  let prevAdvance = 0;

  for (let i = 0; i < len; i += 1) {
    const advance = advances[i] ?? prevAdvance;
    const charWidth = advance - prevAdvance;
    prevAdvance = advance;
    const charText = displayGraphemes[i]!;

    if (currentGraphemes.length > 0 && fragmentWidth + charWidth > availableWidth) {
      const top = fragments.length * lineHeight;
      fragments.push({
        start: fragmentStart,
        end: i,
        text: hasTab ? fragmentText : text.slice(fragmentStart, i),
        width: fragmentWidth,
        top,
        baseline: top + lineHeight * 0.78,
        graphemes: currentGraphemes,
      });
      currentGraphemes = [];
      fragmentStart = i;
      fragmentWidth = 0;
      fragmentText = "";
    }

    const nextWidth = fragmentWidth + charWidth;
    currentGraphemes.push({
      start: i,
      end: i + 1,
      text: charText,
      width: nextWidth - fragmentWidth,
    });
    fragmentWidth = nextWidth;
    if (hasTab) fragmentText += charText;
  }

  if (currentGraphemes.length > 0) {
    const top = fragments.length * lineHeight;
    fragments.push({
      start: fragmentStart,
      end: len,
      text: hasTab ? fragmentText : text.slice(fragmentStart, len),
      width: fragmentWidth,
      top,
      baseline: top + lineHeight * 0.78,
      graphemes: currentGraphemes,
    });
  }

  return fragments;
}

function createFragment(
  graphemes: DiffGrapheme[],
  displayGraphemes: readonly string[],
  startIndex: number,
  endIndex: number,
  visualIndex: number,
  lineHeight: number,
  measureText: TextMeasurer,
  sourceText: string,
  hasTab: boolean,
): DiffFragment {
  const count = endIndex - startIndex;
  const sliceDisplay =
    startIndex === 0 && endIndex === displayGraphemes.length
      ? displayGraphemes
      : displayGraphemes.slice(startIndex, endIndex);
  const advances = advancesFor(measureText)(sliceDisplay);
  const fragmentGraphemes =
    startIndex === 0 && endIndex === graphemes.length
      ? graphemes
      : graphemes.slice(startIndex, endIndex);
  let prev = 0;
  for (let i = 0; i < count; i += 1) {
    const advance = advances[i] ?? 0;
    fragmentGraphemes[i]!.width = advance - prev;
    prev = advance;
  }
  const start = fragmentGraphemes[0]?.start ?? 0;
  const end = fragmentGraphemes.at(-1)?.end ?? start;
  const top = visualIndex * lineHeight;
  let text: string;
  if (!hasTab) {
    text = sourceText.slice(start, end);
  } else {
    text = "";
    for (let i = 0; i < fragmentGraphemes.length; i += 1) {
      text += fragmentGraphemes[i]!.text;
    }
  }
  return {
    start,
    end,
    text,
    width: advances.at(-1) ?? 0,
    top,
    baseline: top + lineHeight * 0.78,
    graphemes: fragmentGraphemes,
  };
}

function segmentGraphemes(text: string, displayGraphemes?: string[]): DiffGrapheme[] {
  const len = text.length;
  const segments: DiffGrapheme[] = [];
  let column = 0;
  for (let index = 0; index < len; ) {
    const code = text.charCodeAt(index);
    if (code === 0x09) {
      const spaces = TAB_SIZE - (column % TAB_SIZE);
      const segText = TAB_SPACES[spaces]!;
      segments.push({
        start: index,
        end: index + 1,
        text: segText,
        width: 0,
      });
      if (displayGraphemes) displayGraphemes.push(segText);
      column += spaces;
      index += 1;
      continue;
    }
    if (code >= 0x20 && code <= 0x7e) {
      const nextIndex = index + 1;
      if (nextIndex === len) {
        const segText = ASCII_CHARS[code]!;
        segments.push({
          start: index,
          end: nextIndex,
          text: segText,
          width: 0,
        });
        if (displayGraphemes) displayGraphemes.push(segText);
        column += 1;
        index = nextIndex;
        continue;
      }
      const nextCode = text.charCodeAt(nextIndex);
      if ((nextCode >= 0x20 && nextCode <= 0x7e) || nextCode === 0x09) {
        const segText = ASCII_CHARS[code]!;
        segments.push({
          start: index,
          end: nextIndex,
          text: segText,
          width: 0,
        });
        if (displayGraphemes) displayGraphemes.push(segText);
        column += 1;
        index = nextIndex;
        continue;
      }
    }
    const end = findClusterBreak(text, index);
    const segText = text.slice(index, end);
    segments.push({
      start: index,
      end,
      text: segText,
      width: 0,
    });
    if (displayGraphemes) displayGraphemes.push(segText);
    column += 1;
    index = end;
  }
  return segments;
}

function firstGraphemeAtOrAfter(fragment: DiffFragment, offset: number): number {
  "worklet";
  let low = 0;
  let high = fragment.graphemes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (fragment.graphemes[middle]!.start < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function fragmentTextForRange(fragment: DiffFragment, start: number, end: number): string {
  "worklet";
  if (start <= fragment.start && end >= fragment.end) return fragment.text;
  let text = "";
  for (let i = firstGraphemeAtOrAfter(fragment, start); i < fragment.graphemes.length; i++) {
    const grapheme = fragment.graphemes[i]!;
    if (grapheme.end > end) break;
    text += grapheme.text;
  }
  return text;
}

export function fragmentWidthForRange(fragment: DiffFragment, start: number, end: number): number {
  let width = 0;
  for (let i = firstGraphemeAtOrAfter(fragment, start); i < fragment.graphemes.length; i++) {
    const grapheme = fragment.graphemes[i]!;
    if (grapheme.end > end) break;
    width += grapheme.width;
  }
  return width;
}

export function graphemeBoundaries(text: string): number[] {
  const boundaries = [0];
  for (let index = 0; index < text.length; ) {
    index = findClusterBreak(text, index);
    boundaries.push(index);
  }
  return boundaries;
}

function measureCellWidth(cell: DiffCell): number {
  let max = 0;
  const fragments = cell.fragments;
  for (let i = 0; i < fragments.length; i += 1) {
    const width = fragments[i]!.width;
    if (width > max) max = width;
  }
  return max;
}

function reviewHeightForCells(
  cells: DiffLineRow["cells"],
  input: BuildDiffDocumentModelInput,
): number {
  const reviewActions = input.reviewActions;
  if (
    !reviewActions ||
    (reviewActions.commentsByTarget.size === 0 && reviewActions.editor === null)
  ) {
    return 0;
  }
  if (cells.length === 2) {
    return (
      getSplitInlineReviewThreadState({
        left: cells[0]?.reviewTarget,
        right: cells[1]?.reviewTarget,
        reviewActions,
      })?.height ?? 0
    );
  }
  return (
    getInlineReviewThreadState({
      reviewTarget: cells[0]?.reviewTarget,
      reviewActions,
    })?.height ?? 0
  );
}

function maximumLineNumber(file: BuildDiffDocumentModelInput["files"][number]): number {
  let maximum = 0;
  for (const hunk of file.hunks) {
    maximum = Math.max(maximum, hunk.oldStart + hunk.oldCount, hunk.newStart + hunk.newCount);
  }
  return maximum;
}

type VerticalSpan = Pick<DiffRow, "top" | "height">;

function firstSpanEndingAfter(rows: readonly VerticalSpan[], viewportTop: number): number {
  "worklet";
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const row = rows[middle];
    if (row && row.top + row.height <= viewportTop) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function visibleRowRange(
  rows: readonly VerticalSpan[],
  viewportTop: number,
  viewportHeight: number,
): { start: number; end: number } {
  "worklet";
  const viewportBottom = viewportTop + viewportHeight;
  const start = firstSpanEndingAfter(rows, viewportTop);
  let low = start;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const row = rows[middle];
    if (row && row.top < viewportBottom) low = middle + 1;
    else high = middle;
  }
  return { start, end: low };
}

export function visibleFileRange(
  files: readonly DiffFileSection[],
  viewportTop: number,
  viewportHeight: number,
): { start: number; end: number } {
  "worklet";
  const viewportBottom = viewportTop + viewportHeight;
  let low = 0;
  let high = files.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const file = files[middle];
    if (file && file.bottom <= viewportTop) low = middle + 1;
    else high = middle;
  }
  const start = low;
  high = files.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const file = files[middle];
    if (file && file.top < viewportBottom) low = middle + 1;
    else high = middle;
  }
  return { start, end: low };
}

export function fileAtDocumentOffset(
  files: readonly DiffFileSection[],
  documentY: number,
): DiffFileSection | null {
  let low = 0;
  let high = files.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const file = files[middle];
    if (file && file.bottom <= documentY) low = middle + 1;
    else high = middle;
  }
  return files[low] ?? null;
}

export function captureScrollAnchor(
  model: DiffDocumentModel,
  scrollTop: number,
): DiffScrollAnchor | null {
  const file = fileAtDocumentOffset(model.files, scrollTop);
  if (!file) return null;
  const rowIndex = Math.max(file.rowStart, firstSpanEndingAfter(model.rows, scrollTop));
  const row = rowIndex < file.rowEnd ? model.rows[rowIndex] : undefined;
  if (!row || row.kind !== "line") {
    return { kind: "header", path: file.path, viewportDelta: file.top - scrollTop };
  }
  const textY = Math.max(0, Math.min(scrollTop - row.top, row.height - row.reviewHeight));
  const visualIndex = Math.max(0, Math.floor(textY / model.lineHeight));
  let cellIndex = row.cells.findIndex(
    (cell) =>
      cell &&
      (cell.fragments.length > 0
        ? Boolean(cell.fragments[visualIndex])
        : estimatedFragment(cell, visualIndex, model.lineHeight).top ===
          visualIndex * model.lineHeight),
  );
  if (cellIndex < 0) cellIndex = row.cells.findIndex((cell) => cell !== null);
  const cell = row.cells[cellIndex];
  if (!cell) return { kind: "header", path: file.path, viewportDelta: row.top - scrollTop };
  const fragment =
    cell.fragments.length > 0
      ? cell.fragments[Math.min(cell.fragments.length - 1, visualIndex)]!
      : estimatedFragment(cell, visualIndex, model.lineHeight);
  const anchorY = row.top + fragment.top;
  return {
    kind: "text",
    path: file.path,
    sourceIdentity: cell.sourceIdentity,
    cellOffset: fragment.start,
    viewportDelta: anchorY - scrollTop,
  };
}

export function resolveScrollAnchor(model: DiffDocumentModel, anchor: DiffScrollAnchor): number {
  let file: DiffFileSection | undefined;
  const files = model.files;
  for (let i = 0; i < files.length; i += 1) {
    const candidate = files[i]!;
    if (candidate.path === anchor.path) {
      file = candidate;
      break;
    }
  }
  if (!file) return 0;
  if (anchor.kind === "header") return Math.max(0, file.top - anchor.viewportDelta);

  const rows = model.rows;
  const targetIdentity = anchor.sourceIdentity;
  let matchedRow: DiffLineRow | undefined;
  let matchedCell: DiffCell | undefined;
  for (let i = file.rowStart; i < file.rowEnd; i += 1) {
    const candidate = rows[i];
    if (!candidate || candidate.kind !== "line") continue;
    const cells = candidate.cells;
    const cell0 = cells[0];
    if (cell0 && sameSourceIdentity(cell0.sourceIdentity, targetIdentity)) {
      matchedRow = candidate;
      matchedCell = cell0;
      break;
    }
    if (cells.length === 2) {
      const cell1 = cells[1];
      if (cell1 && sameSourceIdentity(cell1.sourceIdentity, targetIdentity)) {
        matchedRow = candidate;
        matchedCell = cell1;
        break;
      }
    }
  }
  if (!matchedRow || !matchedCell) return Math.max(0, file.top - anchor.viewportDelta);

  const fragments = matchedCell.fragments;
  let fragment: { start: number; top: number } | undefined;
  for (let i = 0; i < fragments.length; i += 1) {
    const candidate = fragments[i]!;
    if (candidate.start <= anchor.cellOffset && anchor.cellOffset < candidate.end) {
      fragment = candidate;
      break;
    }
  }
  if (!fragment) {
    fragment =
      fragments.length > 0
        ? fragments[fragments.length - 1]!
        : estimatedFragment(
            matchedCell,
            estimatedVisualLine(matchedCell, anchor.cellOffset),
            model.lineHeight,
          );
  }
  return Math.max(0, matchedRow.top + fragment.top - anchor.viewportDelta);
}

export function resolveRelayoutScrollTop(
  previous: DiffDocumentModel,
  next: DiffDocumentModel,
  scrollTop: number,
): number {
  const byPath = new Map<string, DiffFileSection>();
  for (const file of next.files) {
    if (!byPath.has(file.path)) byPath.set(file.path, file);
  }
  let changed: { previous: DiffFileSection; next: DiffFileSection } | undefined;
  for (const file of previous.files) {
    const nextFile = byPath.get(file.path);
    if (!nextFile || nextFile.isCollapsed === file.isCollapsed) continue;
    if (changed) {
      changed = undefined;
      break;
    }
    changed = { previous: file, next: nextFile };
  }
  if (changed) {
    const headerDelta =
      changed.previous.top <= scrollTop && scrollTop < changed.previous.bottom
        ? 0
        : changed.previous.top - scrollTop;
    return Math.max(0, changed.next.top - headerDelta);
  }
  const anchor = captureScrollAnchor(previous, scrollTop);
  return anchor ? resolveScrollAnchor(next, anchor) : scrollTop;
}

export function shouldApplyRelayoutScroll(
  currentScrollTop: number,
  nextScrollTop: number,
): boolean {
  return Math.abs(nextScrollTop - currentScrollTop) > 0.5;
}

function sameSourceIdentity(left: DiffSourceIdentity, right: DiffSourceIdentity): boolean {
  return (
    left.hunkIndex === right.hunkIndex &&
    left.lineIndex === right.lineIndex &&
    left.side === right.side
  );
}
