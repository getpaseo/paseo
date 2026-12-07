import { createContext, useContext, useMemo, type ReactElement } from "react";
import { Platform } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";

const IndependentScrollGestureContext = createContext<ReturnType<typeof Gesture.Native> | null>(
  null,
);

/** The native scroll gesture of the enclosing boundary, for gestures that must not cancel it. */
export function useIndependentScrollGesture(): ReturnType<typeof Gesture.Native> | null {
  return useContext(IndependentScrollGestureContext);
}

/**
 * Keeps a parent pan from interrupting an Android scroll and lets the list receive ACTION_UP
 * for the fling. With activation on start, child taps must join the native scroll gesture.
 * When activation waits for the scroll view to intercept a drag, ordinary pressables receive taps.
 */
export function IndependentScrollBoundary({
  children,
  activateOnStart = true,
}: {
  children: ReactElement;
  activateOnStart?: boolean;
}) {
  const nativeScrollGesture = useMemo(
    () =>
      Gesture.Native()
        .shouldActivateOnStart(activateOnStart)
        .shouldCancelWhenOutside(false)
        .disallowInterruption(true),
    [activateOnStart],
  );

  if (Platform.OS !== "android") {
    return children;
  }

  return (
    <IndependentScrollGestureContext.Provider value={nativeScrollGesture}>
      <GestureDetector gesture={nativeScrollGesture}>{children}</GestureDetector>
    </IndependentScrollGestureContext.Provider>
  );
}
