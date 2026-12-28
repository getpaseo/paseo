import { createRequire } from "node:module";
import path from "node:path";
import { Easing, ReduceMotion, withTiming } from "react-native-reanimated";
import { beforeAll, describe, expect, it } from "vitest";

interface RuntimeTimingAnimation {
  current: number;
  onStart: (
    animation: RuntimeTimingAnimation,
    value: number,
    now: number,
    previousAnimation: RuntimeTimingAnimation | undefined,
  ) => void;
  onFrame: (animation: RuntimeTimingAnimation, now: number) => boolean;
}

type WithTimingEntry = typeof withTiming;

const require = createRequire(import.meta.url);
const reanimatedPackageDir = path.dirname(require.resolve("react-native-reanimated/package.json"));
const reanimatedSourceTimingPath = path.join(reanimatedPackageDir, "src/animation/timing.ts");

function createAnimation(
  withTimingFn: WithTimingEntry,
  toValue: number,
  duration: number,
): RuntimeTimingAnimation {
  return withTimingFn(toValue, {
    duration,
    easing: Easing.out(Easing.exp),
    reduceMotion: ReduceMotion.Never,
  }) as unknown as RuntimeTimingAnimation;
}

describe("patched react-native-reanimated withTiming", () => {
  let sourceWithTiming: WithTimingEntry;

  beforeAll(async () => {
    const sourceModule = (await import(/* @vite-ignore */ reanimatedSourceTimingPath)) as {
      withTiming: WithTimingEntry;
    };
    sourceWithTiming = sourceModule.withTiming;
  });

  it("loads the Metro source entry separately from the compiled module entry", () => {
    expect(sourceWithTiming).toBeTypeOf("function");
    expect(sourceWithTiming).not.toBe(withTiming);
  });

  for (const entry of [
    { name: "lib/module/animation/timing.js", getWithTiming: () => withTiming },
    { name: "src/animation/timing.ts", getWithTiming: () => sourceWithTiming },
  ]) {
    describe(entry.name, () => {
      it("clamps negative elapsed time so a stale Choreographer VSYNC does not jump backward", () => {
        const anim = createAnimation(entry.getWithTiming(), 2400, 250);

        anim.onStart(anim, 672, 1007, undefined);
        const staleFrameFinished = anim.onFrame(anim, 1000);

        expect(staleFrameFinished).toBe(false);
        expect(anim.current).toBe(672);

        const nextFrameFinished = anim.onFrame(anim, 1016.67);
        expect(nextFrameFinished).toBe(false);
        expect(anim.current).toBeGreaterThan(672);
        expect(anim.current).toBeLessThan(2400);
      });

      it("completes immediately for duration 0 even when the first frame timestamp precedes startTime", () => {
        const anim = createAnimation(entry.getWithTiming(), 2400, 0);

        anim.onStart(anim, 672, 1007, undefined);
        const finished = anim.onFrame(anim, 1000);

        expect(finished).toBe(true);
        expect(anim.current).toBe(2400);
      });
    });
  }
});
