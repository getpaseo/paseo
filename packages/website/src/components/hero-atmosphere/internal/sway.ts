// A spray moves only when the cursor brushes through its own leaves: the nearest in-focus spray
// under the cursor takes a push and springs back. Sprays without hit geometry never move.
import { type Vec, clamp } from "./geometry";
import type { SprayHit } from "./scene";

export interface SwayingSpray {
  hit: SprayHit;
  /** Bounding box of the hit points in spray coordinates: [minX, minY, maxX, maxY]. */
  bounds: [number, number, number, number];
  /** Stem base within the hero. */
  origin: Vec;
  /** Current swing in degrees, and its angular velocity. */
  angle: number;
  velocity: number;
  isMoving: boolean;
}

const STIFFNESS = 30;
const DAMPING = 4.2;

export function createSwayingSpray(hit: SprayHit): SwayingSpray {
  const bounds: SwayingSpray["bounds"] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let k = 0; k < hit.points.length; k += 2) {
    bounds[0] = Math.min(bounds[0], hit.points[k]);
    bounds[1] = Math.min(bounds[1], hit.points[k + 1]);
    bounds[2] = Math.max(bounds[2], hit.points[k]);
    bounds[3] = Math.max(bounds[3], hit.points[k + 1]);
  }
  return { hit, bounds, origin: { x: 0, y: 0 }, angle: 0, velocity: 0, isMoving: false };
}

interface Touch {
  spray: SwayingSpray;
  /** 0 on a leaf's midrib … 1 at the edge of its reach. */
  depth: number;
  /** The touched sample point, in spray coordinates. */
  point: Vec;
}

/** The spray the cursor is in: the nearest layer first, then the closest leaf. */
function touchedSpray(sprays: readonly SwayingSpray[], cursor: Vec): Touch | null {
  let touch: Touch | null = null;
  let bestKey = Infinity;
  for (const spray of sprays) {
    const { hit, bounds } = spray;
    const lx = cursor.x - spray.origin.x;
    const ly = cursor.y - spray.origin.y;
    const outside =
      lx < bounds[0] - hit.radius ||
      ly < bounds[1] - hit.radius ||
      lx > bounds[2] + hit.radius ||
      ly > bounds[3] + hit.radius;
    if (outside) {
      continue;
    }
    let nearest = Infinity;
    let point = { x: 0, y: 0 };
    for (let k = 0; k < hit.points.length; k += 2) {
      const ex = hit.points[k] - lx;
      const ey = hit.points[k + 1] - ly;
      const e = ex * ex + ey * ey;
      if (e < nearest) {
        nearest = e;
        point = { x: hit.points[k], y: hit.points[k + 1] };
      }
    }
    const depth = Math.sqrt(nearest) / hit.radius;
    const key = -hit.rank * 10 + depth;
    if (depth < 1 && key < bestKey) {
      bestKey = key;
      touch = { spray, depth, point };
    }
  }
  return touch;
}

/** The cursor moving through the sprays gives the one it touches a push. */
export function brushSprays(
  sprays: readonly SwayingSpray[],
  cursor: Vec,
  cursorVelocity: Vec,
  dt: number,
): void {
  const touch = touchedSpray(sprays, cursor);
  if (!touch) {
    return;
  }
  const { spray, depth, point } = touch;
  const weight = (1 - depth * depth) * (1 - depth * depth);
  const lever = Math.max(70, Math.hypot(point.x, point.y));
  // Crossing the stem turns it with the cursor. Running along the stem has no leverage, so that
  // part nudges the spray aside instead, away from whichever side of the leaf the cursor is on.
  const across =
    point.x * (cursor.y - spray.origin.y - point.y) -
    point.y * (cursor.x - spray.origin.x - point.x);
  const side = -clamp(across / lever / 12, -1, 1);
  const turning = point.x * cursorVelocity.y - point.y * cursorVelocity.x;
  const along = Math.abs(point.x * cursorVelocity.x + point.y * cursorVelocity.y);
  const rate = clamp(
    ((turning + 0.35 * side * along) / (lever * lever)) * (180 / Math.PI),
    -400,
    400,
  );
  spray.velocity += (spray.hit.gain * rate - spray.velocity) * weight * Math.min(1, dt * 10);
  spray.isMoving = true;
}

/** Springs each moving spray back toward rest; it stops once it has settled. */
export function settleSprays(sprays: readonly SwayingSpray[], dt: number): void {
  for (const spray of sprays) {
    if (!spray.isMoving) {
      continue;
    }
    const max = spray.hit.maxSwing;
    const q = spray.angle / max;
    spray.velocity += (-STIFFNESS * spray.angle * (1 + q * q) - DAMPING * spray.velocity) * dt;
    spray.angle = clamp(spray.angle + spray.velocity * dt, -1.6 * max, 1.6 * max);
    if (Math.abs(spray.angle) < 0.004 && Math.abs(spray.velocity) < 0.03) {
      spray.angle = 0;
      spray.velocity = 0;
      spray.isMoving = false;
    }
  }
}
