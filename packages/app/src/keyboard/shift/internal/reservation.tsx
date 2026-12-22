import { useContext } from "react";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { KeyboardViewportClearance, KeyboardTranslationContext, useKeyboardShift } from "./context";
import { resolveKeyboardLift, resolveKeyboardOverlap } from "./policy";

/**
 * The space the keyboard covers, as a block sized by the keyboard's start and end events
 * (`layoutShift`), never per frame. It ends a stationary frame whose footer rides a
 * `KeyboardTranslateView`, so the frame's content shrinks above the keyboard (the fullscreen
 * composer).
 */
export function KeyboardReservation() {
  const { layoutShift } = useKeyboardShift();
  const clearance = useContext(KeyboardViewportClearance);
  const reservation = useAnimatedStyle(() => ({
    height: resolveKeyboardOverlap(layoutShift.value, clearance),
  }));
  return <Animated.View style={reservation} />;
}

/**
 * The far end of an inverted list inside a `KeyboardTranslateView`, sized every frame to the
 * view's lift: the part of the list the lift pushes past the top of a clipping frame. With it, the
 * list's far-end rows scroll into view while the keyboard is up.
 *
 * An inverted list's offset counts from its near end, so growing this block moves no row. As it
 * shrinks with the keyboard, the scroll view clamps its offset in the same layout pass, so the
 * far-end rows hold at the top edge in the frame the lift changes. Correcting the offset with a
 * scroll command instead lands a frame after the lift on Android, and the rows dip.
 */
export function KeyboardLiftReservation() {
  const { shift } = useKeyboardShift();
  const { translation } = useContext(KeyboardTranslationContext);
  const reservation = useAnimatedStyle(() => ({
    height: resolveKeyboardLift({ shift: shift.value, ...translation }),
  }));
  return <Animated.View style={reservation} />;
}
