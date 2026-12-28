import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installAnimationFrameDriver,
  type AnimationFrameDriver,
} from "@/test-utils/animation-frame-driver";

const keyboardState = vi.hoisted(() => ({ hasSoftwareKeyboard: false }));

vi.mock("@/constants/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/platform")>();
  return {
    ...actual,
    isNative: true,
    isWeb: false,
  };
});

vi.mock("@/keyboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/keyboard")>();
  return {
    ...actual,
    get hasSoftwareKeyboard() {
      return keyboardState.hasSoftwareKeyboard;
    },
  };
});

import {
  focusComposerInput,
  focusMessageInputWithPlatformStrategy,
  takeMessageInputFocus,
} from "./focus";

describe("composer focus helpers (non-web)", () => {
  let frames: AnimationFrameDriver;

  beforeEach(() => {
    keyboardState.hasSoftwareKeyboard = false;
    frames = installAnimationFrameDriver();
  });

  afterEach(() => {
    frames.restore();
  });

  function createDelayedFocusableInput(settlesOnAttempt = 2) {
    let focused = false;
    let attempts = 0;
    const focus = vi.fn(() => {
      attempts += 1;
      if (attempts >= settlesOnAttempt) focused = true;
    });
    return { focus, isFocused: () => focused };
  }

  describe("focusMessageInputWithPlatformStrategy", () => {
    it("retries until focus settles on non-web platforms without a software keyboard", () => {
      const input = createDelayedFocusableInput();

      focusMessageInputWithPlatformStrategy({ current: input });

      expect(input.focus).toHaveBeenCalledTimes(1);
      frames.flushUntilIdle();
      expect(input.focus).toHaveBeenCalledTimes(2);
      expect(frames.pendingCount()).toBe(0);
    });

    it("calls focus once without retrying when a software keyboard is present", () => {
      keyboardState.hasSoftwareKeyboard = true;
      const focus = vi.fn();

      focusMessageInputWithPlatformStrategy({
        current: { focus, isFocused: () => false },
      });

      expect(focus).toHaveBeenCalledTimes(1);
      expect(frames.pendingCount()).toBe(0);
    });
  });

  describe("takeMessageInputFocus", () => {
    it("waits for asynchronous focus settlement on non-web platforms without a software keyboard", async () => {
      const input = createDelayedFocusableInput();

      const pending = takeMessageInputFocus({
        place: input.focus,
        isFocused: input.isFocused,
      });

      expect(input.focus).toHaveBeenCalledTimes(1);
      frames.flushUntilIdle();

      await expect(pending).resolves.toBeUndefined();
      expect(input.focus).toHaveBeenCalledTimes(2);
    });

    it("rejects immediately without retrying when a software keyboard input refuses focus", async () => {
      keyboardState.hasSoftwareKeyboard = true;
      const place = vi.fn();

      await expect(
        takeMessageInputFocus({
          place,
          isFocused: () => false,
        }),
      ).rejects.toThrow("The composer input could not take focus.");

      expect(place).toHaveBeenCalledTimes(1);
      expect(frames.pendingCount()).toBe(0);
    });
  });

  describe("focusComposerInput", () => {
    it("focuses with retries on platforms without a software keyboard", () => {
      const input = createDelayedFocusableInput();

      focusComposerInput({ current: input });

      expect(input.focus).toHaveBeenCalledTimes(1);
      frames.flushUntilIdle();
      expect(input.focus).toHaveBeenCalledTimes(2);
      expect(frames.pendingCount()).toBe(0);
    });

    it("skips focusing when a software keyboard is present", () => {
      keyboardState.hasSoftwareKeyboard = true;
      const focus = vi.fn();

      focusComposerInput({ current: { focus, isFocused: () => false } });

      expect(focus).not.toHaveBeenCalled();
      expect(frames.pendingCount()).toBe(0);
    });
  });
});
