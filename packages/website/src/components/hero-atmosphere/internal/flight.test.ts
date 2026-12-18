import { describe, expect, test } from "vitest";
import {
  type Butterfly,
  type Perch,
  type Perches,
  type Pose,
  type Zone,
  createButterfly,
  stepButterfly,
  zoneDistance,
} from "./flight";
import { type Vec, vec } from "./geometry";

const ZONE: Zone = { x0: 16, x1: 300, y0: 108, y1: 604 };
const FRAME = 1 / 60;
const LEAVES: { perch: Perch; at: Vec }[] = [
  { perch: { id: "a", heading: 20 }, at: vec(150, 200) },
  { perch: { id: "b", heading: -30 }, at: vec(120, 420) },
  { perch: { id: "c", heading: 60 }, at: vec(230, 520) },
];
const PERCHES: Perches = {
  list: LEAVES.map((leaf) => leaf.perch),
  positionOf: (perch) => LEAVES.find((leaf) => leaf.perch === perch)?.at ?? vec(0, 0),
};

function perchedButterfly(): Butterfly {
  const [first] = LEAVES;
  return createButterfly({
    perch: first.perch,
    position: first.at,
    seat: vec(0, 0),
    heading: 0,
    phase: 0,
    seed: 1.7,
  });
}

interface Frame {
  time: number;
  pose: Pose;
}

/** Runs the butterfly for `seconds` at 60 fps, with the cursor wherever `cursorAt` puts it. */
function run(
  b: Butterfly,
  seconds: number,
  cursorAt: (time: number, b: Butterfly) => Vec | null,
  start = 0,
): Frame[] {
  const frames: Frame[] = [];
  let previous: Vec | null = null;
  for (let time = start; time < start + seconds; time += FRAME) {
    const cursor = cursorAt(time, b);
    const cursorVelocity =
      cursor && previous
        ? vec((cursor.x - previous.x) / FRAME, (cursor.y - previous.y) / FRAME)
        : vec(0, 0);
    previous = cursor;
    const world = { dt: FRAME, time, cursor, cursorVelocity, zone: ZONE, perches: PERCHES };
    frames.push({ time, pose: stepButterfly(b, world) });
  }
  return frames;
}

const awayFromPage = () => null;

/** A cursor circling just behind the butterfly, the way a visitor chases it. */
const chasing = (time: number, b: Butterfly) =>
  vec(b.position.x + Math.cos(time * 3) * 45, b.position.y + Math.sin(time * 3) * 45);

/** A cursor circling the leaf 110px out: close, but never close enough to startle it. */
const passingBy = (time: number) =>
  vec(150 + 110 * Math.cos(time * 2), 200 + 110 * Math.sin(time * 2));

const distance = (pose: Pose, at: Vec) => Math.hypot(pose.x - at.x, pose.y - at.y);
const isInsideZone = ({ pose }: Frame) => zoneDistance(ZONE, pose.x, pose.y) <= 0;

/** Seconds between successive moments the wings are fully open. */
function breathCycles(frames: Frame[]): number[] {
  const opens = frames.filter((frame, i) => {
    const before = frames[i - 1]?.pose.wings[0] ?? Infinity;
    const after = frames[i + 1]?.pose.wings[0] ?? Infinity;
    return frame.pose.wings[0] < before && frame.pose.wings[0] <= after;
  });
  return opens.slice(1).map((open, i) => open.time - opens[i].time);
}

describe("a butterfly", () => {
  test("breathes on its leaf, from open to half closed, over a calm cycle", () => {
    const b = perchedButterfly();
    const frames = run(b, 20, awayFromPage);

    const angles = frames.map(({ pose }) => pose.wings[0]);
    expect(Math.min(...angles)).toBeLessThan(0.5);
    // 60° above flat is half closed as seen from above: cos 60° = 0.5.
    expect(Math.max(...angles)).toBeGreaterThan(59.5);
    expect(Math.max(...angles)).toBeLessThanOrEqual(60);
    expect(frames.every(({ pose }) => pose.wings[0] === pose.wings[1])).toBe(true);
    for (const cycle of breathCycles(frames)) {
      expect(cycle).toBeGreaterThan(5.8);
      expect(cycle).toBeLessThan(7);
    }
    expect(frames.every(({ pose }) => distance(pose, LEAVES[0].at) < 0.01)).toBe(true);
  });

  test("stays on its leaf while the cursor passes out of reach", () => {
    const b = perchedButterfly();
    const frames = run(b, 3, passingBy);
    expect(frames.every(({ pose }) => distance(pose, LEAVES[0].at) < 0.01)).toBe(true);
  });

  test("dodges a chasing cursor inside its zone, then lands on a leaf once left alone", () => {
    const b = perchedButterfly();
    const chase = run(b, 20, chasing);

    const farthest = Math.max(...chase.map(({ pose }) => distance(pose, LEAVES[0].at)));
    expect(farthest).toBeGreaterThan(100);
    expect(chase.filter((frame) => !isInsideZone(frame))).toEqual([]);
    const wingbeat = chase.map(({ pose }) => pose.wings[0]);
    expect(Math.min(...wingbeat)).toBeLessThan(0);
    expect(Math.max(...wingbeat)).toBeGreaterThan(55);

    const settling = run(b, 6, awayFromPage, 20);
    expect(settling.every(isInsideZone)).toBe(true);
    const last = settling[settling.length - 1].pose;
    expect(LEAVES.some(({ at }) => distance(last, at) < 1)).toBe(true);
  });
});
