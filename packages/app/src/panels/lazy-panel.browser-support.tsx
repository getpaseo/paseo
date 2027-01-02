import type { ComponentType } from "react";
import { View } from "react-native";

function burnRenderMs(durationMs: number): void {
  const start = performance.now();
  while (performance.now() - start < durationMs) {
    // Busy-wait between fibers so React 19 concurrent RetryLane time-slicing yields at 5 ms.
  }
}

function BusyWorkloadSection({ index }: { index: number }) {
  burnRenderMs(2);
  return <View testID={`workload-section-${index}`} />;
}

/**
 * Multi-fiber render workload shared by lazy-panel streaming regression suites so concurrent
 * RetryLane rendering yields across 5 ms slices while 60 Hz store updates stream.
 */
export function MultiFiberRenderWorkload() {
  return (
    <>
      {Array.from({ length: 12 }, (_, index) => (
        <BusyWorkloadSection key={index} index={index} />
      ))}
    </>
  );
}

/**
 * Creates a deferred `createLazyPanel` loader whose `started` promise resolves with the component
 * resolver once React actually invokes `load()`.
 */
export function createDeferredLoader<P extends object>() {
  let signalStarted!: (resolve: (component: ComponentType<P>) => void) => void;
  const started = new Promise<(component: ComponentType<P>) => void>((resolve) => {
    signalStarted = resolve;
  });
  const load = () =>
    new Promise<ComponentType<P>>((resolve) => {
      signalStarted(resolve);
    });
  return { load, started };
}

/**
 * Drives `onTick` on every animation frame until stopped, and resolves `waitForNextTick()` on the
 * next delivered frame so tests synchronize on real frame events without polling.
 */
export function startFrameStream(onTick: (seq: number) => void): {
  stop: () => void;
  waitForNextTick: () => Promise<number>;
} {
  let active = true;
  let seq = 0;
  let rafId = 0;
  const waiters = new Set<(tick: number) => void>();
  const step = () => {
    if (!active) return;
    seq += 1;
    onTick(seq);
    for (const resolve of waiters) {
      resolve(seq);
    }
    waiters.clear();
    rafId = requestAnimationFrame(step);
  };
  rafId = requestAnimationFrame(step);
  return {
    stop: () => {
      active = false;
      cancelAnimationFrame(rafId);
      waiters.clear();
    },
    waitForNextTick: () =>
      new Promise<number>((resolve) => {
        waiters.add(resolve);
      }),
  };
}
