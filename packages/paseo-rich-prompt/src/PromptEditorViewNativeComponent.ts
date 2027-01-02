import { codegenNativeCommands, codegenNativeComponent } from "react-native";
import type { CodegenTypes, HostComponent, ViewProps } from "react-native";

export interface NativeProps extends ViewProps {
  /** Initial prompt text loaded on mount. Uncontrolled afterwards; use commands to change it. */
  initialText: string;
  /** JSON-encoded array of `PromptTokenSpec` matching `initialText` for zero-flash mount. */
  initialTokensJson?: string;
  /** Changing reloads `initialText`/`initialTokensJson` and clears undo history. */
  resetKey: string;
  /** Changing swaps to a different document, clears undo history, and invalidates pending pastes. */
  documentKey: string;
  placeholder: string;
  accessibilityLabel: string;
  /** When false, stays focusable and selectable for copy while rejecting user edits. */
  editable: boolean;
  autoFocus: boolean;
  minHeight: CodegenTypes.Double;
  maxHeight: CodegenTypes.Double;
  /** Fills its container and ignores minHeight/maxHeight clamping. */
  fullscreen: boolean;
  /** Right padding kept clear on every line for overlaid composer controls. */
  trailingInset: CodegenTypes.Double;
  fontFamily: string;
  fontSize: CodegenTypes.Double;
  lineHeight: CodegenTypes.Double;
  textColor: string;
  placeholderColor: string;
  caretColor: string;
  selectionColor: string;
  filePillBackgroundColor: string;
  filePillTextColor: string;
  accentPillBackgroundColor: string;
  accentPillTextColor: string;
  pillOutlineColor: string;
  /** Plain Enter is intercepted on the UI thread; Shift+Enter still inserts a newline. */
  reserveEnter: boolean;
  /** Keys intercepted synchronously on the UI thread (`Enter`, `Mod+Enter`, `ArrowUp`, `ArrowDown`, `Tab`, `Escape`). */
  reservedKeys?: ReadonlyArray<string>;
  /** When true, paste emits `onPaste` instead of inserting plain text directly. */
  hasOnPaste: boolean;
  /** When true, emits `onRenderedLinesChange` whenever wrapped row count changes. */
  reportRenderedLines: boolean;
  onChangeText?: CodegenTypes.DirectEventHandler<Readonly<{ text: string }>>;
  onSelectionChange?: CodegenTypes.DirectEventHandler<
    Readonly<{ start: CodegenTypes.Int32; end: CodegenTypes.Int32 }>
  >;
  onKeyPress?: CodegenTypes.DirectEventHandler<
    Readonly<{
      key: string;
      shiftKey: boolean;
      altKey: boolean;
      ctrlKey: boolean;
      metaKey: boolean;
      text: string;
      selectionStart: CodegenTypes.Int32;
      selectionEnd: CodegenTypes.Int32;
    }>
  >;
  onPaste?: CodegenTypes.DirectEventHandler<
    Readonly<{
      pasteSeq: CodegenTypes.Int32;
      text: string;
      /** JSON-encoded array of `{ uri, fileName, fileSize, type }` (RN codegen rejects object-array event fields). */
      filesJson: string;
    }>
  >;
  onPasteError?: CodegenTypes.DirectEventHandler<Readonly<{ message: string }>>;
  onFocus?: CodegenTypes.DirectEventHandler<Readonly<{}>>;
  onBlur?: CodegenTypes.DirectEventHandler<Readonly<{}>>;
  onRenderedLinesChange?: CodegenTypes.DirectEventHandler<Readonly<{ lines: CodegenTypes.Int32 }>>;
}

type PromptEditorViewType = HostComponent<NativeProps>;

interface NativeCommands {
  focus: (viewRef: React.ElementRef<PromptEditorViewType>) => void;
  blur: (viewRef: React.ElementRef<PromptEditorViewType>) => void;
  replaceText: (
    viewRef: React.ElementRef<PromptEditorViewType>,
    text: string,
    tokensJson: string,
    selectionStart: CodegenTypes.Int32,
    selectionEnd: CodegenTypes.Int32,
    undoable: boolean,
  ) => void;
  setTokens: (
    viewRef: React.ElementRef<PromptEditorViewType>,
    expectedText: string,
    tokensJson: string,
  ) => void;
  setSelection: (
    viewRef: React.ElementRef<PromptEditorViewType>,
    start: CodegenTypes.Int32,
    end: CodegenTypes.Int32,
  ) => void;
  reset: (
    viewRef: React.ElementRef<PromptEditorViewType>,
    initialText: string,
    tokensJson: string,
  ) => void;
  applyPaste: (
    viewRef: React.ElementRef<PromptEditorViewType>,
    pasteSeq: CodegenTypes.Int32,
    textToInsert: string,
  ) => void;
}

export const Commands: NativeCommands = codegenNativeCommands<NativeCommands>({
  supportedCommands: [
    "focus",
    "blur",
    "replaceText",
    "setTokens",
    "setSelection",
    "reset",
    "applyPaste",
  ],
});

export default codegenNativeComponent<NativeProps>("PaseoPromptEditorView", {
  interfaceOnly: true,
}) as PromptEditorViewType;
