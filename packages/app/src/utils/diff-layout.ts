import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { DiffLine } from "@/git/use-diff-query";

type ReviewSide = "old" | "new";
type ReviewableLineType = "add" | "remove" | "context";

export interface ReviewableDiffTargetKeyInput {
  filePath: string;
  side: ReviewSide;
  lineNumber: number;
}

export interface ReviewableDiffTarget {
  key: string;
  filePath: string;
  hunkHeader: string;
  hunkIndex: number;
  lineIndex: number;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  side: ReviewSide;
  lineNumber: number;
  lineType: ReviewableLineType;
  content: string;
}

export function buildReviewableDiffTargetKey(input: ReviewableDiffTargetKeyInput): string {
  return `${input.filePath}:${input.side}:${input.lineNumber}`;
}

export interface NumberedDiffCell extends ReviewableDiffTarget {
  line: DiffLine;
}

export interface NumberedDiffLine {
  key: string;
  filePath: string;
  hunkHeader: string;
  hunkIndex: number;
  lineIndex: number;
  line: DiffLine;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  unifiedCell: NumberedDiffCell | null;
  oldCell: NumberedDiffCell | null;
  newCell: NumberedDiffCell | null;
}

export interface NumberedDiffHunk {
  hunkIndex: number;
  hunkHeader: string;
  lines: NumberedDiffLine[];
}

export interface SplitDiffDisplayLine {
  type: DiffLine["type"];
  content: string;
  tokens?: DiffLine["tokens"];
  lineNumber: number | null;
  reviewTarget: ReviewableDiffTarget | null;
  hunkIndex: number;
  lineIndex: number;
  side: "old" | "new";
}

export interface UnifiedDiffDisplayLine {
  key: string;
  hunkIndex: number;
  lineIndex: number;
  line: DiffLine;
  lineNumber: number | null;
  reviewTarget: ReviewableDiffTarget | null;
}

export type SplitDiffRow =
  | {
      kind: "header";
      content: string;
      hunkIndex: number;
      lineIndex: number;
    }
  | {
      kind: "pair";
      left: SplitDiffDisplayLine | null;
      right: SplitDiffDisplayLine | null;
    };

function createReviewTarget(
  filePath: string,
  hunkHeader: string,
  hunkIndex: number,
  lineIndex: number,
  oldLineNumber: number | null,
  newLineNumber: number | null,
  side: ReviewSide,
  lineNumber: number,
  lineType: ReviewableLineType,
  content: string,
): ReviewableDiffTarget {
  return {
    key: `${filePath}:${side}:${lineNumber}`,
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

function createSplitDisplayLine(
  line: DiffLine,
  lineType: ReviewableLineType,
  filePath: string,
  hunkHeader: string,
  hunkIndex: number,
  lineIndex: number,
  oldLineNumber: number | null,
  newLineNumber: number | null,
  side: ReviewSide,
  lineNumber: number,
): SplitDiffDisplayLine {
  const reviewTarget = createReviewTarget(
    filePath,
    hunkHeader,
    hunkIndex,
    lineIndex,
    oldLineNumber,
    newLineNumber,
    side,
    lineNumber,
    lineType,
    line.content,
  );
  if (line.tokens) {
    return {
      type: lineType,
      content: line.content,
      tokens: line.tokens,
      lineNumber,
      reviewTarget,
      hunkIndex,
      lineIndex,
      side,
    };
  }
  return {
    type: lineType,
    content: line.content,
    lineNumber,
    reviewTarget,
    hunkIndex,
    lineIndex,
    side,
  };
}

function getHunkHeader(hunk: ParsedDiffFile["hunks"][number]): string {
  const lines = hunk.lines;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.type === "header") {
      return line.content;
    }
  }
  return "@@";
}

function createNumberedCell(
  filePath: string,
  hunkHeader: string,
  hunkIndex: number,
  lineIndex: number,
  line: DiffLine,
  lineType: ReviewableLineType,
  oldLineNumber: number | null,
  newLineNumber: number | null,
  side: ReviewSide,
  lineNumber: number,
): NumberedDiffCell {
  return {
    key: `${filePath}:${side}:${lineNumber}`,
    filePath,
    hunkHeader,
    hunkIndex,
    lineIndex,
    oldLineNumber,
    newLineNumber,
    side,
    lineNumber,
    lineType,
    content: line.content,
    line,
  };
}

