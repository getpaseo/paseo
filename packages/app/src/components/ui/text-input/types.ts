import type { TextInputProps } from "react-native";
import type { NativePastedFile } from "@/composer/native-pasted-image";

export interface ReplaceTextOptions {
  /** Record the edit in the editor's native Undo history instead of starting a fresh one. */
  undoable?: boolean;
}

/** Stable for the mounted editor lifetime; reset() owns any inner input replacement. */
export interface EditingTextInputHandle {
  focus(): void;
  blur(): void;
  isFocused(): boolean;
  getText(): string;
  replaceText(
    text: string,
    selection?: { start: number; end: number },
    options?: ReplaceTextOptions,
  ): void;
  setSelection(selection: { start: number; end: number }): void;
  /**
   * Show `text`, empty by default, with fresh history and intrinsic layout, preserving focus
   * intent. Nothing typed into the previous text reaches `onChangeText` afterwards.
   */
  reset(text?: string): void;
  getNativeRef(): unknown;
}

export interface EditingTextInputProps extends Omit<
  TextInputProps,
  "defaultValue" | "onChangeText" | "value"
> {
  initialValue?: string;
  androidIntrinsicHeight?: Readonly<{ minHeight: number; maxHeight: number }>;
  /** Changing this key resets the editor buffer to the current `initialValue`. */
  resetKey?: string | number;
  /** Default is `foregroundMuted`; `extraMuted` is reserved for the composer's empty placeholder. */
  placeholderTone?: "muted" | "extraMuted";
  onChangeText?: (text: string) => void;
  onPasteImages?: (files: readonly NativePastedFile[]) => void;
  onPasteError?: (message: string) => void;
  variant?: "default" | "bottom-sheet";
}
