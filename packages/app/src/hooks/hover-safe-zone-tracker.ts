export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface HoverSafeZoneTrackerInput {
  getTriggerRect: () => RectLike | null;
  getContentRect: () => RectLike | null;
  onEnterSafeZone: () => void;
  onLeaveSafeZone: () => void;
}

export interface HoverSafeZoneTracker {
  pointerMoved(x: number, y: number): void;
  pointerLeftWindow(): void;
  windowBlurred(): void;
}

// Tracks the pointer's position relative to a hover card's "safe zone": the
// trigger, the content, and the rectangular bridge between them. The bridge
// lets the pointer cross the visual gap without dropping the hover. Fires
// `onEnterSafeZone` on every move that lands inside (so consumers can refresh
// timers) and `onLeaveSafeZone` once per inside→outside transition.
export function createHoverSafeZoneTracker(input: HoverSafeZoneTrackerInput): HoverSafeZoneTracker {
  const { getTriggerRect, getContentRect, onEnterSafeZone, onLeaveSafeZone } = input;
  // The pointer opened the card, so we start inside.
  let wasInside = true;

  function leave(): void {
    if (!wasInside) return;
    wasInside = false;
    onLeaveSafeZone();
  }

  return {
    pointerMoved(x, y) {
      if (isInsideSafeZone(getTriggerRect(), getContentRect(), x, y)) {
        wasInside = true;
        onEnterSafeZone();
        return;
      }
      leave();
    },
    pointerLeftWindow: leave,
    windowBlurred: leave,
  };
}

function isInsideRect(rect: RectLike | null, x: number, y: number): boolean {
  if (!rect) return false;
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function isInsideSafeZone(
  trigger: RectLike | null,
  content: RectLike | null,
  x: number,
  y: number,
): boolean {
  if (isInsideRect(trigger, x, y)) return true;
  if (isInsideRect(content, x, y)) return true;
  if (!trigger || !content) return false;
  return isInsideRect(computeHoverBridgeRect(trigger, content), x, y);
}

/**
 * Computes the rectangular bridge spanning the gap between a hover trigger and its card so moving
 * the pointer across the gap keeps the card open. Returns null if they touch or overlap.
 */
export function computeHoverBridgeRect(trigger: RectLike, content: RectLike): RectLike | null {
  return horizontalBridgeRect(trigger, content) ?? verticalBridgeRect(trigger, content);
}

// A card beside its trigger: the strip between them, stretched vertically to
// span both. If they overlap horizontally there's no horizontal bridge.
function horizontalBridgeRect(trigger: RectLike, content: RectLike): RectLike | null {
  const left = Math.min(trigger.right, content.right);
  const right = Math.max(trigger.left, content.left);
  if (left >= right) return null;
  return {
    left,
    right,
    top: Math.min(trigger.top, content.top),
    bottom: Math.max(trigger.bottom, content.bottom),
  };
}

// A card above or below its trigger: the strip between them, stretched
// horizontally to span both. If they overlap vertically there's no vertical bridge.
function verticalBridgeRect(trigger: RectLike, content: RectLike): RectLike | null {
  const top = Math.min(trigger.bottom, content.bottom);
  const bottom = Math.max(trigger.top, content.top);
  if (top >= bottom) return null;
  return {
    left: Math.min(trigger.left, content.left),
    right: Math.max(trigger.right, content.right),
    top,
    bottom,
  };
}
