/** Animation frames a test runs by hand, for code that is given its frame functions. */
export function createFakeFrames() {
  const pending = new Map<number, () => void>();
  let nextFrameId = 1;

  function runNextFrame(): void {
    const next = pending.entries().next().value;
    if (!next) {
      throw new Error("Expected a pending frame");
    }
    const [frameId, callback] = next;
    pending.delete(frameId);
    callback();
  }

  return {
    requestFrame(callback: () => void): number {
      const frameId = nextFrameId;
      nextFrameId += 1;
      pending.set(frameId, callback);
      return frameId;
    },
    cancelFrame(frameId: number): void {
      pending.delete(frameId);
    },
    runNextFrame,
    /** Runs until nothing asks for another frame, and returns how many ran. */
    runToRest(): number {
      let count = 0;
      while (pending.size > 0) {
        runNextFrame();
        count += 1;
      }
      return count;
    },
    pendingCount: () => pending.size,
  };
}
