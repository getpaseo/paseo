import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusWithRetries } from "./web-focus";

describe("focusWithRetries", () => {
  let frameQueue: FrameRequestCallback[] = [];
  let originalRequestAnimationFrame: typeof requestAnimationFrame | undefined;

  beforeEach(() => {
    frameQueue = [];
    originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      frameQueue.push(callback);
      return frameQueue.length;
    }) as typeof requestAnimationFrame;
  });

  afterEach(() => {
    if (originalRequestAnimationFrame) {
      globalThis.requestAnimationFrame = originalRequestAnimationFrame;
      return;
    }

    delete (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame })
      .requestAnimationFrame;
  });

  function flushAnimationFrames(count: number): void {
    for (let index = 0; index < count; index += 1) {
      const callbacks = frameQueue;
      frameQueue = [];
      for (const callback of callbacks) {
        callback(index);
      }
    }
  }

  it("tries to focus immediately before waiting for animation frames", () => {
    let focused = false;
    const focus = vi.fn(() => {
      focused = true;
    });
    const onSuccess = vi.fn();

    focusWithRetries({
      focus,
      isFocused: () => focused,
      onSuccess,
    });

    expect(focus).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(frameQueue).toHaveLength(0);
  });

  it("can defer the first focus attempt until the next animation frame", () => {
    const focus = vi.fn();

    focusWithRetries({
      focus,
      isFocused: () => true,
      deferInitialAttempt: true,
    });

    expect(focus).not.toHaveBeenCalled();

    flushAnimationFrames(1);

    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("cancels a deferred focus before its first attempt", () => {
    const focus = vi.fn();
    const cancel = focusWithRetries({
      focus,
      isFocused: () => false,
      deferInitialAttempt: true,
    });

    cancel();
    flushAnimationFrames(1);

    expect(focus).not.toHaveBeenCalled();
  });

  it("keeps retrying on later animation frames until focus succeeds", () => {
    let focused = false;
    let attempts = 0;
    const focus = vi.fn(() => {
      attempts += 1;
      if (attempts >= 3) {
        focused = true;
      }
    });
    const onSuccess = vi.fn();

    focusWithRetries({
      focus,
      isFocused: () => focused,
      onSuccess,
    });

    expect(focus).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();

    flushAnimationFrames(2);
    expect(focus).toHaveBeenCalledTimes(2);
    expect(onSuccess).not.toHaveBeenCalled();

    flushAnimationFrames(2);
    expect(focus).toHaveBeenCalledTimes(3);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it("stops retrying after cancellation", () => {
    const focus = vi.fn();

    const cancel = focusWithRetries({
      focus,
      isFocused: () => false,
    });

    expect(focus).toHaveBeenCalledTimes(1);

    cancel();
    flushAnimationFrames(4);

    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("aborts before starting when shouldAbort is already true", () => {
    const focus = vi.fn();
    const onTimeout = vi.fn();

    focusWithRetries({
      focus,
      isFocused: () => false,
      deferInitialAttempt: true,
      shouldAbort: () => true,
      onTimeout,
    });

    flushAnimationFrames(4);

    expect(focus).not.toHaveBeenCalled();
    expect(onTimeout).not.toHaveBeenCalled();
    expect(frameQueue).toHaveLength(0);
  });

  it("stops retrying without calling focus when shouldAbort becomes true mid-retry", () => {
    let abort = false;
    const focus = vi.fn();
    const onSuccess = vi.fn();
    const onTimeout = vi.fn();

    focusWithRetries({
      focus,
      isFocused: () => false,
      shouldAbort: () => abort,
      onSuccess,
      onTimeout,
    });

    expect(focus).toHaveBeenCalledTimes(1);

    abort = true;
    flushAnimationFrames(4);

    expect(focus).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onTimeout).not.toHaveBeenCalled();
    expect(frameQueue).toHaveLength(0);
  });
});
