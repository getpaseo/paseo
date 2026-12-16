import { forwardRef, useCallback } from "react";
import { TextInput as NativeTextInput, type TextInputProps } from "react-native";
import { BottomSheetTextInput } from "@gorhom/bottom-sheet";
import { isNative } from "@/constants/platform";
import { useIsInsideBottomSheet } from "../bottom-sheet-scope";
import { useIsKeyboardTranslated } from "@/keyboard/shift";

// Inside a sheet is not the same as registering with it. A translated pane already lifts
// its inputs, and registering focus with the sheet as well
// would shrink the pane by a second keyboard height.
export function useRegistersWithSheet(): boolean {
  const inSheet = useIsInsideBottomSheet();
  const translated = useIsKeyboardTranslated();
  return inSheet && !translated;
}

/** Registers focus with the sheet so the keyboard can move the active input into view. */
export const SheetAwareTextInput = forwardRef<NativeTextInput, TextInputProps>(
  function SheetAwareTextInput(props, ref) {
    const registersWithSheet = useRegistersWithSheet();
    const setRef = useCallback(
      (input: NativeTextInput | null | undefined) => {
        if (typeof ref === "function") ref(input ?? null);
        else if (ref) ref.current = input ?? null;
      },
      [ref],
    );
    return isNative && registersWithSheet ? (
      <BottomSheetTextInput {...props} ref={setRef} />
    ) : (
      <NativeTextInput {...props} ref={setRef} />
    );
  },
);
