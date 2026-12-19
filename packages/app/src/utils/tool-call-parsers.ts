import { diffArrays } from "diff";
import { z } from "zod";
import type { HighlightToken } from "@getpaseo/highlight/themes";

export interface DiffSegment {
  text: string;
  changed: boolean;
}

export interface DiffLine {
  type: "add" | "remove" | "context" | "header";
  content: string;
  segments?: DiffSegment[];
  // Syntax-highlight tokens for the code on this line (prefix char excluded),
  // attached by useHighlightedDiffLines when the file's language is supported.
  tokens?: (HighlightToken & { changed?: boolean })[];
}

function splitIntoLines(text: string): string[] {
  if (!text) {
    return [];
  }

  return text.replace(/\r\n/g, "\n").split("\n");
}

function isWordCharCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 // _
  );
}

export function splitIntoWords(text: string): string[] {
  const len = text.length;
  if (len === 0) {
    return [];
  }

  const result: string[] = [];
  let start = 0;
  let inWord = isWordCharCode(text.charCodeAt(0));

  for (let i = 1; i < len; i++) {
    const isWord = isWordCharCode(text.charCodeAt(i));
    if (isWord !== inWord) {
      result.push(text.slice(start, i));
      start = i;
      inWord = isWord;
    }
  }

  result.push(text.slice(start, len));
  return result;
}

const MAX_EDIT_DISTANCE = 256;
const FULL_CONTEXT_LINE_LIMIT = 128;
const CONTEXT_LINES = 3;
const REPLACEMENT_PREVIEW_LINES = 32;
const OMITTED_LINES: DiffLine = { type: "header", content: "…" };

function addWordHighlights(diff: DiffLine[]): void {
  for (let index = 0; index + 1 < diff.length; index++) {
    const before = diff[index];
    const after = diff[index + 1];
    if (before.type !== "remove" || after.type !== "add") continue;
    if (before.content.length + after.content.length > 1024) continue;

    const words = diffArrays(
      splitIntoWords(before.content.slice(1)),
      splitIntoWords(after.content.slice(1)),
      { maxEditLength: 64 },
    );
    if (!words) continue;

    before.segments = words
      .filter((part) => !part.added)
      .map((part) => ({ text: part.value.join(""), changed: part.removed }));
    after.segments = words
      .filter((part) => !part.removed)
      .map((part) => ({ text: part.value.join(""), changed: part.added }));
  }
}

function contextPreview(
  lines: string[],
  hasEditBefore: boolean,
  hasEditAfter: boolean,
): DiffLine[] {
  const leadingCount = hasEditBefore ? CONTEXT_LINES : 0;
  const trailingCount = hasEditAfter ? CONTEXT_LINES : 0;
  if (lines.length <= leadingCount + trailingCount) return contextLines(lines);

  return [
    ...contextLines(lines.slice(0, leadingCount)),
    OMITTED_LINES,
    ...contextLines(lines.slice(lines.length - trailingCount)),
  ];
}

function contextLines(lines: string[]): DiffLine[] {
  return lines.map((line) => ({ type: "context", content: ` ${line}` }));
}

function splitLineChange(before: string[], after: string[]) {
  let start = 0;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (start < beforeEnd && start < afterEnd && before[start] === after[start]) start++;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  return {
    leading: before.slice(0, start),
    before: before.slice(start, beforeEnd),
    after: after.slice(start, afterEnd),
    trailing: before.slice(beforeEnd),
  };
}

function buildReplacementPreview(before: string[], after: string[]): DiffLine[] {
  return [
    ...before
      .slice(0, REPLACEMENT_PREVIEW_LINES)
      .map((line): DiffLine => ({ type: "remove", content: `-${line}` })),
    ...after
      .slice(0, REPLACEMENT_PREVIEW_LINES)
      .map((line): DiffLine => ({ type: "add", content: `+${line}` })),
    OMITTED_LINES,
  ];
}

export function buildLineDiff(originalText: string, updatedText: string): DiffLine[] {
  const originalLines = splitIntoLines(originalText);
  const updatedLines = splitIntoLines(updatedText);
  // Anchor equal file edges so an edit to a repeated line stays at its original location.
  const { leading, before, after, trailing } = splitLineChange(originalLines, updatedLines);
  const compact = Math.max(originalLines.length, updatedLines.length) > FULL_CONTEXT_LINE_LIMIT;
  if (compact && before.length === 0 && after.length === 0) return [];

  const leadingRows = compact ? contextPreview(leading, false, true) : contextLines(leading);
  const changes = diffArrays(before, after, { maxEditLength: MAX_EDIT_DISTANCE });
  if (!changes) return [...leadingRows, ...buildReplacementPreview(before, after)];

  const changedRows = changes.flatMap((part): DiffLine[] => {
    if (part.removed) return part.value.map((line) => ({ type: "remove", content: `-${line}` }));
    if (part.added) return part.value.map((line) => ({ type: "add", content: `+${line}` }));
    return compact ? contextPreview(part.value, true, true) : contextLines(part.value);
  });
  addWordHighlights(changedRows);
  const trailingRows = compact ? contextPreview(trailing, true, false) : contextLines(trailing);
  return [...leadingRows, ...changedRows, ...trailingRows];
}

