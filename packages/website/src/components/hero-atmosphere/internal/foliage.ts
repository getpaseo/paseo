// Engraved foliage. Each leaf grows from a curved midrib; hatch strokes follow the secondary veins,
// dense on the shaded half and broken on the lit half. Output is SVG markup painted with
// currentColor, so the surrounding layer decides the ink.
import {
  type Random,
  type Vec,
  add,
  clamp,
  cubicAt,
  fmt,
  lerp,
  linePath,
  mul,
  pathThrough,
  perp,
  polar,
  quadAt,
  radians,
  smoothPath,
  vec,
} from "./geometry";

export type LeafShape = "ovate" | "lance";

/** Classes the stylesheet paints; the generator only says which surface each path is. */
export const FOLIAGE_CLASS = { ground: "leaf-ground" } as const;

/** Exponents for the two halves of a leaf's outline: higher is fuller toward the tip. */
interface LeafCurve {
  a: number;
  b: number;
}

const SHAPES: Record<LeafShape, LeafCurve> = {
  ovate: { a: 0.62, b: 1.08 },
  lance: { a: 0.85, b: 1.25 },
};

interface LeafOptions {
  length: number;
  /** Half width at the widest point. */
  width: number;
  /** -1..1 curvature of the midrib. */
  bend: number;
  shape: LeafShape;
  /** Pixels between hatch strokes along the midrib. */
  gap: number;
  /** Direction the light travels. */
  light: Vec;
  /** 0..1; 1 is the finest engraving. */
  detail: number;
  /** A flat shape with no line work: out-of-focus leaves. */
  silhouette: boolean;
  /** Fill the leaf with the ground colour so it hides what lies behind it. */
  ground: boolean;
}

interface Leaf {
  svg: string;
  tip: Vec;
  mid: Vec;
}

function leaf(base: Vec, angle: number, o: LeafOptions, random: Random): Leaf {
  const dir = polar(angle, 1);
  const tip = add(base, mul(dir, o.length));
  const control = add(
    add(base, mul(dir, o.length * 0.5)),
    mul(perp(dir), o.bend * o.length * 0.28),
  );
  const { a, b } = SHAPES[o.shape];
  const peak = Math.pow(a / (a + b), a) * Math.pow(b / (a + b), b);
  const halfWidth = (t: number) => (o.width * Math.pow(t, a) * Math.pow(1 - t, b)) / peak;
  const at = (t: number, offset: number): Vec => {
    const s = quadAt(base, control, tip, clamp(t, 0, 1));
    return add(s.p, mul(perp(s.d), offset));
  };

  const steps = 22;
  const left: Vec[] = [];
  const right: Vec[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    left.push(at(t, halfWidth(t)));
    right.push(at(t, -halfWidth(t)));
  }
  // Up one margin and back down the other, without repeating the base and the tip.
  const around = [...left];
  for (let i = right.length - 2; i > 0; i--) {
    around.push(right[i]);
  }
  const outline = smoothPath(around, true, 0.5);

  // The shaded half is the one whose outward normal points along the light.
  const middle = quadAt(base, control, tip, 0.5);
  const normal = perp(middle.d);
  const shadeSide = normal.x * o.light.x + normal.y * o.light.y > 0 ? 1 : -1;
  const hatch = hatchStrokes(o, shadeSide, at, halfWidth, random);

  const rib: Vec[] = [];
  for (let i = 0; i <= 8; i++) {
    rib.push(at((i / 8) * 0.96, 0));
  }

  if (o.silhouette) {
    return { svg: `<path d="${outline}" fill="currentColor" stroke="none"/>`, tip, mid: middle.p };
  }
  let svg = "";
  if (o.ground) {
    svg += `<path d="${outline}" class="${FOLIAGE_CLASS.ground}" stroke="none"/>`;
  }
  svg += `<path d="${outline}" fill="none" stroke-width="${fmt(0.75 * lerp(1.4, 1, o.detail))}"/>`;
  svg += `<path d="${hatch}" fill="none" stroke-width="${fmt(lerp(1.1, 0.62, o.detail))}"/>`;
  svg += `<path d="${smoothPath(rib)}" fill="none" stroke-width="${fmt(lerp(1.3, 0.95, o.detail))}"/>`;
  return { svg, tip, mid: middle.p };
}

function hatchStrokes(
  o: LeafOptions,
  shadeSide: number,
  at: (t: number, offset: number) => Vec,
  halfWidth: (t: number) => number,
  random: Random,
): string {
  const dt = o.gap / o.length;
  const sweep = 0.17;
  let hatch = "";
  for (const side of [1, -1]) {
    const shaded = side === shadeSide;
    let k = 0;
    for (
      let t0 = 0.035 + random() * dt;
      t0 < 0.93;
      t0 += dt * (shaded ? 1 : 1.9) * random.range(0.86, 1.14), k++
    ) {
      const t1 = Math.min(0.985, t0 + sweep * (1 - t0 * 0.35));
      // u runs from the midrib (0) to the margin (1).
      const [u0, u1] = hatchSpan(shaded, k, random);
      const along = (u: number) => {
        const t = lerp(t0, t1, Math.pow(u, 1.25));
        return at(t, side * halfWidth(t) * u);
      };
      hatch += pathThrough(along(u0), along((u0 + u1) / 2), along(u1));
    }
  }
  return hatch;
}

/** The lit half gets short strokes hugging the midrib plus occasional margin ticks. */
function hatchSpan(shaded: boolean, k: number, random: Random): [number, number] {
  if (shaded) {
    if (random() < 0.12) {
      return [0.04, random.range(0.7, 0.9)];
    }
    return [0.04, 1];
  }
  if (k % 3 === 2) {
    return [random.range(0.74, 0.84), 1];
  }
  return [0.04, random.range(0.34, 0.6)];
}

