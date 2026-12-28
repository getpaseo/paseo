/**
 * Pure state machine for the flick that closes the keyboard over a list.
 *
 * Native keyboardDismissMode cannot express this interaction: "on-drag"
 * dismisses on the first pixel, and iOS "interactive" only follows a finger
 * that reaches the keyboard. We therefore classify the list's existing scroll
 * gesture at release instead of introducing a competing pan recognizer.
 */

const DISMISS_VELOCITY_POINTS_PER_MS = 1.5;
const RELEASE_SAMPLE_MIN_MS = 30;

/**
 * The end of the scroll content away from the focused field: the content start for the chat's
 * older messages, the content end for an inverted list. A flick toward it closes the keyboard.
 */
export type FarEnd = "start" | "end";

/**
 * The subset of a native scroll event used by the classifier. React Native's
 * type omits `nativeEvent.timestamp`, although iOS and Android both send it.
 */
export interface ScrollKeyboardDismissEvent {
  timeStamp: number;
  nativeEvent: {
    contentOffset: { y: number };
    timestamp?: number;
  };
}

interface DragSamples {
  startTs: number;
  startY: number;
  sampleTs: number;
  sampleY: number;
  previousSampleTs: number;
  previousSampleY: number;
}

export type ScrollKeyboardDismissGesture =
  | { phase: "idle" }
  | { phase: "dragging"; farEnd: FarEnd; samples: DragSamples };

export const IDLE_SCROLL_KEYBOARD_DISMISS_GESTURE: ScrollKeyboardDismissGesture = Object.freeze({
  phase: "idle",
});

function resolveEventTimeMs(event: ScrollKeyboardDismissEvent): number {
  const nativeTimestamp = event.nativeEvent.timestamp;
  if (typeof nativeTimestamp === "number" && nativeTimestamp > 0) {
    return nativeTimestamp;
  }
  return event.timeStamp;
}

export function beginDrag(
  event: ScrollKeyboardDismissEvent,
  farEnd: FarEnd,
): ScrollKeyboardDismissGesture {
  const timestamp = resolveEventTimeMs(event);
  const offsetY = event.nativeEvent.contentOffset.y;
  return {
    phase: "dragging",
    farEnd,
    samples: {
      startTs: timestamp,
      startY: offsetY,
      sampleTs: timestamp,
      sampleY: offsetY,
      previousSampleTs: 0,
      previousSampleY: 0,
    },
  };
}

export function recordScroll(
  gesture: ScrollKeyboardDismissGesture,
  event: ScrollKeyboardDismissEvent,
): ScrollKeyboardDismissGesture {
  if (gesture.phase === "idle") {
    return gesture;
  }

  const timestamp = resolveEventTimeMs(event);
  if (timestamp - gesture.samples.sampleTs < RELEASE_SAMPLE_MIN_MS) {
    return gesture;
  }

  const { samples } = gesture;
  return {
    phase: "dragging",
    farEnd: gesture.farEnd,
    samples: {
      startTs: samples.startTs,
      startY: samples.startY,
      sampleTs: timestamp,
      sampleY: event.nativeEvent.contentOffset.y,
      previousSampleTs: samples.sampleTs,
      previousSampleY: samples.sampleY,
    },
  };
}

export function releaseDrag(
  gesture: ScrollKeyboardDismissGesture,
  event: ScrollKeyboardDismissEvent,
): { gesture: ScrollKeyboardDismissGesture; shouldDismiss: boolean } {
  if (gesture.phase === "idle") {
    return { gesture, shouldDismiss: false };
  }

  const releaseTs = resolveEventTimeMs(event);
  const releaseY = event.nativeEvent.contentOffset.y;
  const { samples } = gesture;

  // The release event carries the gesture's true endpoint. The final onScroll
  // event can still be stale when a short flick lands.
  let spanStartTs = samples.startTs;
  let spanStartY = samples.startY;
  if (releaseTs - samples.sampleTs >= RELEASE_SAMPLE_MIN_MS) {
    spanStartTs = samples.sampleTs;
    spanStartY = samples.sampleY;
  } else if (samples.previousSampleTs > 0) {
    spanStartTs = samples.previousSampleTs;
    spanStartY = samples.previousSampleY;
  }

  // Moving toward the content start lowers the offset.
  const spanDurationMs = releaseTs - spanStartTs;
  const towardStart = spanStartY - releaseY;
  const towardFarEnd = gesture.farEnd === "start" ? towardStart : -towardStart;
  const towardFarEndVelocity = spanDurationMs > 0 ? towardFarEnd / spanDurationMs : 0;

  return {
    gesture: IDLE_SCROLL_KEYBOARD_DISMISS_GESTURE,
    shouldDismiss: towardFarEndVelocity > DISMISS_VELOCITY_POINTS_PER_MS,
  };
}
