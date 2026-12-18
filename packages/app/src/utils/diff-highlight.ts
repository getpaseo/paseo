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

// Allocation-free eligibility check so huge diffs or unsupported mounts skip joining lines until
// the engine confirms grammar support for `filePath`.
function canHighlightDiff(diffLines: DiffLine[], filePath: string | null | undefined): boolean {
  if (!filePath || diffLines.length === 0) return false;
  let oldLength = 0;
  let oldCount = 0;
  let newLength = 0;
  let newCount = 0;
  for (const line of diffLines) {
    const len = diffLineCode(line).length;
    if (line.type === "context" || line.type === "remove") {
      oldLength += len + (oldCount > 0 ? 1 : 0);
      oldCount += 1;
    }
    if (line.type === "context" || line.type === "add") {
      newLength += len + (newCount > 0 ? 1 : 0);
      newCount += 1;
    }
    if (oldLength > MAX_HIGHLIGHT_CHARS && newLength > MAX_HIGHLIGHT_CHARS) {
      return false;
    }
  }
  return (
    (oldLength > 0 && oldLength <= MAX_HIGHLIGHT_CHARS) ||
    (newLength > 0 && newLength <= MAX_HIGHLIGHT_CHARS)
  );
}

// Attach syntax-highlight tokens to each diff line. We reconstruct the old and new document text by
// position — counting context/remove into "old" and context/add into "new" — so this works
// regardless of whether the source diff carried real `@@ -n,m +n,m @@` line ranges (Codex emits
// bare `@@`). Each document is highlighted as a whole so the parser keeps cross-line context.
function applyDiffHighlight(
  diffLines: DiffLine[],
  filePath: string,
  engine: HighlightEngine,
): DiffLine[] {
  // Gate on real grammar support BEFORE reconstructing documents so unsupported files allocate nothing.
  if (!engine.isLanguageSupported(filePath)) {
    return diffLines;
  }

  const oldCode: string[] = [];
  const newCode: string[] = [];
  const positions = diffLines.map((line) => {
    const code = diffLineCode(line);
    if (line.type === "context") {
      const position = { oldIndex: oldCode.length, newIndex: newCode.length };
      oldCode.push(code);
      newCode.push(code);
      return position;
    }
    if (line.type === "remove") {
      const position = { oldIndex: oldCode.length, newIndex: -1 };
      oldCode.push(code);
      return position;
    }
    if (line.type === "add") {
      const position = { oldIndex: -1, newIndex: newCode.length };
      newCode.push(code);
      return position;
    }
    return { oldIndex: -1, newIndex: -1 };
  });

  const oldJoined = oldCode.length > 0 ? oldCode.join("\n") : null;
  const newJoined = newCode.length > 0 ? newCode.join("\n") : null;
  const oldTokens = oldJoined ? tokenizeToLines(oldJoined, filePath) : null;
  const newTokens = newJoined ? tokenizeToLines(newJoined, filePath) : null;
  if (!oldTokens && !newTokens) {
    return diffLines;
  }

  return diffLines.map((line, index) => {
    const { oldIndex, newIndex } = positions[index];
    let tokens: HighlightToken[] | undefined;
    if ((line.type === "add" || line.type === "context") && newTokens) {
      tokens = newTokens[newIndex];
    } else if (line.type === "remove" && oldTokens) {
      tokens = oldTokens[oldIndex];
    }
    return tokens ? { ...line, tokens } : line;
  });
}

export function useHighlightedDiffLines(
  diffLines: DiffLine[],
  filePath: string | null | undefined,
): DiffLine[] {
  const eligible = useMemo(() => canHighlightDiff(diffLines, filePath), [diffLines, filePath]);
  const highlightEngine = useHighlightEngine(eligible);
  return useMemo(
    () =>
      highlightEngine && eligible && filePath
        ? applyDiffHighlight(diffLines, filePath, highlightEngine)
        : diffLines,
    [diffLines, eligible, filePath, highlightEngine],
  );
}