export interface SprayOptions {
  /** Stem length. */
  length: number;
  /** Initial heading in radians. */
  angle: number;
  /** Signed curvature of the stem. */
  curl: number;
  leaves: number;
  leafLength: number;
  /** Half width over length. */
  leafWidth: number;
  shape: LeafShape;
  gap: number;
  light: Vec;
  detail: number;
  silhouette: boolean;
  ground: boolean;
  /** Side sprays forking off the stem. */
  branches: number;
}

export interface Spray {
  svg: string;
  /** A point near the tip of each leaf, where a butterfly could sit. */
  tips: Vec[];
  leaves: LeafAxis[];
}

/** A leaf's midrib, from its middle to its tip. */
export interface LeafAxis {
  mid: Vec;
  tip: Vec;
}

/** A side spray forking off the stem `t` of the way along it. */
interface Fork {
  t: number;
  side: number;
}

const SPREAD_DEGREES = 52;

export function spray(origin: Vec, o: SprayOptions, random: Random, depth = 0): Spray {
  const dir = polar(o.angle, 1);
  const n = perp(dir);
  const p1 = add(origin, mul(dir, o.length * 0.35));
  const p2 = add(add(origin, mul(dir, o.length * 0.7)), mul(n, o.curl * o.length * 0.22));
  const p3 = add(add(origin, mul(dir, o.length)), mul(n, o.curl * o.length * 0.5));
  const stemAt = (t: number) => cubicAt(origin, p1, p2, p3, t);

  // The stem, drawn in tapering segments.
  let stem = "";
  const segments = 4;
  for (let i = 0; i < segments; i++) {
    const points: Vec[] = [];
    for (let j = 0; j <= 6; j++) {
      points.push(stemAt((i + j / 6) / segments).p);
    }
    const width = lerp(1.7, 0.8, i / (segments - 1)) * (depth ? 0.8 : 1);
    stem += `<path d="${smoothPath(points)}" fill="none" stroke-width="${fmt(width)}"/>`;
  }

  const start = depth ? 0.3 : 0.2;
  const forks: Fork[] = [];
  for (let b = 0; b < o.branches; b++) {
    forks.push({
      t: lerp(0.2, 0.46, (b + 0.5) / o.branches) + random.range(-0.03, 0.03),
      side: b % 2 === 0 ? -1 : 1,
    });
  }

  const tips: Vec[] = [];
  const leaves: LeafAxis[] = [];
  let leafSvg = "";
  for (let i = 0; i < o.leaves; i++) {
    const terminal = i === o.leaves - 1;
    let t = 1;
    if (!terminal) {
      t = lerp(start, 0.94, i / (o.leaves - 1)) + random.range(-0.015, 0.015);
    }
    const s = stemAt(t);
    const side = i % 2 === 0 ? 1 : -1;
    const crowdsFork = forks.some((k) => k.side === side && t > k.t - 0.05 && t < k.t + 0.2);
    if (!terminal && crowdsFork) {
      continue;
    }
    const stemAngle = Math.atan2(s.d.y, s.d.x);
    const rise = clamp((t - start * 0.4) / (1 - start * 0.4), 0, 1);
    const taper = Math.sin(Math.PI * Math.pow(rise, 0.72) * 0.86 + 0.25);
    const length = o.leafLength * lerp(0.62, 1.06, taper) * random.range(0.9, 1.08);
    // The tip leaf carries on along the stem; the others spread to their side, less toward the tip.
    let angle: number;
    if (terminal) {
      angle = stemAngle + radians(random.range(-8, 8));
    } else {
      const spread = lerp(SPREAD_DEGREES, SPREAD_DEGREES * 0.6, t) + random.range(-7, 7);
      angle = stemAngle + side * radians(spread);
    }
    let petiole = 0;
    if (!terminal) {
      petiole = length * 0.07;
    }
    const base = add(s.p, polar(angle, petiole));
    const grown = leaf(
      base,
      angle,
      {
        length,
        width: length * o.leafWidth * random.range(0.92, 1.08),
        bend: side * random.range(-0.75, -0.2) * (terminal ? 0.4 : 1),
        shape: o.shape,
        gap: o.gap,
        light: o.light,
        detail: o.detail,
        silhouette: o.silhouette,
        ground: o.ground,
      },
      random,
    );
    tips.push(vec(lerp(grown.mid.x, grown.tip.x, 0.62), lerp(grown.mid.y, grown.tip.y, 0.62)));
    leaves.push({ mid: grown.mid, tip: grown.tip });
    let stalk = "";
    if (petiole) {
      stalk = `<path d="${linePath(s.p, base)}" fill="none" stroke-width="1"/>`;
    }
    leafSvg += `<g>${stalk}${grown.svg}</g>`;
  }

  let branchSvg = "";
  for (const { t, side } of forks) {
    const s = stemAt(t);
    const angle = Math.atan2(s.d.y, s.d.x) + side * radians(random.range(44, 56));
    const child = spray(
      s.p,
      {
        ...o,
        length: o.length * random.range(0.5, 0.6),
        angle,
        curl: -side * Math.abs(o.curl) * random.range(0.5, 1.2),
        leaves: Math.max(4, Math.round(o.leaves * 0.6)),
        leafLength: o.leafLength * 0.8,
        branches: 0,
      },
      random,
      depth + 1,
    );
    branchSvg += child.svg;
    tips.push(...child.tips);
    leaves.push(...child.leaves);
  }

  // Leaves toward the tip sit above earlier ones.
  return { svg: `<g>${branchSvg}${stem}${leafSvg}</g>`, tips, leaves };
}
