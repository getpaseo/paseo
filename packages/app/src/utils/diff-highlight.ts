import { useMemo } from "react";
import type { HighlightToken } from "@getpaseo/highlight/themes";
import {
  MAX_HIGHLIGHT_CHARS,
  tokenizeToLines,
  useHighlightEngine,
  type HighlightEngine,
} from "@/utils/highlight-cache";
import type { DiffLine } from "@/utils/tool-call-parsers";

// The leading diff marker glyph for a line. The code on the line is the content
// with this prefix removed; we render the glyph separately so token colors
// apply only to the code.
export function diffLinePrefix(line: DiffLine): string {
  switch (line.type) {
    case "add":
      return "+";
    case "remove":
      return "-";
    case "context":
      return " ";
    default:
      return "";
  }
}

function diffLineCode(line: DiffLine): string {
  const { content, type } = line;
  if (type === "add" || type === "remove") {
    return content.startsWith(type === "add" ? "+" : "-") ? content.slice(1) : content;
  }
  if (type === "context") {
    return content.startsWith(" ") ? content.slice(1) : content;
  }
  return content;
}

function diffLineCodeLength(line: DiffLine): number {
  const { content, type } = line;
  if (type === "add" || type === "remove") {
    return content.startsWith(type === "add" ? "+" : "-") ? content.length - 1 : content.length;
  }
  if (type === "context") {
    return content.startsWith(" ") ? content.length - 1 : content.length;
  }
  return content.length;
}

type DiffSide = "old" | "new";

function lineContributesToSide(type: DiffLine["type"], side: DiffSide): boolean {
  if (type === "context") return true;
  return side === "old" ? type === "remove" : type === "add";
}

function sideFitsBudget(diffLines: DiffLine[], side: DiffSide): boolean {
  let length = 0;
  let count = 0;
  for (const line of diffLines) {
    if (!lineContributesToSide(line.type, side)) continue;
    length += diffLineCodeLength(line) + (count > 0 ? 1 : 0);
    count += 1;
    if (length > MAX_HIGHLIGHT_CHARS) return false;
  }
  return count > 0;
}

interface DiffHighlightBudget {
  old: boolean;
  new: boolean;
}

// Compute per-side length budgets without allocating or joining full document strings while the
// engine is loading or for oversized diffs; oversized sides skip document reconstruction below.
function resolveDiffHighlightBudget(
  diffLines: DiffLine[],
  filePath: string | null | undefined,
): DiffHighlightBudget | null {
  if (!filePath || diffLines.length === 0) return null;
  const old = sideFitsBudget(diffLines, "old");
  const next = sideFitsBudget(diffLines, "new");
  return old || next ? { old, new: next } : null;
}

interface TokenizedDiffSide {
  tokensByLine: HighlightToken[][];
  indices: number[];
}

function tokenizeSide({
  diffLines,
  filePath,
  side,
}: {
  diffLines: DiffLine[];
  filePath: string;
  side: DiffSide;
}): TokenizedDiffSide | null {
  const code: string[] = [];
  const indices: number[] = [];
  for (const line of diffLines) {
    if (!lineContributesToSide(line.type, side)) {
      indices.push(-1);
      continue;
    }
    indices.push(code.length);
    code.push(diffLineCode(line));
  }
  const tokensByLine = code.length > 0 ? tokenizeToLines(code.join("\n"), filePath) : null;
  return tokensByLine ? { tokensByLine, indices } : null;
}

// Attach syntax-highlight tokens to each diff line. Each qualifying side is reconstructed using
// the shared per-side membership rule and highlighted as a whole so the parser keeps cross-line context.
function applyDiffHighlight({
  diffLines,
  filePath,
  budget,
  engine,
}: {
  diffLines: DiffLine[];
  filePath: string;
  budget: DiffHighlightBudget;
  engine: HighlightEngine;
}): DiffLine[] {
  // Gate on real grammar support BEFORE reconstructing or joining any document text.
  if (!engine.isLanguageSupported(filePath)) {
    return diffLines;
  }

  const oldSide = budget.old ? tokenizeSide({ diffLines, filePath, side: "old" }) : null;
  const newSide = budget.new ? tokenizeSide({ diffLines, filePath, side: "new" }) : null;
  if (!oldSide && !newSide) {
    return diffLines;
  }

  return diffLines.map((line, index) => {
    let tokens: HighlightToken[] | undefined;
    if ((line.type === "add" || line.type === "context") && newSide) {
      tokens = newSide.tokensByLine[newSide.indices[index]];
    } else if (line.type === "remove" && oldSide) {
      tokens = oldSide.tokensByLine[oldSide.indices[index]];
    }
    return tokens ? { ...line, tokens } : line;
  });
}

export function useHighlightedDiffLines(
  diffLines: DiffLine[],
  filePath: string | null | undefined,
): DiffLine[] {
  const budget = useMemo(
    () => resolveDiffHighlightBudget(diffLines, filePath),
    [diffLines, filePath],
  );
  const highlightEngine = useHighlightEngine({ enabled: budget !== null });
  return useMemo(
    () =>
      highlightEngine && budget && filePath
        ? applyDiffHighlight({ diffLines, filePath, budget, engine: highlightEngine })
        : diffLines,
    [budget, diffLines, filePath, highlightEngine],
  );
}
