import { Commands } from "./PromptEditorViewNativeComponent";
import type { NativeProps } from "./PromptEditorViewNativeComponent";
import type PromptEditorViewType from "./PromptEditorViewNativeComponent";
import type { NativeProps as PromptTextViewProps } from "./PromptTextViewNativeComponent";

export { default as PromptEditorView } from "./PromptEditorViewNativeComponent";
export { default as PromptTextView } from "./PromptTextViewNativeComponent";
export type { NativeProps, PromptTextViewProps };

/** File metadata emitted by `onPaste`, matching `PromptLocalFile`. */
export interface PromptPastedLocalFile {
  readonly uri: string;
  readonly fileName: string;
  readonly fileSize: number;
  readonly type: string;
}

// React Native codegen reserves the export name `Commands` for the module that declares them.
export const PromptEditorViewCommands = Commands;

export type PromptTokenKind = "file" | "command" | "skill";

/** Token descriptor serialized across the JS <-> native boundary using UTF-16 offsets. */
export interface PromptTokenSpec {
  readonly id: string;
  readonly kind: PromptTokenKind;
  readonly label: string;
  readonly text: string;
  /** Optional full value (such as the relative file path) shown in hover tooltips. */
  readonly title?: string;
  readonly startUtf16: number;
  readonly endUtf16: number;
}

/** Chat Find match range expressed as UTF-16 offsets into raw `source`. */
export interface PromptHighlightRange {
  readonly startUtf16: number;
  readonly endUtf16: number;
}

export type PromptReservedKey = "Enter" | "Mod+Enter" | "ArrowUp" | "ArrowDown" | "Tab" | "Escape";

export type PromptEditorViewRef = React.ElementRef<typeof PromptEditorViewType>;

/** Encodes token specs for `initialTokensJson`, `replaceText`, `setTokens`, and `reset`. */
export function encodePromptTokens(tokens: readonly PromptTokenSpec[]): string {
  if (tokens.length === 0) return "[]";
  return JSON.stringify(tokens);
}

/** Encodes Chat Find highlight ranges for `PromptTextView`'s `highlightRangesJson` prop. */
export function encodePromptHighlightRanges(ranges: readonly PromptHighlightRange[]): string {
  if (ranges.length === 0) return "[]";
  return JSON.stringify(ranges);
}

/** Decodes `onPaste`'s `filesJson` payload into typed local file descriptors. */
export function parsePasteFiles(filesJson: string): PromptPastedLocalFile[] {
  if (!filesJson || filesJson === "[]") return [];
  const parsed: unknown = JSON.parse(filesJson);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is PromptPastedLocalFile =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { uri?: unknown }).uri === "string" &&
      typeof (entry as { fileName?: unknown }).fileName === "string" &&
      typeof (entry as { fileSize?: unknown }).fileSize === "number" &&
      typeof (entry as { type?: unknown }).type === "string",
  );
}

/** Typed wrapper around `PromptEditorViewCommands` for callers embedding the native editor. */
export function createPromptEditorCommands(ref: PromptEditorViewRef) {
  return {
    focus() {
      Commands.focus(ref);
    },
    blur() {
      Commands.blur(ref);
    },
    replaceText(
      text: string,
      tokens: readonly PromptTokenSpec[],
      selection: { start: number; end: number },
      undoable: boolean,
    ) {
      Commands.replaceText(
        ref,
        text,
        encodePromptTokens(tokens),
        selection.start,
        selection.end,
        undoable,
      );
    },
    setTokens(expectedText: string, tokens: readonly PromptTokenSpec[]) {
      Commands.setTokens(ref, expectedText, encodePromptTokens(tokens));
    },
    setSelection(start: number, end: number) {
      Commands.setSelection(ref, start, end);
    },
    reset(initialText = "", tokens: readonly PromptTokenSpec[] = []) {
      Commands.reset(ref, initialText, encodePromptTokens(tokens));
    },
    applyPaste(pasteSeq: number, textToInsert: string) {
      Commands.applyPaste(ref, pasteSeq, textToInsert);
    },
  };
}
