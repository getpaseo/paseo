import type { ScrollViewProps } from "react-native";

/**
 * Android has no interactive keyboard dismissal. The flick classifier in
 * `model.ts` is the only drag that closes the keyboard there.
 */
export const NATIVE_KEYBOARD_DISMISS_MODE: ScrollViewProps["keyboardDismissMode"] = "none";
