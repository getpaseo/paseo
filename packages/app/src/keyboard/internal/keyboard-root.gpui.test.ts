import { describe, expect, it } from "vitest";
import type { KeyActivationSuppression, TabNavigationSuppression } from "./sources/hardware.gpui";
import {
  bindKeyActivationSuppression,
  bindTabNavigationSuppression,
  syncWindowFocusRingColor,
} from "./keyboard-root.gpui";

interface SuppressionCase<T> {
  label: string;
  idle: T;
  first: T;
  both: T;
  second: T;
  format: (value: T) => string;
  bind: (
    subscribe: (listener: (next: T) => void) => () => void,
    acquire: (next: T) => { remove(): void },
  ) => () => void;
}

const suppressionCases: Array<
  SuppressionCase<TabNavigationSuppression | KeyActivationSuppression>
> = [
  {
    label: "Tab / Shift+Tab",
    idle: { tab: false, shiftTab: false },
    first: { tab: true, shiftTab: false },
    both: { tab: true, shiftTab: true },
    second: { tab: false, shiftTab: true },
    format: (next) => {
      const value = next as TabNavigationSuppression;
      return `${value.tab ? "T" : "-"}${value.shiftTab ? "S" : "-"}`;
    },
    bind: (subscribe, acquire) =>
      bindTabNavigationSuppression(
        { suppressTabNavigation: acquire },
        subscribe as (listener: (next: TabNavigationSuppression) => void) => () => void,
      ),
  },
  {
    label: "Enter / Space activation",
    idle: { enter: false, space: false },
    first: { enter: true, space: false },
    both: { enter: true, space: true },
    second: { enter: false, space: true },
    format: (next) => {
      const value = next as KeyActivationSuppression;
      return `${value.enter ? "E" : "-"}${value.space ? "P" : "-"}`;
    },
    bind: (subscribe, acquire) =>
      bindKeyActivationSuppression(
        { suppressKeyActivation: acquire },
        subscribe as (listener: (next: KeyActivationSuppression) => void) => () => void,
      ),
  },
];

describe("GPUI KeyboardRoot window sync", () => {
  it.each(suppressionCases)(
    "acquires replacement $label suppression before releasing the previous subscription and cleans up on unmount",
    ({ idle, first, both, second, format, bind }) => {
      const events: string[] = [];
      const listeners = new Set<(next: typeof idle) => void>();
      let nextId = 1;
      let unsubscribed = false;

      const emit = (next: typeof idle) => {
        for (const listener of listeners) listener(next);
      };

      const cleanup = bind(
        (listener) => {
          listeners.add(listener);
          listener(idle);
          return () => {
            unsubscribed = true;
            listeners.delete(listener);
          };
        },
        (options) => {
          const id = nextId++;
          events.push(`acquire:${id}:${format(options)}`);
          return {
            remove() {
              events.push(`remove:${id}`);
            },
          };
        },
      );

      // Initial unsuppressed state creates no subscription.
      expect(events).toEqual([]);

      emit(first);
      expect(events).toEqual([`acquire:1:${format(first)}`]);

      // Transition acquires the new subscription before removing the old one so
      // the runtime's ref-count never dips to zero mid-transition.
      emit(both);
      expect(events).toEqual([
        `acquire:1:${format(first)}`,
        `acquire:2:${format(both)}`,
        "remove:1",
      ]);

      // Returning to unsuppressed removes the active subscription without acquiring another.
      emit(idle);
      expect(events).toEqual([
        `acquire:1:${format(first)}`,
        `acquire:2:${format(both)}`,
        "remove:1",
        "remove:2",
      ]);

      // Re-acquiring and unmounting removes the active subscription and unsubscribes.
      emit(second);
      cleanup();
      expect(unsubscribed).toBe(true);
      expect(events).toEqual([
        `acquire:1:${format(first)}`,
        `acquire:2:${format(both)}`,
        "remove:1",
        "remove:2",
        `acquire:3:${format(second)}`,
        "remove:3",
      ]);
    },
  );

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
});
