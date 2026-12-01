import { Animated } from "react-native";
import { describe, expect, test } from "vitest";
import { type ClockDriver, createIndicatorClock } from "./clock";

const PERIOD_MS = 900;
const STEPS = 27;
const STEP_MS = PERIOD_MS / STEPS;

// Animated only pushes a derived value to a mounted view, so this asks the node for it the way the
// view's props do.
function read(node: object): number {
  if (!("__getValue" in node) || typeof node.__getValue !== "function") {
    throw new Error("Not an Animated node");
  }
  return Number(node.__getValue());
}

// Float arithmetic in the driver leaves noise far below a pixel.
function rounded(position: number): number {
  return Math.round(position * 1e6) / 1e6;
}

// Where the cycle is at each of the given clock readings.
function positionsAt(elapsed: number[], steps?: number): number[] {
  const elapsedMs = new Animated.Value(0);
  const position = createIndicatorClock(elapsedMs).cycle(PERIOD_MS, { steps });
  return elapsed.map((ms) => {
    elapsedMs.setValue(ms);
    return rounded(read(position));
  });
}

// A display's frames, as the native driver's clock counts them: whole frames from zero.
function frames(hz: number, count: number): number[] {
  return Array.from({ length: count }, (_, frame) => (frame * 1000) / hz);
}

// A driver that advances nothing by itself, so the test decides when it ends.
function heldDriver() {
  let onEnd: ((result: { finished: boolean }) => void) | null = null;
  function end(finished: boolean) {
    const ended = onEnd;
    onEnd = null;
    ended?.({ finished });
  }
  const driver: ClockDriver = {
    start(ended) {
      onEnd = ended;
    },
    stop: () => end(false),
  };
  return {
    drive: () => driver,
    /** What the native driver does when two frames carry the same timestamp. */
    finish: () => end(true),
    running: () => onEnd !== null,
  };
}

describe("indicator clock", () => {
  test("a cycle without steps advances with every frame", () => {
    expect(positionsAt([0, 16, 450, 899, 900, 916])).toEqual([0, 16, 450, 899, 0, 16]);
  });

  test("a stepped cycle only ever sits on one of its even steps", () => {
    const positions = positionsAt(frames(60, 3 * 54), STEPS);

    expect(new Set(positions).size).toBe(STEPS);
    for (const position of positions) {
      expect(position / STEP_MS).toBeCloseTo(Math.round(position / STEP_MS), 4);
      expect(position).toBeLessThan(PERIOD_MS);
    }
  });

  test.each([60, 90, 120])("at %i Hz every step is held for the same number of frames", (hz) => {
    const positions = positionsAt(frames(hz, hz * 3), STEPS);
    const heldFor: number[] = [];
    let run = 1;
    for (let frame = 1; frame < positions.length; frame += 1) {
      if (positions[frame] === positions[frame - 1]) {
        run += 1;
      } else {
        heldFor.push(run);
        run = 1;
      }
    }

    // The first step is cut short by the lead; every step after it is whole.
    expect(new Set(heldFor.slice(1))).toEqual(new Set([hz / 30]));
  });

  test("a frame that lands a hair early or late shows the same step", () => {
    const onTime = positionsAt(frames(60, 120), STEPS);
    const early = positionsAt(
      frames(60, 120).map((ms) => ms - 0.2),
      STEPS,
    ).slice(1);
    const late = positionsAt(
      frames(60, 120).map((ms) => ms + 0.2),
      STEPS,
    );

    expect(early).toEqual(onTime.slice(1));
    expect(late).toEqual(onTime);
  });

  test("a cycle with its own phase starts at its first step and turns over with the others", () => {
    const shimmerSteps = 41;
    const shimmerPeriodMs = shimmerSteps * STEP_MS;
    let nowMs = 0;
    const elapsedMs = new Animated.Value(0);
    const clock = createIndicatorClock(elapsedMs, () => nowMs);
    const stop = clock.run();

    // The shared clock has been running for a while when the shimmer appears.
    nowMs = 1010;
    const ring = clock.cycle(PERIOD_MS, { steps: STEPS });
    const shimmer = clock.cycle(shimmerPeriodMs, { steps: shimmerSteps, phase: "own" });
    const readings = frames(60, 3 * 60)
      .map((ms) => ms + 1010)
      .map((ms) => {
        elapsedMs.setValue(ms);
        return { ring: rounded(read(ring)), shimmer: rounded(read(shimmer)) };
      });
    stop();

    expect(readings[0].shimmer).toBeLessThan(STEP_MS);
    const shimmerTurns: number[] = [];
    const ringTurns: number[] = [];
    for (let frame = 1; frame < readings.length; frame += 1) {
      if (readings[frame].shimmer !== readings[frame - 1].shimmer) shimmerTurns.push(frame);
      if (readings[frame].ring !== readings[frame - 1].ring) ringTurns.push(frame);
    }
    expect(shimmerTurns.length).toBeGreaterThan(80);
    expect(shimmerTurns).toEqual(ringTurns);
  });

  test("a cycle with its own phase on an idle clock starts with the clock", () => {
    const elapsedMs = new Animated.Value(0);
    const clock = createIndicatorClock(elapsedMs, () => 5000);
    const shimmer = clock.cycle(41 * STEP_MS, { steps: 41, phase: "own" });

    expect(read(shimmer)).toBe(0);
  });

  test("a clock the driver ends under a running indicator starts again at the current time", () => {
    let nowMs = 0;
    const elapsedMs = new Animated.Value(0);
    const driver = heldDriver();
    const clock = createIndicatorClock(elapsedMs, () => nowMs, driver.drive);
    const stop = clock.run();

    nowMs = 37_650;
    driver.finish();

    expect(driver.running()).toBe(true);
    expect(read(elapsedMs)).toBe(37_650);

    stop();
    expect(driver.running()).toBe(false);
  });

  test("a clock that starts again keeps a cycle with its own phase on its first step", () => {
    let nowMs = 0;
    const elapsedMs = new Animated.Value(0);
    const driver = heldDriver();
    const clock = createIndicatorClock(elapsedMs, () => nowMs, driver.drive);
    const stop = clock.run();

    nowMs = 37_650;
    driver.finish();
    nowMs = 40_000;
    const shimmer = clock.cycle(41 * STEP_MS, { steps: 41, phase: "own" });
    elapsedMs.setValue(40_000);
    stop();

    expect(read(shimmer)).toBeLessThan(STEP_MS);
  });
});
