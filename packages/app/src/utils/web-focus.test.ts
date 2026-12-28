import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installAnimationFrameDriver,
  type AnimationFrameDriver,
} from "@/test-utils/animation-frame-driver";
import { focusWithRetries } from "./web-focus";

describe("focusWithRetries", () => {
  let frames: AnimationFrameDriver;

  beforeEach(() => {
    frames = installAnimationFrameDriver();
  });

  afterEach(() => {
    frames.restore();
  });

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
    expect(frames.pendingCount()).toBe(0);
  });

  it("can defer the first focus attempt until the next animation frame", () => {
    const focus = vi.fn();

    focusWithRetries({
      focus,
      isFocused: () => true,
      deferInitialAttempt: true,
    });

    expect(focus).not.toHaveBeenCalled();

    frames.flushFrames(1);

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
    frames.flushFrames(1);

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

    frames.flushFrames(2);
    expect(focus).toHaveBeenCalledTimes(2);
    expect(onSuccess).not.toHaveBeenCalled();

    frames.flushFrames(2);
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
    frames.flushFrames(4);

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

    frames.flushFrames(4);

    expect(focus).not.toHaveBeenCalled();
    expect(onTimeout).not.toHaveBeenCalled();
    expect(frames.pendingCount()).toBe(0);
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
    frames.flushFrames(4);

    expect(focus).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onTimeout).not.toHaveBeenCalled();
    expect(frames.pendingCount()).toBe(0);
  });
});
