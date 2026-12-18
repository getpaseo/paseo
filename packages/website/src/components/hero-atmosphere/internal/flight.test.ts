import { describe, expect, test } from "vitest";
import {
  type Butterfly,
  type Perch,
  type Perches,
  type Pose,
  createButterfly,
  fitToLayout,
  stepButterfly,
} from "./flight";
import { type Vec, vec } from "./geometry";
import { type Zone, zoneDistance } from "./zone";

const ZONE: Zone = { x0: 16, x1: 300, y0: 108, y1: 604 };
const FRAME = 1 / 60;
/** A test leaf tip and where it is on the page. */
interface Leaf {
  perch: Perch;
  at: Vec;
}

const LEAVES: Leaf[] = [
  { perch: { id: "a", heading: 20 }, at: vec(150, 200) },
  { perch: { id: "b", heading: -30 }, at: vec(120, 420) },
  { perch: { id: "c", heading: 60 }, at: vec(230, 520) },
];
/** The test leaves, moved by `offset` as if the page were laid out again. */
function perchesAt(offset: Vec = vec(0, 0)): Perches {
  return {
    list: LEAVES.map((leaf) => leaf.perch),
    positionOf: (id) => {
      const leaf = LEAVES.find((l) => l.perch.id === id);
      if (!leaf) {
        throw new Error(`No leaf ${id}`);
      }
      return vec(leaf.at.x + offset.x, leaf.at.y + offset.y);
    },
  };
}
const PERCHES = perchesAt();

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

interface RunOptions {
  /** The clock time of the first frame, in seconds. */
  start?: number;
  zone?: Zone;
}

/** Runs the butterfly for `seconds` at 60 fps, with the cursor wherever `cursorAt` puts it. */
function run(
  b: Butterfly,
  seconds: number,
  cursorAt: (time: number, b: Butterfly) => Vec | null,
  { start = 0, zone = ZONE }: RunOptions = {},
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
    const world = { dt: FRAME, time, cursor, cursorVelocity, zone, perches: PERCHES };
    frames.push({ time, pose: stepButterfly(b, world) });
  }
  return frames;
}

function awayFromPage() {
  return null;
}

/** A cursor that touches the butterfly on its leaf and is then gone. */
function startledThenLeftAlone(time: number) {
  return time < 0.1 ? vec(150, 230) : null;
}

/** A cursor circling just behind the butterfly, the way a visitor chases it. */
function chasing(time: number, b: Butterfly) {
  return vec(b.position.x + Math.cos(time * 3) * 45, b.position.y + Math.sin(time * 3) * 45);
}

/** A cursor circling the leaf 110px out: close, but never close enough to startle it. */
function passingBy(time: number) {
  return vec(150 + 110 * Math.cos(time * 2), 200 + 110 * Math.sin(time * 2));
}

function distance(pose: Pose, at: Vec) {
  return Math.hypot(pose.x - at.x, pose.y - at.y);
}
function isInsideZone({ pose }: Frame) {
  return zoneDistance(ZONE, pose.x, pose.y) <= 0;
}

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

    const settling = run(b, 6, awayFromPage, { start: 20 });
    expect(settling.every(isInsideZone)).toBe(true);
    const last = settling[settling.length - 1].pose;
    expect(LEAVES.some(({ at }) => distance(last, at) < 1)).toBe(true);
  });

  test("moves with its leaf when the page is laid out again", () => {
    const b = createButterfly({
      perch: LEAVES[0].perch,
      position: vec(153, 198),
      seat: vec(3, -2),
      heading: 0,
      phase: 0,
      seed: 1.7,
    });
    const shift = vec(40, 10);
    expect(fitToLayout(b, ZONE, perchesAt(shift))).toBe(true);
    expect(b.perch).toBe(LEAVES[0].perch);
    expect(b.position).toEqual(vec(193, 208));
  });

  test("moves to the nearest leaf in its zone when its own leaf leaves it", () => {
    const b = perchedButterfly();
    // The zone shrinks to the bottom half, leaving the first leaf outside.
    const lower = { ...ZONE, y0: 320 };
    expect(fitToLayout(b, lower, PERCHES)).toBe(true);
    expect(b.perch).toBe(LEAVES[1].perch);
    expect(b.position).toEqual(LEAVES[1].at);
  });

  test("lands inside a zone that shrank while it was landing", () => {
    const b = perchedButterfly();
    run(b, 1.2, startledThenLeftAlone);
    expect(b.mode).toBe("land");
    expect(b.perch).toBe(LEAVES[0].perch);

    // The page narrows mid-landing and its leaf falls outside the zone.
    const lower = { ...ZONE, y0: 320 };
    expect(fitToLayout(b, lower, PERCHES)).toBe(true);
    expect(b.perch).toBe(LEAVES[1].perch);
    const landing = run(b, 6, awayFromPage, { start: 1.2, zone: lower });
    expect(b.mode).toBe("perch");
    expect(distance(landing[landing.length - 1].pose, LEAVES[1].at)).toBeLessThan(1);
  });
});
