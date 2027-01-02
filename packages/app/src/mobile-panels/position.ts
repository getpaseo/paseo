import { Easing } from "react-native-reanimated";

export const PANEL_SLIDE_DURATION_MS = 220;
export const PANEL_SLIDE_BEZIER = [0.25, 0.1, 0.25, 1] as const;

/**
 * The same slide as a spring that stops where it first reaches its target. It follows the curve
 * above to within about 1% of the travel, so `samplePanelPosition` holds for it too. Refit it when
 * the curve or the duration changes.
 */
export const PANEL_SLIDE_SPRING = { stiffness: 555, damping: 40, mass: 1 } as const;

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

/** What a platform animates. Both calls replace whatever is running. */
export interface PanelPositionSurface {
  set(position: number): void;
  slide(to: number, onFinished: () => void): void;
}

/**
 * Feeds positions to a surface in the order the UI thread issued them. A position can reach JS
 * twice (inline and queued) and a queued one can arrive after a newer inline one, so anything not
 * newer than the last applied is dropped. Redundant held `set` calls at the already-held position
 * are skipped so viewport/dock updates do not flush no-op native writes.
 */
export function createPanelPositionSink(
  surface: PanelPositionSurface,
  onArrive: (seq: number) => void,
  initialPosition?: number,
): (position: PanelPosition) => void {
  let appliedSeq = 0;
  let heldPosition: number | null = initialPosition ?? null;
  return (position) => {
    const { seq, to } = position;
    if (seq <= appliedSeq) {
      return;
    }
    appliedSeq = seq;
    if (isPanelPositionHeld(position)) {
      if (heldPosition === to) {
        return;
      }
      heldPosition = to;
      surface.set(to);
      return;
    }
    heldPosition = null;
    surface.slide(to, () => {
      if (appliedSeq === seq) {
        heldPosition = to;
      }
      onArrive(seq);
    });
  };
}