export function buildNumberedDiffHunks(file: ParsedDiffFile): NumberedDiffHunk[] {
  const hunks = file.hunks;
  const filePath = file.path;
  const numberedHunks: NumberedDiffHunk[] = [];

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]!;
    let oldLineNo = hunk.oldStart;
    let newLineNo = hunk.newStart;
    const hunkHeader = getHunkHeader(hunk);
    const hunkLines = hunk.lines;
    const lines: NumberedDiffLine[] = [];

    for (let lineIndex = 0; lineIndex < hunkLines.length; lineIndex += 1) {
      const line = hunkLines[lineIndex]!;
      const type = line.type;
      let oldLineNumber: number | null = null;
      let newLineNumber: number | null = null;
      let oldCell: NumberedDiffCell | null = null;
      let newCell: NumberedDiffCell | null = null;

      if (type === "remove") {
        oldLineNumber = oldLineNo;
        oldLineNo += 1;
        oldCell = createNumberedCell(
          filePath,
          hunkHeader,
          hunkIndex,
          lineIndex,
          line,
          "remove",
          oldLineNumber,
          null,
          "old",
          oldLineNumber,
        );
      } else if (type === "add") {
        newLineNumber = newLineNo;
        newLineNo += 1;
        newCell = createNumberedCell(
          filePath,
          hunkHeader,
          hunkIndex,
          lineIndex,
          line,
          "add",
          null,
          newLineNumber,
          "new",
          newLineNumber,
        );
      } else if (type === "context") {
        oldLineNumber = oldLineNo;
        newLineNumber = newLineNo;
        oldLineNo += 1;
        newLineNo += 1;
        oldCell = createNumberedCell(
          filePath,
          hunkHeader,
          hunkIndex,
          lineIndex,
          line,
          "context",
          oldLineNumber,
          newLineNumber,
          "old",
          oldLineNumber,
        );
        newCell = createNumberedCell(
          filePath,
          hunkHeader,
          hunkIndex,
          lineIndex,
          line,
          "context",
          oldLineNumber,
          newLineNumber,
          "new",
          newLineNumber,
        );
      }

      lines.push({
        key: `${hunkIndex}-${lineIndex}`,
        filePath,
        hunkHeader,
        hunkIndex,
        lineIndex,
        line,
        oldLineNumber,
        newLineNumber,
        unifiedCell: type === "remove" ? oldCell : newCell,
        oldCell,
        newCell,
      });
    }

    numberedHunks.push({ hunkIndex, hunkHeader, lines });
  }

  return numberedHunks;
}

export function buildUnifiedDiffLines(file: ParsedDiffFile): UnifiedDiffDisplayLine[] {
  const result: UnifiedDiffDisplayLine[] = [];
  const filePath = file.path;
  const hunks = file.hunks;

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]!;
    const hunkLines = hunk.lines;
    const hunkHeader = getHunkHeader(hunk);
    let oldLineNo = hunk.oldStart;
    let newLineNo = hunk.newStart;

    for (let lineIndex = 0; lineIndex < hunkLines.length; lineIndex += 1) {
      const line = hunkLines[lineIndex]!;
      const type = line.type;
      let lineNumber: number | null = null;
      let reviewTarget: ReviewableDiffTarget | null = null;

      if (type === "remove") {
        const oldLineNumber = oldLineNo;
        oldLineNo += 1;
        lineNumber = oldLineNumber;
        reviewTarget = createReviewTarget(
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
        reviewTarget = createReviewTarget(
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
        reviewTarget = createReviewTarget(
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

      result.push({
        key: `${hunkIndex}-${lineIndex}`,
        hunkIndex,
        lineIndex,
        line,
        lineNumber,
        reviewTarget,
      });
    }
  }

  return result;
}

export function buildSplitDiffRows(file: ParsedDiffFile): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const filePath = file.path;
  const hunks = file.hunks;
  const pendingRemovals: SplitDiffDisplayLine[] = [];
  const pendingAdditions: SplitDiffDisplayLine[] = [];

  const flushPendingRows = () => {
    const removalCount = pendingRemovals.length;
    const additionCount = pendingAdditions.length;
    if (removalCount === 0 && additionCount === 0) {
      return;
    }
    const pairCount = removalCount > additionCount ? removalCount : additionCount;
    for (let index = 0; index < pairCount; index += 1) {
      rows.push({
        kind: "pair",
        left: index < removalCount ? pendingRemovals[index]! : null,
        right: index < additionCount ? pendingAdditions[index]! : null,
      });
    }
    pendingRemovals.length = 0;
    pendingAdditions.length = 0;
  };

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex]!;
    const hunkLines = hunk.lines;
    let hunkHeader = "@@";
    let headerLineIndex = 0;
    for (let i = 0; i < hunkLines.length; i += 1) {
      const line = hunkLines[i]!;
      if (line.type === "header") {
        hunkHeader = line.content;
        headerLineIndex = i;
        break;
      }
    }

    rows.push({
      kind: "header",
      content: hunkHeader,
      hunkIndex,
      lineIndex: headerLineIndex,
    });

    let oldLineNo = hunk.oldStart;
    let newLineNo = hunk.newStart;

    for (let lineIndex = 0; lineIndex < hunkLines.length; lineIndex += 1) {
      const line = hunkLines[lineIndex]!;
      const type = line.type;

      if (type === "header") {
        continue;
      }

      if (type === "remove") {
        const oldLineNumber = oldLineNo;
        oldLineNo += 1;
        pendingRemovals.push(
          createSplitDisplayLine(
            line,
            "remove",
            filePath,
            hunkHeader,
            hunkIndex,
            lineIndex,
            oldLineNumber,
            null,
            "old",
            oldLineNumber,
          ),
        );
        continue;
      }

      if (type === "add") {
        const newLineNumber = newLineNo;
        newLineNo += 1;
        pendingAdditions.push(
          createSplitDisplayLine(
            line,
            "add",
            filePath,
            hunkHeader,
            hunkIndex,
            lineIndex,
            null,
            newLineNumber,
            "new",
            newLineNumber,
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
        rows.push({
          kind: "pair",
          left: createSplitDisplayLine(
            line,
            "context",
            filePath,
            hunkHeader,
            hunkIndex,
            lineIndex,
            oldLineNumber,
            newLineNumber,
            "old",
            oldLineNumber,
          ),
          right: createSplitDisplayLine(
            line,
            "context",
            filePath,
            hunkHeader,
            hunkIndex,
            lineIndex,
            oldLineNumber,
            newLineNumber,
            "new",
            newLineNumber,
          ),
        });
      }
    }

    flushPendingRows();
  }

  return rows;
}
