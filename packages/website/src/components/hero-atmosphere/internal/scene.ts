// The Understory scene: botanical sprays framing the hero edges in three depths, the leaf tips a
// butterfly may land on, and where each butterfly starts. Generated from a fixed seed, so every
// visit draws the same picture.
import { type Spray, type SprayOptions, spray } from "./foliage";
import { type Vec, fmt, radians, seededRandom, vec } from "./geometry";

export type Layer = "far" | "mid" | "near";
export type Side = "left" | "right";
type Anchor = Side | "center";

/** A leaf tip a butterfly can sit on, in its spray's coordinates. */
export interface ScenePerch {
  id: string;
  side: Side;
  x: number;
  y: number;
  /** Heading, in degrees, that sits along the leaf. */
  heading: number;
}

/** Where the cursor can push a spray: sample points along its leaves and their reach. */
export interface SprayHit {
  /** Sprays in a nearer layer win when several are under the cursor. */
  rank: number;
  /** Largest swing, in degrees, the spring settles back from. */
  maxSwing: number;
  /** How much of the cursor's turning rate the spray takes up. */
  gain: number;
  radius: number;
  /** Flat [x0, y0, x1, y1, ...] in spray coordinates. */
  points: number[];
}

export interface SceneSpray {
  layer: Layer;
  /** CSS `left` of the stem base within the hero. */
  left: string;
  top: number;
  /** Idle sway: amplitude in degrees, cycle and offset in seconds. */
  sway: { degrees: number; duration: number; delay: number; driftDuration: number };
  svg: string;
  perches: ScenePerch[];
  /** Absent for the out-of-focus foreground, which never reacts. */
  hit: SprayHit | null;
}

export interface SceneButterfly {
  perch: string;
  heading: number;
  size: number;
}

export interface Scene {
  sprays: SceneSpray[];
  butterflies: SceneButterfly[];
}

/** A butterfly's home range on its side, measured inward from that side's edge of the hero. */
export const BUTTERFLY_RANGE = { edgeMin: 16, edgeMax: 300, top: 108, bottom: 604 } as const;

/**
 * The clearing the foliage fades out around the headline: an ellipse centred across the hero,
 * `centerY` from its top. The view draws it as the foliage mask; the planner keeps perches out of it.
 */
export const CLEARING = { centerY: 325, radiusX: 560, radiusY: 350 } as const;

/**
 * Perches are chosen once, for a hero this wide. At other widths the clearing keeps its size, so
 * the live zones decide which of them a butterfly may use.
 */
const REFERENCE_WIDTH = 1440;

const SEED = 20260114;
const LIGHT = vec(-0.5, 0.85);

type LayerBase = Omit<SprayOptions, "angle" | "length">;
const BASE: Record<Layer, LayerBase> = {
  far: {
    curl: 0.3,
    leaves: 7,
    leafLength: 58,
    leafWidth: 0.24,
    shape: "ovate",
    gap: 3.6,
    light: LIGHT,
    detail: 0,
    silhouette: true,
    ground: false,
    branches: 0,
  },
  mid: {
    curl: 0.4,
    leaves: 8,
    leafLength: 92,
    leafWidth: 0.25,
    shape: "ovate",
    gap: 3.3,
    light: LIGHT,
    detail: 1,
    silhouette: false,
    ground: true,
    branches: 1,
  },
  near: {
    curl: 0.3,
    leaves: 5,
    leafLength: 250,
    leafWidth: 0.27,
    shape: "ovate",
    gap: 9,
    light: LIGHT,
    detail: 0,
    silhouette: true,
    ground: false,
    branches: 0,
  },
};

/** How strongly each layer answers the cursor. The out-of-focus foreground never does. */
const HIT: Record<Layer, Omit<SprayHit, "radius" | "points"> | null> = {
  far: { rank: 0, maxSwing: 1.6, gain: 0.18 },
  mid: { rank: 1, maxSwing: 2.6, gain: 0.25 },
  near: null,
};

/** The resting picture is quiet: a fraction of each spray's sway, slowed down. */
const IDLE = { sway: 0.3, slow: 1.4 } as const;

interface SpraySpec {
  layer: Layer;
  anchor: Anchor;
  /** Offset from the anchor edge (inward) or from the centre line. */
  x: number;
  y: number;
  shape: Partial<SprayOptions> & Pick<SprayOptions, "angle" | "length">;
  sway: number;
}

const LANCE = { shape: "lance", leafWidth: 0.15 } as const;

