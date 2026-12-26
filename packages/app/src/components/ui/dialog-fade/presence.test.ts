import { describe, expect, it, vi } from "vitest";
import { createDialogPresence, DIALOG_FADE_MS, type PresenceClock } from "./presence";

/** A clock that only moves when the test says so. */
class ManualClock implements PresenceClock {
  private now = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { at: number; run: () => void }>();

  setTimeout(run: () => void, ms: number): unknown {
    const handle = this.nextHandle++;
    this.timers.set(handle, { at: this.now + ms, run });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    this.now += ms;
    for (const [handle, timer] of this.timers) {
      if (timer.at > this.now) continue;
      this.timers.delete(handle);
      timer.run();
    }
  }
}

function setup() {
  const clock = new ManualClock();
  const onFadedOut = vi.fn();
  const presence = createDialogPresence({ clock, onFadedOut });
  return { clock, onFadedOut, presence };
}

describe("dialog presence", () => {
  it("holds the dialog while it fades out, then lets go and reports once", () => {
    const { clock, onFadedOut, presence } = setup();
    presence.sync({ visible: true, enabled: true });
    expect(presence.isHeld()).toBe(true);

    presence.sync({ visible: false, enabled: true });
    clock.advance(DIALOG_FADE_MS - 1);
    expect(presence.isHeld()).toBe(true);
    expect(onFadedOut).not.toHaveBeenCalled();

    clock.advance(1);
    expect(presence.isHeld()).toBe(false);
    expect(onFadedOut).toHaveBeenCalledTimes(1);
  });

  it("reopening mid-fade keeps the dialog and the first close's deadline never reports it gone", () => {
    const { clock, onFadedOut, presence } = setup();
    presence.sync({ visible: true, enabled: true });

    presence.sync({ visible: false, enabled: true });
    clock.advance(DIALOG_FADE_MS / 2);
    presence.sync({ visible: true, enabled: true });
    clock.advance(DIALOG_FADE_MS * 2);

    expect(presence.isHeld()).toBe(true);
    expect(onFadedOut).not.toHaveBeenCalled();

    // The next close fades out again from the start.
    presence.sync({ visible: false, enabled: true });
    clock.advance(DIALOG_FADE_MS);
    expect(presence.isHeld()).toBe(false);
    expect(onFadedOut).toHaveBeenCalledTimes(1);
  });

  it("repeated closes do not restart the fade", () => {
    const { clock, onFadedOut, presence } = setup();
    presence.sync({ visible: true, enabled: true });

    presence.sync({ visible: false, enabled: true });
    clock.advance(DIALOG_FADE_MS / 2);
    presence.sync({ visible: false, enabled: true });
    clock.advance(DIALOG_FADE_MS / 2);

    expect(onFadedOut).toHaveBeenCalledTimes(1);
  });

  it("holds nothing for a presentation that animates itself", () => {
    const { clock, onFadedOut, presence } = setup();
    presence.sync({ visible: true, enabled: false });
    expect(presence.isHeld()).toBe(false);

    presence.sync({ visible: false, enabled: false });
    clock.advance(DIALOG_FADE_MS * 2);

    expect(presence.isHeld()).toBe(false);
    expect(onFadedOut).not.toHaveBeenCalled();
  });

  it("does not report a dismissal for a dialog that turns into a self-animated presentation while open", () => {
    const { clock, onFadedOut, presence } = setup();
    presence.sync({ visible: true, enabled: true });

    // The window narrows: the same open dialog is now a compact sheet that animates itself.
    presence.sync({ visible: true, enabled: false });
    presence.sync({ visible: false, enabled: false });
    clock.advance(DIALOG_FADE_MS * 2);

    expect(presence.isHeld()).toBe(false);
    expect(onFadedOut).not.toHaveBeenCalled();
  });

  it("finishes at once when the dialog turns into a self-animated presentation mid-fade", () => {
    const { clock, onFadedOut, presence } = setup();
    presence.sync({ visible: true, enabled: true });

    presence.sync({ visible: false, enabled: true });
    clock.advance(DIALOG_FADE_MS / 2);
    presence.sync({ visible: false, enabled: false });

    expect(presence.isHeld()).toBe(false);
    expect(onFadedOut).toHaveBeenCalledTimes(1);

    // The original deadline passes without a second report.
    clock.advance(DIALOG_FADE_MS * 2);
    expect(onFadedOut).toHaveBeenCalledTimes(1);
  });

  it("reports nothing after the owner is torn down mid-fade", () => {
    const { clock, onFadedOut, presence } = setup();
    presence.sync({ visible: true, enabled: true });

    presence.sync({ visible: false, enabled: true });
    clock.advance(DIALOG_FADE_MS / 2);
    presence.dispose();
    clock.advance(DIALOG_FADE_MS * 2);

    expect(onFadedOut).not.toHaveBeenCalled();
  });
});
