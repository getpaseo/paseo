import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, expect, it } from "vitest";
import { STATUS_RING_PERIOD_MS, STATUS_RING_STEPS } from "@/components/status-ring/geometry";
import { type IndicatorLoop, useIndicatorLoop } from "./loop.web";
import { INDICATOR_STEP_MS } from "./steps";

// A ring and a shimmer: two stepped loops of different lengths on the step grid, one counted from
// the timeline's origin and one from the step it started in.
const RING: IndicatorLoop = {
  keyframes: [
    { transform: "rotate(0deg)", easing: `steps(${STATUS_RING_STEPS})` },
    { transform: "rotate(360deg)" },
  ],
  durationMs: STATUS_RING_PERIOD_MS,
  phase: "shared",
};
const SHIMMER_STEPS = 42;
const SHIMMER: IndicatorLoop = {
  keyframes: [
    { transform: "translateX(-100px)", easing: `steps(${SHIMMER_STEPS})` },
    { transform: "translateX(300px)" },
  ],
  durationMs: SHIMMER_STEPS * INDICATOR_STEP_MS,
  phase: "own",
};

function Indicators() {
  const ringRef = useIndicatorLoop(RING);
  const shimmerRef = useIndicatorLoop(SHIMMER);
  return (
    <>
      <View ref={ringRef} testID="ring" />
      <View ref={shimmerRef} testID="shimmer" />
    </>
  );
}

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function mountIndicators(): { ring: Animation; shimmer: Animation } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<Indicators />));
  const animationOf = (testId: string) => {
    const element = container.querySelector(`[data-testid="${testId}"]`);
    const animation = element?.getAnimations()[0];
    if (!animation) throw new Error(`${testId} is not animating`);
    return animation;
  };
  return { ring: animationOf("ring"), shimmer: animationOf("shimmer") };
}

/**
 * Steps through every timeline time, on the microsecond marks a browser stamps frames at, around
 * each of the grid's next `boundaries` step boundaries. Reports how often each loop turned over and
 * the times at which one of the two turned over and the other did not.
 */
function sweepBoundaries(
  loops: { ring: Animation; shimmer: Animation },
  boundaries: number,
): { ringTurnovers: number; shimmerTurnovers: number; turningOneLoop: number[] } {
  const elements = {
    ring: loops.ring.effect as KeyframeEffect,
    shimmer: loops.shimmer.effect as KeyframeEffect,
  };
  const startTimes = {
    ring: Number(loops.ring.startTime),
    shimmer: Number(loops.shimmer.startTime),
  };
  loops.ring.pause();
  loops.shimmer.pause();
  const showAt = (timelineMs: number) => {
    loops.ring.currentTime = timelineMs - startTimes.ring;
    loops.shimmer.currentTime = timelineMs - startTimes.shimmer;
    return {
      ring: getComputedStyle(elements.ring.target!).transform,
      shimmer: getComputedStyle(elements.shimmer.target!).transform,
    };
  };

  const firstStep = Math.ceil(startTimes.shimmer / INDICATOR_STEP_MS) + 1;
  const turnovers = { ringTurnovers: 0, shimmerTurnovers: 0, turningOneLoop: [] as number[] };
  for (let step = firstStep; step < firstStep + boundaries; step += 1) {
    const boundaryUs = Math.round(step * INDICATOR_STEP_MS * 1000);
    let previous = showAt((boundaryUs - 20) / 1000);
    for (let frameUs = boundaryUs - 19; frameUs <= boundaryUs + 20; frameUs += 1) {
      const current = showAt(frameUs / 1000);
      const ringTurned = current.ring !== previous.ring;
      const shimmerTurned = current.shimmer !== previous.shimmer;
      if (ringTurned) turnovers.ringTurnovers += 1;
      if (shimmerTurned) turnovers.shimmerTurnovers += 1;
      if (ringTurned !== shimmerTurned) {
        turnovers.turningOneLoop.push(frameUs / 1000);
      }
      previous = current;
    }
  }
  return turnovers;
}

it("turns loops of different lengths over on the same frame, whenever the frame is stamped", () => {
  const loops = mountIndicators();

  // Each loop turns over once at every boundary, and never on a frame without the other.
  expect(sweepBoundaries(loops, 300)).toEqual({
    ringTurnovers: 300,
    shimmerTurnovers: 300,
    turningOneLoop: [],
  });
});