export function parseUnifiedDiff(diffText?: string): DiffLine[] {
  if (!diffText) {
    return [];
  }

  const lines = splitIntoLines(diffText);
  const fileHeaders = lines.filter((line) => line.startsWith("diff --git "));
  const hasMultipleFiles = fileHeaders.length > 1;
  const diff: DiffLine[] = [];

  for (const line of lines) {
    if (!line.length) {
      diff.push({ type: "context", content: line });
      continue;
    }

    const isFileHeader = hasMultipleFiles && line.startsWith("diff --git ");
    if (line.startsWith("@@") || isFileHeader) {
      diff.push({ type: "header", content: line });
      continue;
    }

    if (line.startsWith("+")) {
      if (!line.startsWith("+++")) {
        diff.push({ type: "add", content: line });
      }
      continue;
    }

    if (line.startsWith("-")) {
      if (!line.startsWith("---")) {
        diff.push({ type: "remove", content: line });
      }
      continue;
    }

    if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("---") ||
      line.startsWith("+++")
    ) {
      continue;
    }

    if (line.startsWith("\\ No newline")) {
      diff.push({ type: "header", content: line });
      continue;
    }

    diff.push({ type: "context", content: line });
  }

  return diff;
}

// ---- Task Extraction (cross-provider) ----

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskEntry {
  text: string;
  status: TaskStatus;
  completed: boolean;
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return value === "pending" || value === "in_progress" || value === "completed";
}

function normalizeToolName(toolName: string): string {
  return toolName
    .trim()
    .replace(/[.\s-]+/g, "_")
    .toLowerCase();
}

type TaskToolKind = "todo" | "plan" | null;

function classifyTaskToolName(toolName: string): TaskToolKind {
  if (toolName === "TodoWrite" || toolName === "todo_write" || toolName === "todowrite") {
    return "todo";
  }
  if (toolName === "update_plan") {
    return "plan";
  }

  const len = toolName.length;
  // Minimum length of "todowrite" is 9; trim + regex replacement never increases ASCII length.
  if (len < 9) {
    return null;
  }

  // Fast-path rejection for non-whitespace ASCII first characters that cannot normalize
  // to "todowrite", "todo_write", or "update_plan".
  const c0 = toolName.charCodeAt(0);
  if (c0 > 32 && c0 < 128) {
    if (c0 === 84 || c0 === 116) {
      // 'T' or 't' -> second character must be 'O' or 'o'
      const c1 = toolName.charCodeAt(1);
      if (c1 !== 79 && c1 !== 111) {
        return null;
      }
    } else if (c0 === 85 || c0 === 117) {
      // 'U' or 'u' -> "update_plan" has min length 11 and second character 'P' or 'p'
      if (len < 11) {
        return null;
      }
      const c1 = toolName.charCodeAt(1);
      if (c1 !== 80 && c1 !== 112) {
        return null;
      }
    } else {
      return null;
    }
  }

  const normalized = normalizeToolName(toolName);
  // Claude's plan mode uses ExitPlanMode for the approval prompt; it is not a task list.
  if (normalized === "todowrite" || normalized === "todo_write") {
    return "todo";
  }
  if (normalized === "update_plan") {
    return "plan";
  }
  return null;
}

function parseTodoWriteEntries(input: unknown): TaskEntry[] | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const todos = (input as Record<string, unknown>).todos;
  if (!Array.isArray(todos)) {
    return null;
  }

  const len = todos.length;
  const result: TaskEntry[] = [];
  for (let i = 0; i < len; i++) {
    const item = todos[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return null;
    }
    const record = item as Record<string, unknown>;
    const content = record.content;
    const status = record.status;
    const activeForm = record.activeForm;
    if (
      typeof content !== "string" ||
      !isTaskStatus(status) ||
      (activeForm !== undefined && typeof activeForm !== "string")
    ) {
      return null;
    }

    const activeTrimmed = activeForm !== undefined ? activeForm.trim() : "";
    const text = activeTrimmed.length > 0 ? activeTrimmed : content.trim();
    result.push({
      text: text.length > 0 ? text : content,
      status,
      completed: status === "completed",
    });
  }
  return result;
}

function parseUpdatePlanEntries(input: unknown): TaskEntry[] | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const plan = (input as Record<string, unknown>).plan;
  if (!Array.isArray(plan)) {
    return null;
  }

  const result: TaskEntry[] = [];
  for (let i = 0; i < plan.length; i++) {
    const item = plan[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return null;
    }
    const record = item as Record<string, unknown>;
    const step = record.step;
    if (typeof step !== "string") {
      return null;
    }

    const trimmed = step.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const rawStatus = record.status;
    const status: TaskStatus = isTaskStatus(rawStatus) ? rawStatus : "pending";
    result.push({
      text: trimmed,
      status,
      completed: status === "completed",
    });
  }
  return result;
}

export function extractTaskEntriesFromToolCall(
  toolName: string,
  input: unknown,
): TaskEntry[] | null {
  const kind = classifyTaskToolName(toolName);
  if (kind === null) {
    return null;
  }
  if (kind === "todo") {
    return parseTodoWriteEntries(input);
  }
  return parseUpdatePlanEntries(input);
}
