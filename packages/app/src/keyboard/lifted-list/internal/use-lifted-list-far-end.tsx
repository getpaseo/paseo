import { useCallback, useMemo, type Component, type RefObject } from "react";
import {
  measure,
  scrollTo,
  useAnimatedReaction,
  useAnimatedRef,
  useScrollOffset,
  useSharedValue,
} from "react-native-reanimated";
import { KeyboardReservation, useKeyboardShift } from "@/keyboard/shift";
import { farEndOffsetLimit } from "./model";

/**
 * Keeps every row of an inverted list reachable while a `KeyboardTranslateView` lifts it with the
 * keyboard, at the keyboard's full height, and its frame clips what rises past the top.
 *
 * `farEnd` reserves the keyboard's height at the list's far end while the keyboard is up. It is
 * sized at the keyboard's start and end events, and growing or shrinking it moves no row: an
 * inverted list's offset counts from its near end. As the keyboard drops, the list's top edge
 * comes back into view; the offset is clamped on the UI thread, frame by frame, so the far-end rows
 * stay at that edge instead of showing the reservation as a blank band, and nothing is left to
 * clamp when the reservation goes.
 *
 * The list needs: the ref (a React Native scroll view, or a list that renders one), a far-end
 * slot for `farEnd`, and `onContentSizeChange`. Pass the caller's own ref as `forwardRef` to keep
 * it pointing at the list.
 */
export function useLiftedListFarEnd<T extends Component>(forwardRef?: RefObject<T | null>) {
  const { shift, layoutShift } = useKeyboardShift();
  const listRef = useAnimatedRef<Component>();
  const offset = useScrollOffset(listRef);
  const contentHeight = useSharedValue(0);

  useAnimatedReaction(
    () => shift.value,
    (lift, previousLift) => {
      if (previousLift === null || lift >= previousLift) return;
      const viewport = measure(listRef);
      if (!viewport) return;
      const limit = farEndOffsetLimit({
        contentHeight: contentHeight.value,
        reserved: layoutShift.value,
        viewportHeight: viewport.height,
        lift,
      });
      if (offset.value > limit) scrollTo(listRef, 0, limit, false);
    },
  );

  const ref = useCallback(
    (node: T | null) => {
      listRef(node);
      if (forwardRef) forwardRef.current = node;
    },
    [forwardRef, listRef],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      contentHeight.value = height;
    },
    [contentHeight],
  );
  const farEnd = useMemo(() => <KeyboardReservation />, []);

  return { ref, farEnd, onContentSizeChange };
}
