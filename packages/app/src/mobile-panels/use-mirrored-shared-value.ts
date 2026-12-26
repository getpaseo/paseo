import { useLayoutEffect } from "react";
import { useSharedValue } from "react-native-reanimated";

/**
 * A React value for style worklets. It is written in a layout effect, so a resize or dock change
 * updates before paint without tearing down and re-registering the style mappers.
 */
export function useMirroredSharedValue<Value>(value: Value) {
  const shared = useSharedValue(value);
  useLayoutEffect(() => {
    shared.value = value;
  }, [shared, value]);
  return shared;
}
