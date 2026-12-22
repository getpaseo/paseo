import { getIndicatorSteps } from "@/components/indicator-motion/steps";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";

// The running indicator is a status dot with a rotating ring around it, and the whole set of
// numbers below is a budget rather than four independent choices. The centre matches every other
// filled status circle; the gap and stroke grow outward from it without changing that shared size.
export const STATUS_RING_GAP = 1.5;
export const STATUS_RING_STROKE = 1.5;
// Derived outward from the dot, which means the dot is not a free variable: shrink it without
// opening the gap by the same amount and the ring closes in behind it, the whole mark scales
// down, and nothing about how the centre reads against the ring actually changes.
export const STATUS_RING_SIZE =
  STATUS_INDICATOR_FILLED_DOT_SIZE + (STATUS_RING_GAP + STATUS_RING_STROKE) * 2;

// The knockout margin, and the reason the frame is wider than the ring. These indicators sit on
// the bottom-right corner of an agent or project icon, and a dot only stays readable there
// because it carries a ring of surface colour separating it from the art underneath. A ring drawn
// out to the frame's edge has no such separation and collides with the icon, so the frame is the
// knockout and the ring lives inside it.
export const STATUS_RING_HALO_INSET = 1;
export const STATUS_RING_FRAME_SIZE = STATUS_RING_SIZE + STATUS_RING_HALO_INSET * 2;

// The track and the quarter riding it are the same color and differ only here. The track is low
// enough that the quarter is unmistakably the thing moving, high enough that the ring still reads
// as a ring when the quarter is on the far side of it. The quarter is held off full so the centre
// dot stays the solid part of the mark — the ring is what the dot is doing, not a second dot.
export const STATUS_RING_TRACK_OPACITY = 0.3;
export const STATUS_RING_HEAD_OPACITY = 0.9;

// The waiting mark keeps the running ring's stroke and colour but drops the dot and the motion:
// one circle stroked with a dash pattern, so each dash is a short arc with its ends cut along the
// radius. Nothing is in flight, so nothing turns.
//
// It is drawn smaller than the running ring and centred in the same frame. The frame and its
// knockout stay the size the running ring needs, so nothing around the mark moves; the difference
// is negative space between the ring and the icon art the knockout sits on.
//
// Wherever the ring is drawn, and at whatever diameter, it keeps STATUS_RING_STROKE: only the
// radius changes with the size, so a large ring never reads thinner than a small one.
export const STATUS_WAITING_DASH_COUNT = 8;
export const STATUS_WAITING_RING_SIZE = 10;
export const STATUS_WAITING_RING_RADIUS = (STATUS_WAITING_RING_SIZE - STATUS_RING_STROKE) / 2;
// A dash and the gap after it are the same length, so the 8 dashes and 8 gaps close the circle
// with nothing left over at the start point.
export function statusWaitingDashLength(radius: number): number {
  return (2 * Math.PI * radius) / STATUS_WAITING_DASH_COUNT / 2;
}
// A stroked circle starts at three o'clock. Half a dash short of twelve puts a dash, not a gap,
// across the top, so the mark is symmetric about both axes.
export const STATUS_WAITING_START_ANGLE = -90 - 360 / STATUS_WAITING_DASH_COUNT / 4;

// One period for every ring in the app. Each platform runs the rings off one clock that does not
// depend on when a ring mounted, so a row that appears mid-flight lands in step with the rings
// already turning.
export const STATUS_RING_PERIOD_MS = 900;

// The quarter takes thirty positions a second, not one per display refresh: 27 per turn, on the
// indicators' step grid. A window is redrawn every time the ring moves, so a ring that moves with
// the display holds the whole window at the display's rate for as long as an agent runs. Each
// position is one the smooth turn passes through, 1.2 px further along a 12 px ring.
export const STATUS_RING_STEPS = getIndicatorSteps(STATUS_RING_PERIOD_MS);

/**
 * Re-anchors a corner status dot's offset for the ring that replaces it.
 *
 * The dots this replaces are pinned to an icon's bottom-right corner rather than centred in a
 * slot, so growing them in place would walk the indicator off the corner. Callers keep their
 * existing dot offset and pass it through here to grow around the same centre point.
 */
export function getStatusRingOffset(dotOffset: number, dotSize: number): number {
  return dotOffset - (STATUS_RING_FRAME_SIZE - dotSize) / 2;
}
