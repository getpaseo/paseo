import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useKeyboardShift } from "./context";

/**
 * The space the keyboard covers, as a block at the end of a stationary frame. The keyboard's
 * start and end events size it (`layoutShift`); the frames in between belong to the
 * `KeyboardTranslateView` that carries the frame's footer.
 */
export function KeyboardReservation() {
  const { layoutShift } = useKeyboardShift();
  const reservation = useAnimatedStyle(() => ({ height: layoutShift.value }));
  return <Animated.View style={reservation} />;
}
