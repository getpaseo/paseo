import { useContext } from "react";
import { KeyboardTargetShiftContext, KeyboardTranslationContext } from "./context";
import { resolveKeyboardLift } from "./policy";

/**
 * How far the nearest KeyboardTranslateView lifts its content once the keyboard reaches the shift it
 * is at or moving to. The top of that content is clipped by the same distance while it is lifted.
 */
export function useKeyboardTargetLift(): number {
  const { translation } = useContext(KeyboardTranslationContext);
  const shift = useContext(KeyboardTargetShiftContext);
  return resolveKeyboardLift({ shift, ...translation });
}
