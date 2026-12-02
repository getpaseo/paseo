import type { TextInputProps } from "react-native";
import type { NativePastedFile } from "@/composer/native-pasted-image";

/** Stable for the mounted editor lifetime; reset() owns any inner input replacement. */
export interface EditingTextInputHandle {
  focus(): void;
  blur(): void;
  isFocused(): boolean;
  getText(): string;
  replaceText(
    text: string,
    selection?: { start: number; end: number },
    options?: { undoable?: boolean },
  ): void;
  setSelection(selection: { start: number; end: number }): void;
  /** Clear the editor and reset its intrinsic layout, preserving focus intent. */
  reset(): void;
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
