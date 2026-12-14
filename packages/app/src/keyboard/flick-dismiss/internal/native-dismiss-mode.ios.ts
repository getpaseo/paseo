import type { ScrollViewProps } from "react-native";

/**
 * iOS lets the keyboard follow a drag that reaches it, as in Messages. The
 * keyboard controller reports each frame of that drag, so the composer stays on
 * the keyboard edge.
 */
export const NATIVE_KEYBOARD_DISMISS_MODE: ScrollViewProps["keyboardDismissMode"] = "interactive";
