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
 * Drives `onTick` on every animation frame until the returned stop callback runs.
 */
export function startFrameStream(onTick: (seq: number) => void): () => void {
  let active = true;
  let seq = 0;
  let rafId = 0;
  const step = () => {
    if (!active) return;
    seq += 1;
    onTick(seq);
    rafId = requestAnimationFrame(step);
  };
  rafId = requestAnimationFrame(step);
  return () => {
    active = false;
    cancelAnimationFrame(rafId);
  };
}
