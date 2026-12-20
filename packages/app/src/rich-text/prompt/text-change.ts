import type { PromptSelection } from "./types";

// Prompt string rules every editor engine applies the same way.

/** Replace `text.slice(start, end)` with `insert`. Offsets are UTF-16 code units. */
export interface TextChange {
  start: number;
  end: number;
  insert: string;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * The smallest single replacement that turns `before` into `after`, or null when they are equal.
 * A change never starts or ends between the two halves of a surrogate pair.
 */
export function findTextChange(before: string, after: string): TextChange | null {
  if (before === after) return null;
  const shorter = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shorter && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix += 1;
  }
  if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) prefix -= 1;

  let suffix = 0;
  const maxSuffix = shorter - prefix;
  while (
    suffix < maxSuffix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) suffix -= 1;

  return {
    start: prefix,
    end: before.length - suffix,
    insert: after.slice(prefix, after.length - suffix),
  };
}

/** Text from another program, such as the clipboard, with its line breaks turned into `\n`. */
export function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** `selection` in `text`, moved onto the same places once the line breaks are normalized. */
export function normalizeSelection(text: string, selection: PromptSelection): PromptSelection {
  const offsetIn = (offset: number) => normalizeLineBreaks(text.slice(0, offset)).length;
  return { start: offsetIn(selection.start), end: offsetIn(selection.end) };
}
