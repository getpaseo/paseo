// Plane geometry and a seeded random source for the generated botanical artwork.

export interface Vec {
  x: number;
  y: number;
}

export function vec(x: number, y: number): Vec {
  return { x, y };
}
export function add(a: Vec, b: Vec): Vec {
  return vec(a.x + b.x, a.y + b.y);
}
export function sub(a: Vec, b: Vec): Vec {
  return vec(a.x - b.x, a.y - b.y);
}
export function mul(a: Vec, s: number): Vec {
  return vec(a.x * s, a.y * s);
}
export function perp(a: Vec): Vec {
  return vec(-a.y, a.x);
}
export function polar(angle: number, r: number): Vec {
  return vec(Math.cos(angle) * r, Math.sin(angle) * r);
}
export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
export function radians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}
export function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/** The shortest turn, in degrees from -180 to 180, from one heading to another. Headings may be any size. */
export function turnTo(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

function normalize(a: Vec): Vec {
  const length = Math.hypot(a.x, a.y) || 1;
  return vec(a.x / length, a.y / length);
}

export interface Random {
  (): number;
  range(lo: number, hi: number): number;
}

/** A small seeded generator (mulberry32), so the same seed always draws the same picture. */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Object.assign(next, { range: (lo: number, hi: number) => lo + (hi - lo) * next() });
}

/** One decimal place: enough for hairline artwork and keeps the markup small. */
export function fmt(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}
function point(p: Vec): string {
  return `${fmt(p.x)} ${fmt(p.y)}`;
}

export interface CurvePoint {
  p: Vec;
  /** Unit tangent. */
  d: Vec;
}

export function cubicAt(p0: Vec, p1: Vec, p2: Vec, p3: Vec, t: number): CurvePoint {
  const u = 1 - t;
  const p = vec(
    u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
    u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
  );
  const d = vec(
    3 * u * u * (p1.x - p0.x) + 6 * u * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x),
    3 * u * u * (p1.y - p0.y) + 6 * u * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y),
  );
  return { p, d: normalize(d) };
}

export function quadAt(p0: Vec, p1: Vec, p2: Vec, t: number): CurvePoint {
  const u = 1 - t;
  const p = vec(
    u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
  );
  const d = vec(
    2 * u * (p1.x - p0.x) + 2 * t * (p2.x - p1.x),
    2 * u * (p1.y - p0.y) + 2 * t * (p2.y - p1.y),
  );
  return { p, d: normalize(d) };
}

/** A smooth SVG path through the points (Catmull-Rom as cubic Béziers). */
export function smoothPath(points: Vec[], closed = false, tension = 0.5): string {
  const n = points.length;
  if (n < 2) {
    return "";
  }
  const at = (i: number) => {
    if (closed) {
      return points[(i + n) % n];
    }
    return points[clamp(i, 0, n - 1)];
  };
  let d = `M${point(points[0])}`;
  let last = n - 1;
  if (closed) {
    last = n;
  }
  for (let i = 0; i < last; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    const c1 = add(p1, mul(sub(p2, p0), tension / 3));
    const c2 = sub(p2, mul(sub(p3, p1), tension / 3));
    d += `C${point(c1)} ${point(c2)} ${point(p2)}`;
  }
  if (closed) {
    d += "Z";
  }
  return d;
}

/** A quadratic SVG segment from a to b that passes through m halfway. */
export function pathThrough(a: Vec, m: Vec, b: Vec): string {
  const control = vec(2 * m.x - (a.x + b.x) / 2, 2 * m.y - (a.y + b.y) / 2);
  return `M${point(a)}Q${point(control)} ${point(b)}`;
}

export function linePath(a: Vec, b: Vec): string {
  return `M${point(a)}L${point(b)}`;
}
