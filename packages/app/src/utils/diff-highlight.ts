import { useMemo } from "react";
import type { HighlightToken } from "@getpaseo/highlight/themes";
import {
  canHighlightText,
  getHighlightEngine,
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

interface DiffHighlightInput {
  oldText: string | null;
  newText: string | null;
  positions: Array<{ oldIndex: number; newIndex: number }>;
}

function prepareDiffHighlight(
  diffLines: DiffLine[],
  filePath: string | null | undefined,
): DiffHighlightInput | null {
  if (!filePath || diffLines.length === 0) return null;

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
  const oldText = oldJoined && canHighlightText(oldJoined, filePath) ? oldJoined : null;
  const newText = newJoined && canHighlightText(newJoined, filePath) ? newJoined : null;
  if (!oldText && !newText) return null;

  return { oldText, newText, positions };
}

function applyDiffHighlight(
  diffLines: DiffLine[],
  prepared: DiffHighlightInput,
  filePath: string,
  engine: HighlightEngine,
): DiffLine[] {
  // Gate on real grammar support: an unsupported language would tokenize to a
  // single style-less token per line, which would shadow the word-level change
  // segments the diff already computes. Better to keep those.
  if (!engine.isLanguageSupported(filePath)) {
    return diffLines;
  }

  const oldTokens = prepared.oldText ? tokenizeToLines(prepared.oldText, filePath) : null;
  const newTokens = prepared.newText ? tokenizeToLines(prepared.newText, filePath) : null;
  if (!oldTokens && !newTokens) {
    return diffLines;
  }

  return diffLines.map((line, index) => {
    const { oldIndex, newIndex } = prepared.positions[index];
    let tokens: HighlightToken[] | undefined;
    if ((line.type === "add" || line.type === "context") && newTokens) {
      tokens = newTokens[newIndex];
    } else if (line.type === "remove" && oldTokens) {
      tokens = oldTokens[oldIndex];
    }
    return tokens ? { ...line, tokens } : line;
  });
}

// Attach syntax-highlight tokens to each diff line. Language comes from the file
// path. We reconstruct the old and new document text from the
// diff lines by position — counting context/remove into "old" and context/add
// into "new" — so this works regardless of whether the source diff carried real
// `@@ -n,m +n,m @@` line ranges (Codex emits bare `@@`). Each document is
// highlighted as a whole so the parser has cross-line context (multi-line
// strings, template literals, comments). Returns the input unchanged when the
// language is unsupported or the content exceeds the highlighter size cap.
export function highlightDiffLines(
  diffLines: DiffLine[],
  filePath: string | null | undefined,
  engine: HighlightEngine | null = getHighlightEngine(),
): DiffLine[] {
  if (!engine || !filePath) return diffLines;
  const prepared = prepareDiffHighlight(diffLines, filePath);
  if (!prepared) return diffLines;
  return applyDiffHighlight(diffLines, prepared, filePath, engine);
}

export function useHighlightedDiffLines(
  diffLines: DiffLine[],
  filePath: string | null | undefined,
): DiffLine[] {
  const prepared = useMemo(() => prepareDiffHighlight(diffLines, filePath), [diffLines, filePath]);
  const highlightEngine = useHighlightEngine(prepared !== null);
  return useMemo(
    () =>
      highlightEngine && prepared && filePath
        ? applyDiffHighlight(diffLines, prepared, filePath, highlightEngine)
        : diffLines,
    [diffLines, filePath, highlightEngine, prepared],
  );
}