const SPRAYS: SpraySpec[] = [
  // Far: a soft canopy along the top and down both sides.
  {
    layer: "far",
    anchor: "left",
    x: -20,
    y: 150,
    shape: { angle: radians(8), length: 210, curl: 0.5 },
    sway: 0.9,
  },
  {
    layer: "far",
    anchor: "left",
    x: 270,
    y: -30,
    shape: { angle: radians(72), length: 170, curl: -0.4, ...LANCE, leaves: 9 },
    sway: 1.1,
  },
  {
    layer: "far",
    anchor: "center",
    x: -250,
    y: -40,
    shape: { angle: radians(98), length: 130, curl: 0.5, leaves: 6 },
    sway: 1.2,
  },
  {
    layer: "far",
    anchor: "center",
    x: 190,
    y: -40,
    shape: { angle: radians(80), length: 120, curl: -0.5, ...LANCE, leaves: 8 },
    sway: 1.2,
  },
  {
    layer: "far",
    anchor: "right",
    x: 300,
    y: -30,
    shape: { angle: radians(112), length: 180, curl: 0.4, leaves: 7 },
    sway: 1.0,
  },
  {
    layer: "far",
    anchor: "right",
    x: 96,
    y: -34,
    shape: { angle: radians(104), length: 230, curl: 0.4, ...LANCE, leaves: 10, leafLength: 70 },
    sway: 1.0,
  },
  {
    layer: "far",
    anchor: "right",
    x: -20,
    y: 150,
    shape: { angle: radians(168), length: 200, curl: -0.5, leaves: 7 },
    sway: 0.9,
  },
  {
    layer: "far",
    anchor: "left",
    x: -20,
    y: 470,
    shape: { angle: radians(18), length: 250, curl: 0.3, ...LANCE, leaves: 10, leafLength: 74 },
    sway: 0.8,
  },
  {
    layer: "far",
    anchor: "left",
    x: -20,
    y: 660,
    shape: { angle: radians(-34), length: 220, curl: 0.4, leaves: 7 },
    sway: 0.8,
  },
  {
    layer: "far",
    anchor: "right",
    x: -20,
    y: 690,
    shape: { angle: radians(212), length: 200, curl: -0.4, ...LANCE, leaves: 9 },
    sway: 0.8,
  },
  // Mid: the engraving, in focus, weighted top-left to lower-right.
  {
    layer: "mid",
    anchor: "left",
    x: -34,
    y: 330,
    shape: { angle: radians(-26), length: 320, curl: 0.42, leaves: 7, branches: 1 },
    sway: 0.75,
  },
  {
    layer: "mid",
    anchor: "left",
    x: 92,
    y: -34,
    shape: {
      angle: radians(76),
      length: 200,
      curl: -0.45,
      shape: "lance",
      leafWidth: 0.16,
      leaves: 8,
      leafLength: 68,
      branches: 0,
    },
    sway: 1.1,
  },
  {
    layer: "mid",
    anchor: "right",
    x: -34,
    y: 262,
    shape: {
      angle: radians(170),
      length: 310,
      curl: -0.38,
      shape: "lance",
      leafWidth: 0.16,
      leaves: 10,
      leafLength: 90,
      branches: 1,
    },
    sway: 0.8,
  },
  {
    layer: "mid",
    anchor: "right",
    x: -30,
    y: 566,
    shape: { angle: radians(190), length: 300, curl: -0.3, leaves: 7, branches: 1 },
    sway: 0.85,
  },
  // Near: the out-of-focus foreground.
  {
    layer: "near",
    anchor: "left",
    x: -90,
    y: -70,
    shape: { angle: radians(40), length: 430, curl: 0.3 },
    sway: 0.5,
  },
  {
    layer: "near",
    anchor: "right",
    x: -90,
    y: 770,
    shape: { angle: radians(218), length: 420, curl: -0.3 },
    sway: 0.5,
  },
];

const BUTTERFLIES = {
  left: { heading: -38, size: 27 },
  right: { heading: 28, size: 23 },
} as const;

function cssLeft(anchor: Anchor, x: number): string {
  if (anchor === "left") {
    return `${x}px`;
  }
  if (anchor === "right") {
    return `calc(100% - ${x}px)`;
  }
  return `calc(50% + ${x}px)`;
}

/** Heading, in degrees, of a butterfly sitting along the leaf. */
function headingAlong(leaf: { mid: Vec; tip: Vec }): number {
  const degrees = (Math.atan2(leaf.tip.y - leaf.mid.y, leaf.tip.x - leaf.mid.x) * 180) / Math.PI;
  return Number(fmt(degrees + 90));
}

