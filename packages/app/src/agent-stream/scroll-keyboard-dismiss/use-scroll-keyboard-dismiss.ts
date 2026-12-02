import { useRef } from "react";
import {
  Keyboard,
  TextInput,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { useKeyboardShift } from "@/keyboard/shift";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  beginDrag,
  IDLE_SCROLL_KEYBOARD_DISMISS_GESTURE,
  recordScroll,
  releaseDrag,
} from "./model";
import { NATIVE_KEYBOARD_DISMISS_MODE } from "./native-dismiss-mode";

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/**
 * Owns how the chat history closes the keyboard: a flick toward older messages,
 * a drag into the keyboard on iOS, and a tap on content that no control claims.
 * The native stream spreads the two keyboard props and forwards the LegendList
 * scroll lifecycle; removing this hook and those calls removes the feature.
 */
export function useScrollKeyboardDismiss() {
  const { shift } = useKeyboardShift();
  const gestureRef = useRef(IDLE_SCROLL_KEYBOARD_DISMISS_GESTURE);

  const onScrollBeginDrag = useStableEvent((event: ScrollEvent) => {
    gestureRef.current = beginDrag(event);
  });

  const onScroll = useStableEvent((event: ScrollEvent) => {
    gestureRef.current = recordScroll(gestureRef.current, event);
  });

  const onScrollEndDrag = useStableEvent((event: ScrollEvent) => {
    const release = releaseDrag(gestureRef.current, event);
    gestureRef.current = release.gesture;

    // `shift` is the app's UI-thread-derived keyboard inset. Besides avoiding a
    // second calculation on JS, this prevents a hardware keyboard's focused
    // composer from being blurred when no software keyboard occupies space.
    if (!release.shouldDismiss || shift.value <= 0) {
      return;
    }

    // Keep blur and dismiss paired: this exact sequence was validated on a
    // physical Android device to clear both input focus and the IME inset.
    const focusedInput = TextInput.State.currentlyFocusedInput();
    if (focusedInput) {
      TextInput.State.blurTextInput(focusedInput);
    }
    Keyboard.dismiss();
  });

  return {
    keyboardDismissMode: NATIVE_KEYBOARD_DISMISS_MODE,
    // "handled" lets links, tool calls, and copy buttons act on the first tap
    // while the keyboard is open. A tap that no child claims still closes it.
    keyboardShouldPersistTaps: "handled" as const,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
  };
}
