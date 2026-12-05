import { createContext, Script } from "node:vm";
import { describe, expect, test } from "vitest";

import { FRAME_GEOMETRY_FUNCTION } from "./frames.js";

interface Point {
  x: number;
  y: number;
}

interface FrameGeometry {
  contentWidth: number;
  contentHeight: number;
  toParent(point: Point): Point;
  toChild(point: Point): Point;
}

interface Style {
  transform?: string;
  rotate?: string;
  scale?: string;
  offsetPath?: string;
  width?: string;
  height?: string;
  boxSizing?: string;
  borderLeftWidth?: string;
  borderTopWidth?: string;
  borderRightWidth?: string;
  borderBottomWidth?: string;
  paddingLeft?: string;
  paddingTop?: string;
  paddingRight?: string;
  paddingBottom?: string;
}

interface FakeElement {
  style: Style;
  // The product of `zoom` on the element and its ancestors, as Chromium reports it.
  currentCSSZoom?: number;
  parentElement: FakeElement | null;
  getBoundingClientRect(): { left: number; top: number };
}

const frameGeometry = new Script(`(${FRAME_GEOMETRY_FUNCTION})`).runInContext(
  createContext({ getComputedStyle: (element: FakeElement) => element.style }),
) as (element: FakeElement) => FrameGeometry | null;

// An <iframe> with a 7px border and 11px padding around a 400x200 viewport: a 436x236 border box.
const IFRAME_BOX: Style = {
  width: "400px",
  height: "200px",
  borderLeftWidth: "7px",
  borderTopWidth: "7px",
  borderRightWidth: "7px",
  borderBottomWidth: "7px",
  paddingLeft: "11px",
  paddingTop: "11px",
  paddingRight: "11px",
  paddingBottom: "11px",
};

/**
 * Lays out an <iframe> whose border box maps to the viewport by `linear` (a, b, c, d) and then
 * `offset`, the way the browser would, and reports the bounding rect it would have.
 */
function placeFrame(input: {
  linear: [number, number, number, number];
  offset: Point;
  style: Style;
  ancestors?: Style[];
  zoom?: number;
}): { element: FakeElement; expected: (point: Point) => Point } {
  // Computed lengths stay unzoomed; zoom scales the box the way a transform would.
  const zoom = input.zoom ?? 1;
  const [a, b, c, d] = input.linear.map((value) => value * zoom);
  const map = (x: number, y: number) => ({
    x: a * x + c * y + input.offset.x,
    y: b * x + d * y + input.offset.y,
  });
  const corners = [map(0, 0), map(436, 0), map(0, 236), map(436, 236)];
  let parentElement: FakeElement | null = null;
  for (const style of input.ancestors ?? []) {
    parentElement = { style, parentElement, getBoundingClientRect: () => ({ left: 0, top: 0 }) };
  }
  const element: FakeElement = {
    style: { ...IFRAME_BOX, ...input.style },
    ...(input.zoom ? { currentCSSZoom: input.zoom } : {}),
    parentElement,
    getBoundingClientRect: () => ({
      left: Math.min(...corners.map((corner) => corner.x)),
      top: Math.min(...corners.map((corner) => corner.y)),
    }),
  };
  return { element, expected: (point) => map(18 + point.x, 18 + point.y) };
}

function geometryOf(element: FakeElement): FrameGeometry {
  const geometry = frameGeometry(element);
  if (!geometry) throw new Error("expected a mappable frame");
  return geometry;
}

const CHILD_POINTS: Point[] = [
  { x: 0, y: 0 },
  { x: 25, y: 10 },
  { x: 399, y: 199 },
];

describe("frameGeometry", () => {
  test.each([
    ["untransformed", { linear: [1, 0, 0, 1], style: {} }],
    [
      "mirrored with transform",
      { linear: [-1, 0, 0, 1], style: { transform: "matrix(-1, 0, 0, 1, 0, 0)" } },
    ],
    ["mirrored with the scale property", { linear: [-1, 0, 0, 1], style: { scale: "-1 1" } }],
    ["rotated a quarter turn", { linear: [0, 1, -1, 0], style: { rotate: "90deg" } }],
    ["rotated about z in 3D syntax", { linear: [0, 1, -1, 0], style: { rotate: "z 0.25turn" } }],
    [
      "a planar matrix3d",
      {
        linear: [2, 0, 0, 0.5],
        style: { transform: "matrix3d(2, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1, 0, 30, 40, 0, 1)" },
      },
    ],
    [
      "inside a scaled ancestor",
      { linear: [2, 0, 0, 2], style: {}, ancestors: [{ transform: "matrix(2, 0, 0, 2, 0, 0)" }] },
    ],
    ["zoomed", { linear: [1, 0, 0, 1], style: {}, zoom: 2 }],
    ["zoomed and mirrored", { linear: [-1, 0, 0, 1], style: { scale: "-1 1" }, zoom: 3 }],
  ] as const)("maps child points to the viewport and back when %s", (_name, layout) => {
    const { element, expected } = placeFrame({
      linear: [...layout.linear],
      offset: { x: 41, y: 50 },
      style: layout.style,
      ancestors: "ancestors" in layout ? [...layout.ancestors] : [],
      zoom: "zoom" in layout ? layout.zoom : 1,
    });
    const geometry = geometryOf(element);

    expect(geometry.contentWidth).toBeCloseTo(400);
    expect(geometry.contentHeight).toBeCloseTo(200);
    for (const point of CHILD_POINTS) {
      const parentPoint = geometry.toParent(point);
      expect(parentPoint.x).toBeCloseTo(expected(point).x);
      expect(parentPoint.y).toBeCloseTo(expected(point).y);
      const childPoint = geometry.toChild(parentPoint);
      expect(childPoint.x).toBeCloseTo(point.x);
      expect(childPoint.y).toBeCloseTo(point.y);
    }
  });

  test("puts border and padding outside the child viewport", () => {
    const { element } = placeFrame({ linear: [1, 0, 0, 1], offset: { x: 41, y: 50 }, style: {} });
    const geometry = geometryOf(element);

    // One pixel inside the outer border edge.
    expect(geometry.toChild({ x: 42, y: 51 })).toEqual({ x: -17, y: -17 });
  });

  test.each([
    [
      "a 3D rotation",
      { transform: "matrix3d(1, 0, 0, 0, 0, 0.5, 0.86, 0, 0, -0.86, 0.5, 0, 0, 0, 0, 1)" },
    ],
    ["perspective", { transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -0.002, 0, 0, 0, 1)" }],
    ["a rotation about x", { rotate: "x 30deg" }],
    ["a collapsed scale", { scale: "0 1" }],
    ["a motion path", { offsetPath: "path('M 0 0 L 100 100')" }],
  ])("cannot map %s", (_name, style) => {
    const { element } = placeFrame({ linear: [1, 0, 0, 1], offset: { x: 0, y: 0 }, style });

    expect(frameGeometry(element)).toBeNull();
  });
});
