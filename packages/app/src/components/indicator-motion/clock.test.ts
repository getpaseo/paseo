import { Animated } from "react-native";
import { describe, expect, test } from "vitest";
import { createIndicatorClock } from "./clock";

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

// Where the cycle is at each of the given clock readings.
function positionsAt(elapsed: number[], steps?: number): number[] {
  const elapsedMs = new Animated.Value(0);
  const position = createIndicatorClock(elapsedMs).cycle(PERIOD_MS, steps);
  return elapsed.map((ms) => {
    elapsedMs.setValue(ms);
    return Math.round(read(position) * 1e6) / 1e6;
  });
}

// A display's frames, as the native driver's clock counts them: whole frames from zero.
function frames(hz: number, count: number): number[] {
  return Array.from({ length: count }, (_, frame) => (frame * 1000) / hz);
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
});
