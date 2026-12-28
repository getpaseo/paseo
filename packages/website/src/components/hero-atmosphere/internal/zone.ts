// The zone a butterfly keeps to: a rectangle with rounded corners on its side of the hero, sized
// around the page content, and the distances and directions the flight model steers by near its edge.
import type { Side } from "./arrangement";
import { type Vec, vec } from "./geometry";
import { BUTTERFLY_RANGE } from "./scene";

/** A rectangle with rounded corners that the butterfly stays inside. */
export interface Zone {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** A horizontal extent, in px from the hero's left edge. */
export interface Span {
  left: number;
  right: number;
}

/** The mockup's sides and top. */
export interface MockupBox extends Span {
  top: number;
}

/** The hero content the zones stay clear of, in px from the hero's top-left corner. */
export interface HeroContent {
  width: number;
  /** The headline's text. */
  headline: Span;
  /** Where the mockup settles once its entrance ends. Null on a page without one. */
  mockup: MockupBox | null;
}

const CORNER = 56;
/** Room left between a zone and the content: about a wingspan, so no wing is drawn over it. */
const CLEARANCE = { headline: 44, mockup: 28 } as const;
/** A side narrower or shorter than this has no room to fly. */
const MIN_ZONE = 90;

/**
 * Each side's zone: within the butterfly's range, short of the headline, and ending above the mockup
 * where the mockup runs under it. The mockup sits in front of the scene, so a butterfly below its top
 * would fly out of sight. Null for a side without room to fly.
 */
export function sideZones(content: HeroContent): Record<Side, Zone | null> {
  const { edgeMin, edgeMax, top, bottom } = BUTTERFLY_RANGE;
  const { width, headline, mockup } = content;
  const left = {
    x0: edgeMin,
    x1: Math.min(edgeMax, headline.left - CLEARANCE.headline),
    y0: top,
    y1: bottom,
  };
  const right = {
    x0: Math.max(width - edgeMax, headline.right + CLEARANCE.headline),
    x1: width - edgeMin,
    y0: top,
    y1: bottom,
  };
  return {
    left: roomy(aboveMockup(left, mockup)),
    right: roomy(aboveMockup(right, mockup)),
  };
}

function aboveMockup(zone: Zone, mockup: MockupBox | null): Zone {
  if (!mockup) {
    return zone;
  }
  const isOverMockup =
    zone.x1 + CLEARANCE.mockup > mockup.left && zone.x0 - CLEARANCE.mockup < mockup.right;
  if (!isOverMockup) {
    return zone;
  }
  return { ...zone, y1: Math.min(zone.y1, mockup.top - CLEARANCE.mockup) };
}

function roomy(zone: Zone): Zone | null {
  if (zone.x1 - zone.x0 > MIN_ZONE && zone.y1 - zone.y0 > MIN_ZONE) {
    return zone;
  }
  return null;
}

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