function hitFor(layer: Layer, grown: Spray, options: SprayOptions): SprayHit | null {
  const base = HIT[layer];
  if (!base) {
    return null;
  }
  const points: number[] = [];
  for (const leaf of grown.leaves) {
    for (const k of [-0.55, 0, 0.55]) {
      points.push(
        Math.round(leaf.mid.x + (leaf.tip.x - leaf.mid.x) * k),
        Math.round(leaf.mid.y + (leaf.tip.y - leaf.mid.y) * k),
      );
    }
  }
  return { ...base, radius: Math.round(options.leafLength * options.leafWidth + 12), points };
}

class PerchPlanner {
  private readonly taken: Record<Side, Vec[]> = { left: [], right: [] };
  /** Butterflies may start on these: the two leaf tips furthest out on each in-focus spray. */
  readonly starts: Record<Side, string[]> = { left: [], right: [] };
  private chosen = 0;
  private extras = 0;

  plan(spec: SpraySpec, grown: Spray): ScenePerch[] {
    if (spec.layer !== "mid" || spec.anchor === "center") {
      return [];
    }
    const side = spec.anchor;
    const fromEdge = (p: Vec) => vec(side === "left" ? spec.x + p.x : spec.x - p.x, spec.y + p.y);
    const perch = (index: number, id: string): ScenePerch => {
      const tip = grown.tips[index];
      return {
        id,
        side,
        x: Number(fmt(tip.x)),
        y: Number(fmt(tip.y)),
        heading: headingAlong(grown.leaves[index]),
      };
    };
    const indices = grown.tips.map((_, index) => index);

    const candidates = indices.filter((index) => {
      const at = fromEdge(grown.tips[index]);
      return at.x > 70 && at.x < 225 && at.y > 120 && at.y < 570;
    });
    candidates.sort((a, b) => Math.abs(grown.tips[b].x) - Math.abs(grown.tips[a].x));
    const chosen: number[] = [];
    for (const index of candidates) {
      const p = grown.tips[index];
      const apart = chosen.every(
        (c) => Math.hypot(grown.tips[c].x - p.x, grown.tips[c].y - p.y) > 80,
      );
      if (chosen.length < 2 && apart) {
        chosen.push(index);
      }
    }
    const perches = chosen.map((index) => {
      const id = `p${this.chosen++}`;
      this.starts[side].push(id);
      this.taken[side].push(fromEdge(grown.tips[index]));
      return perch(index, id);
    });

    // More landing spots on the in-focus leaves, so a nearby leaf is always close by.
    for (const index of indices) {
      const at = fromEdge(grown.tips[index]);
      if (this.isLandable(side, at)) {
        this.taken[side].push(at);
        perches.push(perch(index, `x${this.extras++}`));
      }
    }
    return perches;
  }

  private isLandable(side: Side, at: Vec): boolean {
    const range = BUTTERFLY_RANGE;
    if (
      at.x < 40 ||
      at.x > range.edgeMax - 38 ||
      at.y < range.top + 18 ||
      at.y > range.bottom - 18
    ) {
      return false;
    }
    // Leaves fading into the clearing around the headline are out.
    const clearing = Math.hypot(
      (REFERENCE_WIDTH / 2 - at.x) / CLEARING.radiusX,
      (at.y - CLEARING.centerY) / CLEARING.radiusY,
    );
    if (clearing < 0.93) {
      return false;
    }
    return !this.taken[side].some((q) => Math.hypot(q.x - at.x, q.y - at.y) < 54);
  }
}

export function understoryScene(): Scene {
  const random = seededRandom(SEED);
  const planner = new PerchPlanner();
  const sprays = SPRAYS.map((spec): SceneSpray => {
    const options: SprayOptions = { ...BASE[spec.layer], ...spec.shape };
    const grown = spray(vec(0, 0), options, random);
    const perches = planner.plan(spec, grown);
    const duration = random.range(7.5, 12.5) * IDLE.slow;
    const delay = -random.range(0, 12);
    return {
      layer: spec.layer,
      left: cssLeft(spec.anchor, spec.x),
      top: spec.y,
      sway: {
        degrees: Number((spec.sway * IDLE.sway).toFixed(3)),
        duration: Number(fmt(duration)),
        delay: Number(fmt(delay)),
        driftDuration: Number(fmt(duration * 1.37)),
      },
      svg: grown.svg,
      perches,
      hit: hitFor(spec.layer, grown, options),
    };
  });
  // One butterfly per side: the first leaf tip chosen on the left, the last on the right.
  const left = planner.starts.left[0];
  const right = planner.starts.right.at(-1);
  if (!left || !right) {
    throw new Error("The Understory scene has no leaf for a butterfly to start on");
  }
  return {
    sprays,
    butterflies: [
      { perch: left, ...BUTTERFLIES.left },
      { perch: right, ...BUTTERFLIES.right },
    ],
  };
}
