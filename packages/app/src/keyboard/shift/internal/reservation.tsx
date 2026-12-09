import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useKeyboardShift } from "./context";

/**
 * The space the keyboard covers, as a block sized by the keyboard's start and end events
 * (`layoutShift`), never per frame. It ends a stationary frame whose footer rides a
 * `KeyboardTranslateView`, so the frame's content shrinks above the keyboard (the fullscreen
 * composer). A list takes it only at its far end, and only inverted, where its size changing
 * moves no row (`useLiftedListFarEnd`).
 */
export function KeyboardReservation() {
  const { layoutShift } = useKeyboardShift();
  const reservation = useAnimatedStyle(() => ({ height: layoutShift.value }));
  return <Animated.View style={reservation} />;
}
