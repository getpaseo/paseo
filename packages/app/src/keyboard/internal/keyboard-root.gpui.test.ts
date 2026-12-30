import { describe, expect, it } from "vitest";
import type { KeyActivationSuppression, TabNavigationSuppression } from "./sources/hardware.gpui";
import {
  bindKeyActivationSuppression,
  bindTabNavigationSuppression,
  syncWindowFocusRingColor,
} from "./keyboard-root.gpui";

describe("GPUI KeyboardRoot window sync", () => {
  it("acquires replacement Tab suppression before releasing the previous subscription and cleans up on unmount", () => {
    const events: string[] = [];
    const listeners = new Set<(next: TabNavigationSuppression) => void>();
    let nextId = 1;
    let unsubscribed = false;

    const fakeWindow = {
      suppressTabNavigation(options: TabNavigationSuppression) {
        const id = nextId++;
        events.push(`acquire:${id}:${options.tab ? "T" : "-"}${options.shiftTab ? "S" : "-"}`);
        return {
          remove() {
            events.push(`remove:${id}`);
          },
        };
      },
    };

    const emit = (next: TabNavigationSuppression) => {
      for (const listener of listeners) listener(next);
    };

    const cleanup = bindTabNavigationSuppression(fakeWindow, (listener) => {
      listeners.add(listener);
      listener({ tab: false, shiftTab: false });
      return () => {
        unsubscribed = true;
        listeners.delete(listener);
      };
    });

    // Initial unsuppressed state creates no subscription.
    expect(events).toEqual([]);

    emit({ tab: true, shiftTab: false });
    expect(events).toEqual(["acquire:1:T-"]);

    // Transition acquires the new subscription before removing the old one so
    // the runtime's ref-count for Tab never dips to zero mid-transition.
    emit({ tab: true, shiftTab: true });
    expect(events).toEqual(["acquire:1:T-", "acquire:2:TS", "remove:1"]);

    // Returning to unsuppressed removes the active subscription without acquiring another.
    emit({ tab: false, shiftTab: false });
    expect(events).toEqual(["acquire:1:T-", "acquire:2:TS", "remove:1", "remove:2"]);

    // Re-acquiring and unmounting removes the active subscription and unsubscribes.
    emit({ tab: false, shiftTab: true });
    cleanup();
    expect(unsubscribed).toBe(true);
    expect(events).toEqual([
      "acquire:1:T-",
      "acquire:2:TS",
      "remove:1",
      "remove:2",
      "acquire:3:-S",
      "remove:3",
    ]);
  });

  it("forwards initial and updated ring colors and tolerates teardown rejections", async () => {
    const calls: Array<string | null> = [];
    const fakeWindow = {
      async setFocusRingColor(color: string | null) {
        calls.push(color);
        if (color === "#boom") {
          throw new Error("window closed");
        }
      },
    };

    await syncWindowFocusRingColor(fakeWindow, "#20744A");
    await syncWindowFocusRingColor(fakeWindow, "#3b6fcf");
    await syncWindowFocusRingColor(fakeWindow, null);
    await expect(syncWindowFocusRingColor(fakeWindow, "#boom")).resolves.toBeUndefined();

    expect(calls).toEqual(["#20744A", "#3b6fcf", null, "#boom"]);
  });

  it("acquires replacement Enter/Space activation suppression before releasing the previous subscription and cleans up on unmount", () => {
    const events: string[] = [];
    const listeners = new Set<(next: KeyActivationSuppression) => void>();
    let nextId = 1;
    let unsubscribed = false;

    const fakeWindow = {
      suppressKeyActivation(options: KeyActivationSuppression) {
        const id = nextId++;
        events.push(`acquire:${id}:${options.enter ? "E" : "-"}${options.space ? "P" : "-"}`);
        return {
          remove() {
            events.push(`remove:${id}`);
          },
        };
      },
    };

    const emit = (next: KeyActivationSuppression) => {
      for (const listener of listeners) listener(next);
    };

    const cleanup = bindKeyActivationSuppression(fakeWindow, (listener) => {
      listeners.add(listener);
      listener({ enter: false, space: false });
      return () => {
        unsubscribed = true;
        listeners.delete(listener);
      };
    });

    expect(events).toEqual([]);

    emit({ enter: true, space: false });
    expect(events).toEqual(["acquire:1:E-"]);

    emit({ enter: true, space: true });
    expect(events).toEqual(["acquire:1:E-", "acquire:2:EP", "remove:1"]);

    emit({ enter: false, space: false });
    expect(events).toEqual(["acquire:1:E-", "acquire:2:EP", "remove:1", "remove:2"]);

    emit({ enter: false, space: true });
    cleanup();
    expect(unsubscribed).toBe(true);
    expect(events).toEqual([
      "acquire:1:E-",
      "acquire:2:EP",
      "remove:1",
      "remove:2",
      "acquire:3:-P",
      "remove:3",
    ]);
  });
});
