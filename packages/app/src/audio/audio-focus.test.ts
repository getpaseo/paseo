import { describe, expect, it, vi } from "vitest";
import { createAudioFocusCoordinator } from "./audio-focus";

describe("audio focus coordinator", () => {
  it("suspends built-in voice before a plugin capture claims focus", async () => {
    const focus = createAudioFocusCoordinator();
    const suspendVoice = vi.fn().mockResolvedValue(undefined);
    focus.registerVoiceSuspend(suspendVoice);
    await focus.claimVoice();
    expect(focus.hasVoiceFocus()).toBe(true);

    const release = await focus.claimPluginCapture(
      "plugin-1",
      vi.fn().mockResolvedValue(undefined),
    );

    expect(suspendVoice).toHaveBeenCalledTimes(1);
    expect(focus.hasPluginCapture()).toBe(true);
    release();
    expect(focus.hasPluginCapture()).toBe(false);
  });

  it("suspends a plugin capture before built-in voice claims focus", async () => {
    const focus = createAudioFocusCoordinator();
    const suspendPlugin = vi.fn().mockResolvedValue(undefined);
    await focus.claimPluginCapture("plugin-1", suspendPlugin);

    const releaseVoice = await focus.claimVoice();

    expect(suspendPlugin).toHaveBeenCalledTimes(1);
    expect(focus.hasPluginCapture()).toBe(false);
    expect(focus.hasVoiceFocus()).toBe(true);
    releaseVoice();
    expect(focus.hasVoiceFocus()).toBe(false);
  });

  it("does not suspend anything when the other holder is absent", async () => {
    const focus = createAudioFocusCoordinator();
    const suspendVoice = vi.fn().mockResolvedValue(undefined);
    focus.registerVoiceSuspend(suspendVoice);
    const release = await focus.claimPluginCapture("plugin-1", vi.fn());
    expect(suspendVoice).not.toHaveBeenCalled();
    release();
  });
});
