import { describe, expect, test } from "vitest";
import { createVirtualClockScript } from "./virtual-clock.js";

const OPTIONS = { width: 1080, height: 1920, fps: 30, durationMs: 4000 };

interface PaseoVideoGlobal {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  frame: number;
  timeMs: number;
  seek(targetMs: number): Promise<void>;
  setDuration(ms: number): void;
}

interface SandboxWindow {
  Date: DateConstructor;
  Math: Math;
  performance: { now(): number };
  __PASEO_VIDEO__: PaseoVideoGlobal;
  __PASEO_TIMELINE__?: { seek(targetMs: number): void };
  __PASEO_PROBE__?: () => Promise<ProbeReadout>;
  setTimeout: typeof setTimeout;
  setInterval: typeof setInterval;
  clearTimeout: typeof clearTimeout;
  clearInterval: typeof clearInterval;
  requestAnimationFrame: typeof requestAnimationFrame;
  cancelAnimationFrame: typeof cancelAnimationFrame;
}

interface ProbeReadout {
  frozenDelta: number;
  performanceNow: number;
  random: number;
  dateIso: string;
}

interface VirtualClockHarness {
  window: SandboxWindow;
  probe(): Promise<ProbeReadout>;
}

/**
 * Runs the generated init script with `globalThis` bound to a sandbox object, so the page's
 * timer, Date, performance, and Math overrides never leak into the test process.
 */
function createHarness(images?: ArrayLike<{ decode(): Promise<void> }>): VirtualClockHarness {
  const sandbox = {} as SandboxWindow;
  sandbox.setTimeout = globalThis.setTimeout;
  sandbox.setInterval = globalThis.setInterval;
  sandbox.clearTimeout = globalThis.clearTimeout;
  sandbox.clearInterval = globalThis.clearInterval;
  sandbox.requestAnimationFrame = (() => 0) as unknown as typeof requestAnimationFrame;
  sandbox.cancelAnimationFrame = (() => undefined) as unknown as typeof cancelAnimationFrame;
  const sandboxMath = Object.create(Math) as Math;
  sandboxMath.random = Math.random;
  const sandboxPerformance = { now: () => 0 };
  function SandboxDate(this: unknown, ...args: unknown[]): Date {
    return args.length === 0 ? new Date() : new Date(...(args as [number]));
  }
  Object.setPrototypeOf(SandboxDate, Date);
  SandboxDate.now = Date.now;
  SandboxDate.parse = Date.parse;
  SandboxDate.UTC = Date.UTC;
  sandbox.Date = SandboxDate as unknown as DateConstructor;
  sandbox.Math = sandboxMath;
  sandbox.performance = sandboxPerformance;

  const documentStub = {
    readyState: "complete",
    fonts: { ready: Promise.resolve() },
    // Match real DOM HTMLCollection (array-like without .map) to catch NodeList/HTMLCollection regressions.
    images: images ?? ({ length: 0 } as ArrayLike<{ decode(): Promise<void> }>),
    getAnimations: () => [],
    addEventListener: () => undefined,
  };

  const probeSource = `
    window.__PASEO_PROBE__ = async () => {
      const before = globalThis.Date.now();
      await new Promise((resolve) => realSetTimeout(resolve, 25));
      return {
        frozenDelta: globalThis.Date.now() - before,
        performanceNow: globalThis.performance.now(),
        random: globalThis.Math.random(),
        dateIso: new globalThis.Date().toISOString(),
      };
    };
  `;

  const globals = {
    globalThis: sandbox,
    window: sandbox,
    document: documentStub,
    performance: sandboxPerformance,
    Math: sandboxMath,
    Date: SandboxDate,
    eval: (source: string) => globalThis.eval(source),
    realSetTimeout: globalThis.setTimeout,
  };
  const names = Object.keys(globals);
  const factory = new Function(
    ...names,
    `${probeSource}\n${createVirtualClockScript(OPTIONS)}\nreturn { window, probe: () => window.__PASEO_PROBE__() };`,
  );
  return factory(
    ...names.map((name) => globals[name as keyof typeof globals]),
  ) as VirtualClockHarness;
}

function fireTimeout(harness: VirtualClockHarness, callback: () => void, delayMs: number): number {
  return harness.window.setTimeout(callback, delayMs) as unknown as number;
}

function fireInterval(harness: VirtualClockHarness, callback: () => void, delayMs: number): number {
  return harness.window.setInterval(callback, delayMs) as unknown as number;
}

