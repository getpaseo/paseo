import { useMemo } from "react";
import type { HighlightToken } from "@getpaseo/highlight/themes";
import {
  MAX_HIGHLIGHT_CHARS,
  tokenizeToLines,
  useHighlightEngine,
  type HighlightEngine,
} from "@/utils/highlight-cache";
import type { DiffLine, DiffSegment } from "@/utils/tool-call-parsers";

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

function diffLineCodeStart(line: DiffLine): number {
  const prefix = diffLinePrefix(line);
  if (prefix !== "" && line.content.startsWith(prefix)) {
    return prefix.length;
  }
  return 0;
}

function diffLineCode(line: DiffLine): string {
  const start = diffLineCodeStart(line);
  if (start === 0) return line.content;
  return line.content.slice(start);
}

function diffLineCodeLength(line: DiffLine): number {
  return line.content.length - diffLineCodeStart(line);
}

type DiffSide = "old" | "new";

function lineContributesToSide(type: DiffLine["type"], side: DiffSide): boolean {
  if (type === "context") return true;
  if (side === "old") return type === "remove";
  return type === "add";
}

function sideFitsBudget(diffLines: DiffLine[], side: DiffSide): boolean {
  let length = 0;
  let count = 0;
  for (const line of diffLines) {
    if (!lineContributesToSide(line.type, side)) continue;
    if (count > 0) {
      length += 1;
    }
    length += diffLineCodeLength(line);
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
  if (!old && !next) return null;
  return { old, new: next };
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
  if (code.length === 0) return null;
  const tokensByLine = tokenizeToLines(code.join("\n"), filePath);
  if (!tokensByLine) return null;
  return { tokensByLine, indices };
}

function mergeDiffTokensAndSegments(
  tokens: HighlightToken[],
  segments: DiffSegment[] | undefined,
): NonNullable<DiffLine["tokens"]> {
  if (!segments?.length) return tokens;

  const merged: NonNullable<DiffLine["tokens"]> = [];
  let segmentIndex = 0;
  let segmentOffset = 0;
  for (const token of tokens) {
    let tokenOffset = 0;
    while (tokenOffset < token.text.length) {
      const segment = segments[segmentIndex];
      if (!segment) {
        merged.push({ ...token, text: token.text.slice(tokenOffset) });
        break;
      }
      const length = Math.min(token.text.length - tokenOffset, segment.text.length - segmentOffset);
      if (length > 0) {
        merged.push({
          ...token,
          text: token.text.slice(tokenOffset, tokenOffset + length),
          changed: segment.changed,
        });
      }
      tokenOffset += length;
      segmentOffset += length;
      if (segmentOffset === segment.text.length) {
        segmentIndex += 1;
        segmentOffset = 0;
      }
    }
  }
  return merged;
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

  let oldSide: TokenizedDiffSide | null = null;
  if (budget.old) {
    oldSide = tokenizeSide({ diffLines, filePath, side: "old" });
  }
  let newSide: TokenizedDiffSide | null = null;
  if (budget.new) {
    newSide = tokenizeSide({ diffLines, filePath, side: "new" });
  }
  if (!oldSide && !newSide) {
    return diffLines;
  }

  return diffLines.map((line, index) => {
    const side = line.type === "remove" ? oldSide : newSide;
    if (!side || side.indices[index] < 0) {
      return line;
    }
    const tokens = side.tokensByLine[side.indices[index]];
    return tokens ? { ...line, tokens: mergeDiffTokensAndSegments(tokens, line.segments) } : line;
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
  return useMemo(() => {
    if (!highlightEngine || !budget || !filePath) {
      return diffLines;
    }
    return applyDiffHighlight({ diffLines, filePath, budget, engine: highlightEngine });
  }, [budget, diffLines, filePath, highlightEngine]);
}
