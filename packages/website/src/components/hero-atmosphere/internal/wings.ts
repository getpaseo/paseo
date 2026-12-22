// The line butterfly, top view, heading up (−y), centred on the thorax. Its wings hinge on the body
// axis and are drawn in perspective. SVG ignores 3D transforms, and giving each wing its own 3D layer
// would rasterise it and thin its hairlines as it turns, so the wing outlines are kept as polylines
// and projected here: the strokes stay 1px hairlines at every angle, and the body never moves.

/** One wing, back to front: the right wing with its hinge on x = 0. */
const FORE =
  "M0.5 -2.4C2.8 -6.6 8.4 -11.2 14.4 -12.5C16.2 -12.9 17.1 -12 16.6 -10.5C15.9 -8.4 14.6 -6.4 13 -3.6C12.4 -2.4 11.6 -1.6 10.2 -1.3C7.2 -0.6 3.8 0.1 0.6 0.5Z";
const HIND =
  "M0.7 1.3C4.4 0.9 8.8 0.8 11 1.7C12.7 3.3 12.5 6.4 11 8.8C9.8 10.7 7.8 11.8 6.2 11.3C3.7 10.5 1.5 7.4 0.6 4.2Z";
// The outlines stop short of the body so the centre stays one clean line.
const FORE_OUTLINE =
  "M1.7 -3.6C4.4 -7.4 9.2 -11.3 14.4 -12.5C16.2 -12.9 17.1 -12 16.6 -10.5C15.9 -8.4 14.6 -6.4 13 -3.6C12.4 -2.4 11.6 -1.6 10.2 -1.3C7.6 -0.7 4.8 -0.1 2.2 0.3";
const HIND_OUTLINE =
  "M2.3 1.2C5.4 0.9 9 0.9 11 1.7C12.7 3.3 12.5 6.4 11 8.8C9.8 10.7 7.8 11.8 6.2 11.3C4.2 10.6 2.4 8.4 1.4 5.9";
const VEINS = "M3.2 2.6C5.6 3.6 8 5.6 9.6 8M3.4 -2.4C6.8 -5 10.6 -7.6 14.2 -9.4";

export type WingPaint = "hind-fill" | "fore-fill" | "hind-line" | "fore-line" | "vein";

interface WingPart {
  paint: WingPaint;
  closed: boolean;
  /** Polylines in wing units, as flat [x0, y0, x1, y1, ...] runs. */
  lines: number[][];
}

/** Absolute "M … C … Z" path data as polylines, one per subpath. */
export function flattenPath(d: string, steps = 10): number[][] {
  const tokens = d.match(/[MCZ]|-?\d*\.?\d+/g) ?? [];
  const lines: number[][] = [];
  let current: number[] = [];
  let i = 0;
  let command = "";
  let x = 0;
  let y = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[MCZ]/.test(tokens[i])) {
      command = tokens[i++];
      continue;
    }
    if (command === "M") {
      x = num();
      y = num();
      current = [x, y];
      lines.push(current);
      continue;
    }
    if (command !== "C") {
      throw new Error(`Unsupported path command ${command} in ${d}`);
    }
    const [x1, y1, x2, y2, x3, y3] = [num(), num(), num(), num(), num(), num()];
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const u = 1 - t;
      const bx = u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3;
      const by = u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3;
      current.push(Number(bx.toFixed(2)), Number(by.toFixed(2)));
    }
    x = x3;
    y = y3;
  }
  return lines;
}

const WING: WingPart[] = [
  { paint: "hind-fill", closed: true, lines: flattenPath(HIND) },
  { paint: "fore-fill", closed: true, lines: flattenPath(FORE) },
  { paint: "hind-line", closed: false, lines: flattenPath(HIND_OUTLINE) },
  { paint: "fore-line", closed: false, lines: flattenPath(FORE_OUTLINE) },
  { paint: "vein", closed: false, lines: flattenPath(VEINS) },
];

export const WING_PAINTS: readonly WingPaint[] = WING.map((part) => part.paint);

/** Viewing distance in wing units (a wing is about 17 long); closer means stronger perspective. */
const EYE = 64;

export type WingSide = "left" | "right";

/**
 * The wing's paths as SVG path data with the wing raised `degrees` above flat: 0 lies spread in the
 * plane of the leaf, 90 stands folded upright over the back.
 */
export function projectWing(degrees: number, side: WingSide): string[] {
  const theta = (degrees * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const mirror = side === "left" ? -1 : 1;
  return WING.map((part) => {
    let d = "";
    for (const line of part.lines) {
      for (let k = 0; k < line.length; k += 2) {
        const s = EYE / (EYE - line[k] * sin);
        d += `${k ? "L" : "M"}${(mirror * line[k] * cos * s).toFixed(2)} ${(line[k + 1] * s).toFixed(2)}`;
      }
      if (part.closed) {
        d += "Z";
      }
    }
    return d;
  });
}

/** Antennae, then the body: drawn over the wings and never transformed with them. */
export const BODY_PATHS = {
  antennae: "M-0.5 -4.8C-1.4 -7.4 -2.6 -9.6 -4.2 -11M0.5 -4.8C1.4 -7.4 2.6 -9.6 4.2 -11",
  body: "M0 -4.6L0 6",
} as const;

export const BUTTERFLY_VIEWBOX = { x: -18, y: -15, width: 36, height: 30 } as const;

/** Wing angles in degrees above flat. */
export const WING_ANGLES = {
  /** A butterfly resting with its wings spread on a leaf; the pose when motion is reduced. */
  rest: 8,
  /** Most open and most closed point of an airborne wingbeat. */
  flight: [-16, 70] as const,
  /** How far a fully banked turn tips the pair: the inside wing drops, the outside one rises. */
  roll: 12,
};

/**
 * A perched butterfly breathes: its wings ease from open to half closed and back with each turn of
 * `phase`. Half closed is measured as it looks from above: the projected span halves at 60°.
 */
export function breathingAngle(phase: number): number {
  const closing = (1 - Math.cos(phase)) / 2;
  return (Math.acos(1 - 0.5 * closing) * 180) / Math.PI;
}
