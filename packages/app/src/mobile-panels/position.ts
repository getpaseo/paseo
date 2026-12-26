import { Easing } from "react-native-reanimated";

export const PANEL_SLIDE_DURATION_MS = 220;
export const PANEL_SLIDE_BEZIER = [0.25, 0.1, 0.25, 1] as const;

/**
 * Where the drawers are, as the UI thread knows it: held at `to`, or sliding there since
 * `startMs`. A platform driver renders each new `seq`.
 */
export interface PanelPosition {
  seq: number;
  from: number;
  to: number;
  startMs: number;
}

/** Held, as opposed to sliding. */
export function isPanelPositionHeld({ from, to }: PanelPosition): boolean {
  "worklet";
  return from === to;
}

/**
 * The position at `nowMs`. A native-driven slide never reports its frames back, so the UI thread
 * derives them from the same curve and duration.
 */
export function samplePanelPosition(position: PanelPosition, nowMs: number): number {
  "worklet";
  if (isPanelPositionHeld(position)) {
    return position.to;
  }
  const elapsed = (nowMs - position.startMs) / PANEL_SLIDE_DURATION_MS;
  const ease = Easing.bezierFn(...PANEL_SLIDE_BEZIER);
  const progress = ease(Math.max(0, Math.min(1, elapsed)));
  return position.from + (position.to - position.from) * progress;
}

/** The position once the slide `seq` issued finishes. A replaced slide changes nothing. */
export function arrivePanelPosition(position: PanelPosition, seq: number): PanelPosition {
  "worklet";
  return position.seq === seq ? { ...position, from: position.to } : position;
}

/** The panel a driver projects the position onto. */
export interface PanelProjection {
  isLeft: boolean;
  width: number;
  docked: boolean;
}

// A hidden overlay turns opaque on the first frame off center, on its own side only.
const OVERLAY_VISIBILITY_EDGE = 0.001;
const LEFT_OVERLAY_INPUT_RANGE = [-1, -OVERLAY_VISIBILITY_EDGE, 0, 1] as const;
const RIGHT_OVERLAY_INPUT_RANGE = [-1, 0, OVERLAY_VISIBILITY_EDGE, 1] as const;
const OPAQUE_OVERLAY = [1, 1, 1, 1] as const;
const LEFT_OVERLAY_VISIBILITY = [1, 1, 0, 0] as const;
const RIGHT_OVERLAY_VISIBILITY = [0, 0, 1, 1] as const;

export interface NativeOverlayOpacityInterpolation {
  inputRange: readonly [number, number, number, number];
  outputRange: readonly [number, number, number, number];
}

/**
 * Paired input/output interpolation ranges for the native overlay container's opacity.
 * On iOS 26+, `UIGlassEffect` inside a native-driven view mounted at opacity 0 fails to
 * initialize its glass backdrop even after the driver animates opacity back to 1. Closed
 * overlays are already translated offscreen (and backdrop fades to 0 independently), so iOS
 * keeps the overlay container opaque while Android keeps the zero-opacity hide.
 */
export function getNativeOverlayOpacityInterpolation({
  docked,
  isLeft,
  platformOs,
}: {
  docked: boolean;
  isLeft: boolean;
  platformOs: string;
}): NativeOverlayOpacityInterpolation {
  const inputRange = isLeft ? LEFT_OVERLAY_INPUT_RANGE : RIGHT_OVERLAY_INPUT_RANGE;
  if (docked || platformOs === "ios") {
    return { inputRange, outputRange: OPAQUE_OVERLAY };
  }
  return {
    inputRange,
    outputRange: isLeft ? LEFT_OVERLAY_VISIBILITY : RIGHT_OVERLAY_VISIBILITY,
  };
}

/** What a platform animates. Both calls replace whatever is running. */
export interface PanelPositionSurface {
  set(position: number): void;
  slide(to: number, onFinished: () => void): void;
}

/**
 * Feeds positions to a surface in the order the UI thread issued them. A position can reach JS
 * twice (inline and queued) and a queued one can arrive after a newer inline one, so anything not
 * newer than the last applied is dropped.
 */
export function createPanelPositionSink(
  surface: PanelPositionSurface,
  onArrive: (seq: number) => void,
): (position: PanelPosition) => void {
  let appliedSeq = 0;
  return (position) => {
    const { seq, to } = position;
    if (seq <= appliedSeq) {
      return;
    }
    appliedSeq = seq;
    if (isPanelPositionHeld(position)) {
      surface.set(to);
      return;
    }
    surface.slide(to, () => onArrive(seq));
  };
}
