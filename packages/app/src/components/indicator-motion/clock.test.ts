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

// A driver that advances nothing by itself, so the test decides when each span ends and when the
// native driver says where a stopped clock is.
function heldDriver() {
  const spansFromMs: number[] = [];
  const reports: ((heldMs: number) => void)[] = [];
  let onEnd: ((result: { finished: boolean }) => void) | null = null;
  function end(finished: boolean) {
    const ended = onEnd;
    onEnd = null;
    ended?.({ finished });
  }
  return {
    drive(_elapsedMs: Animated.Value, fromMs: number): ClockDriver {
      spansFromMs.push(fromMs);
      return {
        start(ended) {
          onEnd = ended;
        },
        stop(onHeld) {
          reports.push(onHeld);
          end(false);
        },
      };
    },
    /** What the native driver reports when it has counted a whole span. */
    finish: () => end(true),
    /** The native driver's answer to the oldest stop it has not answered. */
    reportHeld: (heldMs: number) => reports.shift()?.(heldMs),
    running: () => onEnd !== null,
    spansFromMs,
  };
}

// The clock stops after the commit that took its last indicator away.
async function commit(): Promise<void> {
  await Promise.resolve();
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
    const clock = createIndicatorClock(elapsedMs, () => nowMs, heldDriver().drive);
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

  test("a span that ends under a running indicator is followed by one from where it ended", async () => {
    let nowMs = 0;
    const driver = heldDriver();
    const clock = createIndicatorClock(new Animated.Value(0), () => nowMs, driver.drive);
    const stop = clock.run();

    // The JS thread hears about the end a few milliseconds after it.
    nowMs = 600_012;
    driver.finish();

    expect(driver.running()).toBe(true);
    expect(driver.spansFromMs).toEqual([0, 600_000]);

    stop();
    await commit();
    expect(driver.running()).toBe(false);
  });

  test("a stopped clock holds its time and counts on from it", async () => {
    let nowMs = 0;
    const driver = heldDriver();
    const clock = createIndicatorClock(new Animated.Value(0), () => nowMs, driver.drive);

    const stop = clock.run();
    nowMs = 5000;
    stop();
    await commit();
    expect(driver.running()).toBe(false);
    // The native driver started counting a frame after the JS thread asked.
    driver.reportHeld(4983);

    nowMs = 90_000;
    clock.run();

    expect(driver.spansFromMs).toEqual([0, 4983]);
  });

  test("a clock restarted before the driver reports counts on from its own reading", async () => {
    let nowMs = 0;
    const driver = heldDriver();
    const clock = createIndicatorClock(new Animated.Value(0), () => nowMs, driver.drive);

    const stopFirst = clock.run();
    nowMs = 5000;
    stopFirst();
    await commit();
    const stopSecond = clock.run();
    nowMs = 7000;
    stopSecond();
    await commit();
    // The answer to the first stop arrives after the second.
    driver.reportHeld(4983);
    clock.run();

    expect(driver.spansFromMs).toEqual([0, 5000, 7000]);
  });

  test("the clock keeps counting when one indicator takes over from another in a commit", async () => {
    const driver = heldDriver();
    const clock = createIndicatorClock(new Animated.Value(0), () => 0, driver.drive);

    const stopChat = clock.run();
    stopChat();
    const stopSidebar = clock.run();
    await commit();

    expect(driver.running()).toBe(true);
    expect(driver.spansFromMs).toEqual([0]);

    stopSidebar();
    await commit();
    expect(driver.running()).toBe(false);
  });

  test("a cycle with its own phase on a stopped clock starts where the clock will count on", async () => {
    let nowMs = 0;
    const elapsedMs = new Animated.Value(0);
    const driver = heldDriver();
    const clock = createIndicatorClock(elapsedMs, () => nowMs, driver.drive);
    const stop = clock.run();
    nowMs = 5000;
    stop();
    await commit();
    driver.reportHeld(4983);

    const shimmer = clock.cycle(41 * STEP_MS, { steps: 41, phase: "own" });
    elapsedMs.setValue(4983);

    expect(read(shimmer)).toBeLessThan(STEP_MS);
  });

  test("a cycle with its own phase starts at its first step in a later span too", () => {
    let nowMs = 0;
    const elapsedMs = new Animated.Value(0);
    const driver = heldDriver();
    const clock = createIndicatorClock(elapsedMs, () => nowMs, driver.drive);
    const stop = clock.run();

    nowMs = 600_012;
    driver.finish();
    // The second span started at 600 000 on the clock, 12 ms late on the JS thread.
    nowMs = 640_012;
    const shimmer = clock.cycle(41 * STEP_MS, { steps: 41, phase: "own" });
    elapsedMs.setValue(640_000);
    stop();

    expect(read(shimmer)).toBeLessThan(STEP_MS);
  });
});
