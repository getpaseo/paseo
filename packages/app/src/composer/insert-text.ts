import type { ComposerInputSnapshot } from "@/composer/input/input";

/** The text with `inserted` in place of the selection, and the caret after it. */
export function insertAtSelection(
  { text, selection }: ComposerInputSnapshot,
  inserted: string,
): ComposerInputSnapshot {
  const start = Math.min(selection.start, selection.end);
  const end = Math.max(selection.start, selection.end);
  const caret = start + inserted.length;
  return {
    text: text.slice(0, start) + inserted + text.slice(end),
    selection: { start: caret, end: caret },
  };
}

/**
 * Like `insertAtSelection`, but keeps whitespace between the insertion and the words
 * around it, and leaves the caret after a space so typing can carry on.
 */
export function insertSpacedAtSelection(
  snapshot: ComposerInputSnapshot,
  inserted: string,
): ComposerInputSnapshot {
  const start = Math.min(snapshot.selection.start, snapshot.selection.end);
  const end = Math.max(snapshot.selection.start, snapshot.selection.end);
  const before = snapshot.text.slice(0, start);
  const after = snapshot.text.slice(end);
  const lead = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const trail = /^\s/.test(after) ? "" : " ";
  return insertAtSelection(snapshot, lead + inserted + trail);
}