describe("createVirtualClockScript", () => {
  test("embeds the requested viewport, frame rate, and duration", () => {
    const script = createVirtualClockScript(OPTIONS);
    expect(script).toContain('"width":1080');
    expect(script).toContain('"height":1920');
    expect(script).toContain('"fps":30');
    expect(script).toContain('"durationMs":4000');
  });

  test("installs the Paseo video global with a seek method", async () => {
    const harness = createHarness();
    expect(harness.window.__PASEO_VIDEO__.width).toBe(1080);
    expect(harness.window.__PASEO_VIDEO__.durationMs).toBe(4000);
    await harness.window.__PASEO_VIDEO__.seek(1000);
    expect(harness.window.__PASEO_VIDEO__.timeMs).toBe(1000);
    expect(harness.window.__PASEO_VIDEO__.frame).toBe(30);
  });

  test("updates the advertised duration through setDuration", () => {
    const harness = createHarness();
    harness.window.__PASEO_VIDEO__.setDuration(2500);
    expect(harness.window.__PASEO_VIDEO__.durationMs).toBe(2500);
  });

  test("fires timers in virtual order, not wall-clock order", async () => {
    const harness = createHarness();
    const order: string[] = [];
    fireTimeout(harness, () => order.push("late"), 500);
    fireTimeout(harness, () => order.push("early"), 100);
    await harness.window.__PASEO_VIDEO__.seek(600);
    expect(order).toEqual(["early", "late"]);
  });

  test("does not fire a timer before its virtual due time", async () => {
    const harness = createHarness();
    let fired = false;
    fireTimeout(
      harness,
      () => {
        fired = true;
      },
      250,
    );
    await harness.window.__PASEO_VIDEO__.seek(200);
    expect(fired).toBe(false);
    await harness.window.__PASEO_VIDEO__.seek(250);
    expect(fired).toBe(true);
  });

  test("runs requestAnimationFrame callbacks with the virtual timestamp", async () => {
    const harness = createHarness();
    const frameTimes: number[] = [];
    const step = (time: number) => {
      frameTimes.push(time);
      if (frameTimes.length < 3) {
        harness.window.requestAnimationFrame(step);
      }
    };
    harness.window.requestAnimationFrame(step);
    await harness.window.__PASEO_VIDEO__.seek(100);
    // Seeks step the clock frame by frame at 30fps so rAF-driven scenes advance.
    expect(frameTimes).toEqual([100 / 3, 200 / 3, 100]);
  });

  test("repeats intervals until they are cleared", async () => {
    const harness = createHarness();
    let count = 0;
    const id = fireInterval(
      harness,
      () => {
        count += 1;
        if (count === 3) {
          harness.window.clearInterval(id as unknown as ReturnType<typeof setInterval>);
        }
      },
      100,
    );
    await harness.window.__PASEO_VIDEO__.seek(1000);
    expect(count).toBe(3);
  });

  test("guards against a zero-delay timer loop", async () => {
    const harness = createHarness();
    const recurse = () => {
      fireTimeout(harness, recurse, 0);
    };
    fireTimeout(harness, recurse, 0);
    await expect(harness.window.__PASEO_VIDEO__.seek(1000)).rejects.toThrow(
      /zero-delay timer is looping/,
    );
  });

  test("freezes the wall clock during a scene and pins Math.random", async () => {
    const harness = createHarness();
    expect(await harness.probe()).toEqual({
      frozenDelta: 0,
      performanceNow: 0,
      random: 0.5,
      dateIso: "2024-01-01T00:00:00.000Z",
    });
  });

  test("calls the page's timeline hook after seeking", async () => {
    const harness = createHarness();
    const calls: number[] = [];
    harness.window.__PASEO_TIMELINE__ = { seek: (targetMs: number) => calls.push(targetMs) };
    await harness.window.__PASEO_VIDEO__.seek(500);
    expect(calls).toEqual([500]);
  });

  test("decodes array-like document.images collections without calling .map directly", async () => {
    let decoded = false;
    const htmlCollectionLike = {
      0: {
        decode: () => {
          decoded = true;
          return Promise.resolve();
        },
      },
      length: 1,
    };
    const harness = createHarness(htmlCollectionLike);
    await harness.window.__PASEO_VIDEO__.seek(100);
    expect(decoded).toBe(true);
  });
});
