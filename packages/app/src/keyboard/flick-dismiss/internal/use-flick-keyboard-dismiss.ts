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
  type FarEnd,
  IDLE_SCROLL_KEYBOARD_DISMISS_GESTURE,
  recordScroll,
  releaseDrag,
} from "./model";
import { NATIVE_KEYBOARD_DISMISS_MODE } from "./native-dismiss-mode";

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/**
 * Closes the keyboard when the user flicks a list toward its far end, and on iOS when a drag
 * reaches the keyboard. A list the keyboard lifts clips its far end while the keyboard is up; the
 * flick brings it back without resizing the list. Spread the result on the list and forward its
 * scroll lifecycle; how taps treat the keyboard stays the list's own choice.
 */
export function useFlickKeyboardDismiss({ farEnd }: { farEnd: FarEnd }) {
  const { shift } = useKeyboardShift();
  const gestureRef = useRef(IDLE_SCROLL_KEYBOARD_DISMISS_GESTURE);

  const onScrollBeginDrag = useStableEvent((event: ScrollEvent) => {
    gestureRef.current = beginDrag(event, farEnd);
  });

  const onScroll = useStableEvent((event: ScrollEvent) => {
    gestureRef.current = recordScroll(gestureRef.current, event);
  });

  const onScrollEndDrag = useStableEvent((event: ScrollEvent) => {
    const release = releaseDrag(gestureRef.current, event);
    gestureRef.current = release.gesture;

    // `shift` is the app's UI-thread-derived keyboard inset. Besides avoiding a
    // second calculation on JS, this prevents a hardware keyboard's focused
    // field from being blurred when no software keyboard occupies space.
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
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
  };
}
