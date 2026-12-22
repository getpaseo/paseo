import { forwardRef, useCallback, useEffect, useRef } from "react";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { EditingTextInput as RawEditingTextInput } from "./text-input";
import type { EditingTextInputHandle, EditingTextInputProps } from "./types";

export type { EditingTextInputHandle, EditingTextInputProps, ReplaceTextOptions } from "./types";

// Single internal `withUnistyles` wrapper so callers never double-wrap an input
// (nested `withUnistyles` emits nested `display: contents` wrappers on web and drops box styles).
// Reading `theme.fontSize` also subscribes the leaf to numeric typography updates on web without
// remounting the editing surface.
const MutedEditingTextInput = withUnistyles(RawEditingTextInput, (theme: Theme) => {
  void theme.fontSize;
  return {
    placeholderTextColor: theme.colors.foregroundMuted,
  };
});

const ExtraMutedEditingTextInput = withUnistyles(RawEditingTextInput, (theme: Theme) => {
  void theme.fontSize;
  return {
    placeholderTextColor: theme.colors.foregroundExtraMuted,
  };
});

export const EditingTextInput = forwardRef<EditingTextInputHandle, EditingTextInputProps>(
  function EditingTextInput(
    { initialValue, resetKey, placeholderTone = "muted", style, ...inputProps },
    ref,
  ) {
    const inputRef = useRef<EditingTextInputHandle | null>(null);
    const replacementTextRef = useRef(initialValue ?? "");
    const previousResetKeyRef = useRef(resetKey);
    replacementTextRef.current = initialValue ?? "";

    const setInputRef = useCallback(
      (handle: EditingTextInputHandle | null) => {
        inputRef.current = handle;
        if (typeof ref === "function") ref(handle);
        else if (ref) ref.current = handle;
      },
      [ref],
    );

    useEffect(() => {
      if (resetKey === previousResetKeyRef.current) return;
      previousResetKeyRef.current = resetKey;
      inputRef.current?.replaceText(replacementTextRef.current);
    }, [resetKey]);

    const ThemedInput =
      placeholderTone === "extraMuted" ? ExtraMutedEditingTextInput : MutedEditingTextInput;

    return (
      <ThemedInput
        {...inputProps}
        ref={setInputRef}
        initialValue={initialValue}
        style={[styles.text, style]}
      />
    );
  },
);

const styles = StyleSheet.create((theme) => ({
  text: {
    color: theme.colors.foreground,
  },
}));
