// Isometric projection and the few path shapes the machines and their cables are drawn with.

export type Point = readonly [x: number, y: number];
export type GroundPoint = readonly [x: number, y: number, z?: number];

const COS_30 = Math.cos(Math.PI / 6);
const SIN_30 = 0.5;

/** Where a point in space lands in the picture. x runs right and down, y left and down, z up. */
export function project([x, y, z = 0]: GroundPoint): Point {
  return [(x - y) * COS_30, (x + y) * SIN_30 - z];
}

/** The point on the ground that lands on this point of the picture. */
export function groundAt([pictureX, pictureY]: Point): Point {
  const difference = pictureX / COS_30;
  const sum = pictureY / SIN_30;
  return [(sum + difference) / 2, (sum - difference) / 2];
}

const round = (value: number) => Math.round(value * 10) / 10;

function pathThrough(points: readonly Point[]): string {
  return `M${points.map(([x, y]) => `${round(x)} ${round(y)}`).join("L")}`;
}

export const openPath = pathThrough;
export const closedPath = (points: readonly Point[]) => `${pathThrough(points)}Z`;

/** The outline around a set of points. */
export function outline(points: readonly Point[]): Point[] {
  const leftToRight = (a: Point, b: Point) => a[0] - b[0] || a[1] - b[1];
  const rightToLeft = (a: Point, b: Point) => leftToRight(b, a);
  const side = (ordered: readonly Point[]) => {
    const kept: Point[] = [];
    for (const point of ordered) {
      while (kept.length > 1 && !turnsLeft(kept[kept.length - 2], kept[kept.length - 1], point)) {
        kept.pop();
      }
      kept.push(point);
    }
    return kept.slice(0, -1);
  };
  return [...side([...points].sort(leftToRight)), ...side([...points].sort(rightToLeft))];
}

function turnsLeft(a: Point, b: Point, c: Point): boolean {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 0.01;
}

/** A rounded rectangle around the origin, as points. */
export function roundedRectangle(
  width: number,
  height: number,
  radius: number,
  steps = 7,
): Point[] {
  const right = width / 2 - radius;
  const bottom = height / 2 - radius;
  const corners = [
    [right, bottom],
    [-right, bottom],
    [-right, -bottom],
    [right, -bottom],
  ] as const;
  return corners.flatMap(([centerX, centerY], corner) =>
    Array.from({ length: steps + 1 }, (_, step): Point => {
      const angle = (Math.PI / 2) * (corner + step / steps);
      return [centerX + radius * Math.cos(angle), centerY + radius * Math.sin(angle)];
    }),
  );
}

/** A line through the points whose bends are rounded. */
export function roundedPath(points: readonly Point[], radius: number): string {
  let path = pathThrough(points.slice(0, 1));
  for (let i = 1; i < points.length - 1; i += 1) {
    const bend = points[i];
    const before = toward(bend, points[i - 1], radius);
    const after = toward(bend, points[i + 1], radius);
    path += `L${before.map(round).join(" ")}Q${bend.map(round).join(" ")} ${after.map(round).join(" ")}`;
  }
  return `${path}L${points[points.length - 1].map(round).join(" ")}`;
}

function toward(from: Point, to: Point, distance: number): Point {
  const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const share = Math.min(distance, length / 2) / length;
  return [from[0] + (to[0] - from[0]) * share, from[1] + (to[1] - from[1]) * share];
}
