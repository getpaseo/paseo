import { vi } from "vitest";

export interface AnimationFrameDriver {
  flushFrames: (count: number) => void;
  flushUntilIdle: (maxFrames?: number) => void;
  pendingCount: () => number;
  restore: () => void;
}

export function installAnimationFrameDriver(): AnimationFrameDriver {
  let frameQueue: FrameRequestCallback[] = [];
  const originalRequestAnimationFrame = globalThis.requestAnimationFrame;

  globalThis.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
    frameQueue.push(callback);
    return frameQueue.length;
  }) as typeof requestAnimationFrame;

  const flushFrames = (count: number): void => {
    for (let index = 0; index < count; index += 1) {
      const callbacks = frameQueue;
      frameQueue = [];
      for (const callback of callbacks) {
        callback(index);
      }
    }
  };

  return {
    flushFrames,
    flushUntilIdle(maxFrames = 10) {
      for (let index = 0; index < maxFrames && frameQueue.length > 0; index += 1) {
        flushFrames(1);
      }
    },
    pendingCount: () => frameQueue.length,
    restore() {
      if (originalRequestAnimationFrame) {
        globalThis.requestAnimationFrame = originalRequestAnimationFrame;
        return;
      }
      delete (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame })
        .requestAnimationFrame;
    },
  };
}
