import { describe, expect, it } from "vitest";
import { createNativeSplashController } from "./controller";

function createFakeSplash() {
  const frames: Array<() => void> = [];
  const timers: Array<{ callback: () => void; ms: number }> = [];
  const splash = { hides: 0 };
  const controller = createNativeSplashController(
    {
      hide: () => {
        splash.hides += 1;
      },
      afterNextFrame: (callback) => {
        frames.push(callback);
      },
      startTimer: (callback, ms) => {
        timers.push({ callback, ms });
      },
    },
    { capMs: 3_000 },
  );
  const runFrame = () => {
    for (const callback of frames.splice(0)) callback();
  };
  const runCap = () => {
    for (const timer of timers.splice(0)) timer.callback();
  };
  return { controller, splash, runFrame, runCap, timers };
}

describe("native splash", () => {
  it("stays up while a screen holds it and hides a frame after the last release", () => {
    const { controller, splash, runFrame } = createFakeSplash();
    const releaseLaunch = controller.hold();
    const releaseScreen = controller.hold();

    releaseLaunch();
    runFrame();
    expect(splash.hides).toBe(0);

    releaseScreen();
    expect(splash.hides).toBe(0);
    runFrame();
    expect(splash.hides).toBe(1);
  });

  it("stays up when the next screen takes the hold before the frame passes", () => {
    const { controller, splash, runFrame } = createFakeSplash();
    const releaseSplashRoute = controller.hold();

    releaseSplashRoute();
    const releaseWorkspace = controller.hold();
    runFrame();
    expect(splash.hides).toBe(0);

    releaseWorkspace();
    runFrame();
    expect(splash.hides).toBe(1);
  });

  it("hides when the cap runs out even while a screen still holds it", () => {
    const { controller, splash, runCap, runFrame, timers } = createFakeSplash();
    const release = controller.hold();

    expect(timers.map((timer) => timer.ms)).toEqual([3_000]);
    runCap();
    expect(splash.hides).toBe(1);

    release();
    runFrame();
    expect(controller.hold()).toBeTypeOf("function");
    runFrame();
    expect(splash.hides).toBe(1);
  });

  it("counts a repeated release once", () => {
    const { controller, splash, runFrame } = createFakeSplash();
    const first = controller.hold();
    controller.hold();

    first();
    first();
    runFrame();
    expect(splash.hides).toBe(0);
  });
});
