import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useKeyboardShift } from "./context";

/**
 * The space the keyboard covers, as a block sized by the keyboard's start and end events
 * (`layoutShift`), never per frame. Two places use it:
 * - The end of a stationary frame, whose footer rides a `KeyboardTranslateView`: the frame's
 *   content shrinks above the keyboard (the fullscreen composer).
 * - The far end of a list that a `KeyboardTranslateView` lifts, with no gap or clearance, past a
 *   clipping frame: the far end scrolls back into view. Lists keep the end the user sees fixed
 *   when the far end grows, so no row moves.
 */
export function KeyboardReservation() {
  const { layoutShift } = useKeyboardShift();
  const reservation = useAnimatedStyle(() => ({ height: layoutShift.value }));
  return <Animated.View style={reservation} />;
}
