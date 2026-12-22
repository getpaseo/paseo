// Where the scene's sprays grow: the hand-placed arrangement the generator draws from. Each spray
// is anchored to a hero edge or to the centre line, at a depth layer, with its own shape and sway.
import type { SprayOptions } from "./foliage";
import { radians } from "./geometry";

export type Layer = "far" | "mid" | "near";
export type Side = "left" | "right";
export type Anchor = Side | "center";

export interface SpraySpec {
  layer: Layer;
  anchor: Anchor;
  /** Offset from the anchor edge (inward) or from the centre line. */
  x: number;
  y: number;
  shape: Partial<SprayOptions> & Pick<SprayOptions, "angle" | "length">;
  sway: number;
}

const LANCE = { shape: "lance", leafWidth: 0.15 } as const;

export const SPRAYS: SpraySpec[] = [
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

/** Where each side's butterfly faces and how large it is drawn. */
export const BUTTERFLIES = {
  left: { heading: -38, size: 27 },
  right: { heading: 28, size: 23 },
} as const;
