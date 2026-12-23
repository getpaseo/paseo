// The machines as line drawings. Each stands on the ground around its own origin.

import {
  closedPath,
  type GroundPoint,
  openPath,
  outline,
  type Point,
  project,
  roundedRectangle,
} from "./isometry";

/** `side` and `top` are filled faces, `detail` a thin line on one. */
export type Mark =
  | { kind: "side" | "top" | "detail"; path: string }
  | { kind: "light"; at: Point; on: boolean };

export type MachineKind = "laptop" | "phone" | "server" | "mini" | "tower";

const range = (from: number, to: number, step: number) =>
  Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => from + i * step);

const line = (from: GroundPoint, to: GroundPoint): Mark => ({
  kind: "detail",
  path: openPath([project(from), project(to)]),
});
const light = (at: GroundPoint, on = true): Mark => ({ kind: "light", at: project(at), on });

/** A box with rounded corners standing `z` above the ground. */
function box(width: number, depth: number, z: number, height: number, radius: number): Mark[] {
  const footprint = roundedRectangle(width, depth, radius);
  const top = footprint.map(([x, y]) => project([x, y, z + height]));
  const bottom = footprint.map(([x, y]) => project([x, y, z]));
  return [
    { kind: "side", path: closedPath(outline([...top, ...bottom])) },
    { kind: "top", path: closedPath(top) },
  ];
}

interface Screen {
  /** A line on the screen, from (u, v) and `length` long. u runs right, v up from its foot. */
  text: (u: number, v: number, length: number) => Mark;
  divider: (u: number, from: number, to: number) => Mark;
  panel: (u: number, v: number, width: number, height: number, radius: number) => Mark;
}

/** An upright screen that leans back, with its foot at (0, y, z). */
function screen(
  size: { width: number; height: number; radius: number; thickness: number; lean: number },
  foot: { y: number; z: number },
  draw: (screen: Screen) => Mark[],
): Mark[] {
  const lean = (size.lean * Math.PI) / 180;
  const [sin, cos] = [Math.sin(lean), Math.cos(lean)];
  const onFace = (u: number, v: number, behind = 0) =>
    project([u, foot.y - v * sin - behind * cos, foot.z + v * cos - behind * sin]);
  const shape = roundedRectangle(size.width, size.height, size.radius);
  const front = shape.map(([u, v]) => onFace(u, v + size.height / 2));
  const back = shape.map(([u, v]) => onFace(u, v + size.height / 2, size.thickness));
  return [
    { kind: "side", path: closedPath(outline([...front, ...back])) },
    { kind: "top", path: closedPath(front) },
    ...draw({
      text: (u, v, length) => ({
        kind: "detail",
        path: openPath([onFace(u, v), onFace(u + length, v)]),
      }),
      divider: (u, from, to) => ({
        kind: "detail",
        path: openPath([onFace(u, from), onFace(u, to)]),
      }),
      panel: (u, v, width, height, radius) => ({
        kind: "detail",
        path: closedPath(
          roundedRectangle(width, height, radius, 4).map(([x, y]) => onFace(u + x, v + y)),
        ),
      }),
    }),
  ];
}

/** Lines of text as [v, length] pairs, all starting at `u`. */
const paragraph = (on: Screen, u: number, lines: ReadonlyArray<readonly [number, number]>) =>
  lines.map(([v, length]) => on.text(u, v, length));

function server(): Mark[] {
  return range(0, 4, 1).flatMap((unit) => rackUnit(unit * 21));
}

function rackUnit(z: number): Mark[] {
  return [
    ...box(92, 62, z, 16, 5),
    light([-37, 31, z + 8]),
    light([-31, 31, z + 8], false),
    ...range(-18, 40, 6).map((x) => line([x, 31, z + 4.5], [x, 31, z + 11.5])),
  ];
}

function mini(): Mark[] {
  return [
    ...box(74, 74, 0, 23, 18),
    light([24, 37, 11]),
    line([-24, 37, 11], [-17, 37, 11]),
    line([-10, 37, 11], [-3, 37, 11]),
  ];
}

function tower(): Mark[] {
  return [
    ...box(40, 78, 0, 92, 6),
    ...range(14, 58, 6).map((z) => line([-12, 39, z], [12, 39, z])),
    line([-12, 39, 66], [12, 39, 66]),
    light([-9, 39, 78]),
    line([2, 39, 78], [11, 39, 78]),
  ];
}

/** The laptop shows Paseo's own window: workspaces, a conversation, changes. */
function laptop(): Mark[] {
  const raised = (width: number, depth: number, y: number): Mark => ({
    kind: "detail",
    path: closedPath(
      roundedRectangle(width, depth, 3).map(([x, offset]) => project([x, y + offset, 4])),
    ),
  });
  return [
    ...box(106, 70, 0, 4, 7),
    raised(88, 32, -9),
    raised(32, 18, 21),
    ...[-17, -9, -1].map((y) => line([-44, y, 4], [44, y, 4])),
    ...screen(
      { width: 106, height: 66, radius: 6, thickness: 3, lean: 14 },
      { y: -33, z: 4 },
      (on) => [
        on.divider(-24, 4, 62),
        on.divider(26, 4, 62),
        ...paragraph(on, -43, [
          [54, 12],
          [48, 9],
          [38, 13],
          [32, 11],
          [26, 13],
          [20, 8],
        ]),
        ...paragraph(on, -18, [
          [40, 28],
          [34, 36],
          [28, 22],
        ]),
        on.panel(9, 53, 22, 7, 3),
        on.panel(1, 12, 40, 11, 3),
        ...paragraph(on, 31, [
          [54, 14],
          [48, 10],
          [42, 15],
          [36, 12],
          [30, 9],
        ]),
      ],
    ),
  ];
}

function phone(): Mark[] {
  return screen(
    { width: 42, height: 88, radius: 8, thickness: 5, lean: 12 },
    { y: 0, z: 0 },
    (on) => [
      on.panel(0, 80, 11, 3.4, 1.7),
      ...paragraph(on, -14, [
        [68, 20],
        [61, 14],
        [50, 26],
        [44, 22],
        [38, 27],
        [32, 16],
      ]),
      on.panel(0, 14, 30, 13, 4),
    ],
  );
}

export const DRAWINGS: Record<MachineKind, readonly Mark[]> = {
  laptop: laptop(),
  phone: phone(),
  server: server(),
  mini: mini(),
  tower: tower(),
};
