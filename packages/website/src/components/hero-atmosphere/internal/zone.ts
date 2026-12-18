// The zone a butterfly keeps to: a rectangle with rounded corners, and the distances and
// directions the flight model steers by near its edge.
import { type Vec, vec } from "./geometry";

/** A rectangle with rounded corners that the butterfly stays inside. */
export interface Zone {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

const CORNER = 56;

/** Signed distance to the zone's rounded rectangle: negative inside. */
export function zoneDistance(z: Zone, x: number, y: number): number {
  const hx = (z.x1 - z.x0) / 2;
  const hy = (z.y1 - z.y0) / 2;
  const r = Math.min(CORNER, hx, hy);
  const qx = Math.abs(x - (z.x0 + z.x1) / 2) - (hx - r);
  const qy = Math.abs(y - (z.y0 + z.y1) / 2) - (hy - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

export function zoneNormal(z: Zone, x: number, y: number): Vec {
  const gx = zoneDistance(z, x + 1, y) - zoneDistance(z, x - 1, y);
  const gy = zoneDistance(z, x, y + 1) - zoneDistance(z, x, y - 1);
  const g = Math.hypot(gx, gy) || 1;
  return vec(gx / g, gy / g);
}

/** The point moved inside the zone until it is at least `inset` from the edge. */
export function pullInside(z: Zone, x: number, y: number, inset: number): Vec {
  for (let i = 0; i < 3; i++) {
    const s = zoneDistance(z, x, y);
    if (s <= -inset) {
      break;
    }
    const n = zoneNormal(z, x, y);
    x -= n.x * (s + inset);
    y -= n.y * (s + inset);
  }
  return vec(x, y);
}
