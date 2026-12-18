export interface VirtualClockOptions {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
}

/**
 * The init script runs before any page code, so every animation the scene starts lands on the
 * virtual clock. `seek` is async because it waits for fonts and images between timer steps.
 */
export function createVirtualClockScript(options: VirtualClockOptions): string {
  const config = JSON.stringify({
    width: options.width,
    height: options.height,
    fps: options.fps,
    durationMs: options.durationMs,
  });
  return `(() => {
  "use strict";
  const CONFIG = ${config};
  const T0 = Date.UTC(2024, 0, 1);
  const MAX_TIMER_STEPS = 200000;
  const MAX_FRAME_STEPS = 200000;
  const MAX_TOTAL_STEPS = 200000;
  const MAX_STEP_MS = 1000;

  let now = 0;
  let lastFrameAt = 0;
  let nextTimerId = 1;
  let nextFrameId = 1;
  const timers = new Map();
  const frameCallbacks = new Map();

  function scheduleTimer(callback, delay, period) {
    const id = nextTimerId++;
    const wait = Number(delay);
    const delayMs = Number.isFinite(wait) && wait > 0 ? wait : 0;
    timers.set(id, { callback, due: now + delayMs, period, delayMs });
    return id;
  }

  globalThis.__PASEO_NATIVE_RANDOM__ = Math.random;
  Math.random = function () { return 0.5; };

  Date.now = function () { return T0 + now; };
  const RealDate = Date;
  function PaseoDate(...args) {
    if (!new.target) {
      return new RealDate(T0 + now).toString();
    }
    return args.length === 0 ? new RealDate(T0 + now) : new RealDate(...args);
  }
  PaseoDate.prototype = RealDate.prototype;
  PaseoDate.now = Date.now;
  PaseoDate.parse = RealDate.parse;
  PaseoDate.UTC = RealDate.UTC;
  globalThis.Date = PaseoDate;

  performance.now = function () { return now; };

  globalThis.setTimeout = function (callback, delay, ...args) {
    const callbackFn = typeof callback === "function" ? () => callback(...args) : () => (0, eval)(String(callback));
    return scheduleTimer(callbackFn, delay, null);
  };
  globalThis.setInterval = function (callback, delay, ...args) {
    const callbackFn = typeof callback === "function" ? () => callback(...args) : () => (0, eval)(String(callback));
    return scheduleTimer(callbackFn, delay, Math.max(1, Number(delay) || 0));
  };
  globalThis.clearTimeout = function (id) { timers.delete(id); };
  globalThis.clearInterval = function (id) { timers.delete(id); };

  globalThis.requestAnimationFrame = function (callback) {
    const id = nextFrameId++;
    frameCallbacks.set(id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = function (id) { frameCallbacks.delete(id); };

  function runFrameCallbacks(current) {
    if (frameCallbacks.size === 0) {
      return;
    }
    const batch = Array.from(frameCallbacks.values());
    frameCallbacks.clear();
    for (const callback of batch) {
      try {
        callback(current);
      } catch (error) {
        reportError(error);
      }
    }
  }

  function runTimersDue() {
    let fired = 0;
    for (;;) {
      let nextId = 0;
      let nextDue = Infinity;
      for (const [id, timer] of timers) {
        if (timer.due <= now && timer.due < nextDue) {
          nextId = id;
          nextDue = timer.due;
        }
      }
      if (nextId === 0) {
        return;
      }
      fired += 1;
      if (fired > MAX_TIMER_STEPS) {
        throw new Error("Paseo virtual clock: more than " + MAX_TIMER_STEPS + " timers fired at " + now + "ms; a zero-delay timer is looping.");
      }
      const timer = timers.get(nextId);
      if (timer.period === null) {
        timers.delete(nextId);
      } else {
        timer.due += timer.period;
      }
      try {
        timer.callback();
      } catch (error) {
        reportError(error);
      }
    }
  }

  function earliestTimerDue() {
    let earliest = Infinity;
    for (const timer of timers.values()) {
      if (timer.due < earliest) {
        earliest = timer.due;
      }
    }
    return earliest;
  }

  function syncWebAnimations(targetMs) {
    for (const animation of document.getAnimations()) {
      animation.pause();
      animation.currentTime = targetMs;
    }
  }

  async function settle() {
    if (document.readyState !== "complete") {
      await new Promise((resolve) => {
        document.addEventListener("load", resolve, { once: true });
      });
    }
    await document.fonts.ready;
    await Promise.all(
      Array.from(document.images).map((image) => image.decode().catch(() => undefined)),
    );
  }

  async function seek(targetMs) {
    const target = Math.max(0, Number(targetMs));
    const frameMs = Math.max(1, 1000 / CONFIG.fps);
    let iterations = 0;
    for (;;) {
      iterations += 1;
      if (iterations > MAX_TOTAL_STEPS) {
        throw new Error("Paseo virtual clock: the clock did not settle before " + target + "ms.");
      }
      const nextFrameAt = frameCallbacks.size > 0 ? lastFrameAt + frameMs : Infinity;
      const nextStop = Math.min(earliestTimerDue(), nextFrameAt);
      if (nextStop > target) {
        now = target;
        break;
      }
      now = Math.max(now, nextStop);
      runTimersDue();
      if (frameCallbacks.size > 0 && now >= lastFrameAt + frameMs - 1e-9) {
        lastFrameAt = now;
        runFrameCallbacks(now);
      }
    }
    now = target;
    syncWebAnimations(target);
    if (typeof window.__PASEO_TIMELINE__?.seek === "function") {
      window.__PASEO_TIMELINE__.seek(target);
    }
    await settle();
    globalThis.__PASEO_VIDEO__.frame = Math.round((target / 1000) * CONFIG.fps);
    globalThis.__PASEO_VIDEO__.timeMs = target;
  }

  globalThis.__PASEO_VIDEO__ = {
    width: CONFIG.width,
    height: CONFIG.height,
    fps: CONFIG.fps,
    durationMs: CONFIG.durationMs,
    frame: 0,
    timeMs: 0,
    seek,
    setDuration(durationMs) {
      CONFIG.durationMs = durationMs;
      globalThis.__PASEO_VIDEO__.durationMs = durationMs;
    },
  };
})();`;
}
