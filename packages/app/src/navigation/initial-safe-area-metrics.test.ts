import { describe, expect, it } from "vitest";
import { resolveInitialNativeSafeAreaMetrics } from "./initial-safe-area-metrics.native";
import { getInitialSafeAreaMetrics as getWebInitialSafeAreaMetrics } from "./initial-safe-area-metrics.web";

describe("initial safe-area metrics", () => {
  it("preserves real hardware native initialWindowMetrics when provided", () => {
    const notchedPhone = {
      insets: { top: 59, right: 0, bottom: 34, left: 0 },
      frame: { x: 0, y: 0, width: 393, height: 852 },
    };

    expect(resolveInitialNativeSafeAreaMetrics(notchedPhone)).toEqual(notchedPhone);
  });

  it("returns undefined instead of hardcoding zero insets when native initialWindowMetrics is null", () => {
    expect(resolveInitialNativeSafeAreaMetrics(null)).toBeUndefined();
    expect(resolveInitialNativeSafeAreaMetrics(undefined)).toBeUndefined();
  });

  it("supplies synchronous web initial metrics using window dimensions when available", () => {
    const previousWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      value: { innerWidth: 1440, innerHeight: 900 },
      configurable: true,
      writable: true,
    });
    try {
      expect(getWebInitialSafeAreaMetrics()).toEqual({
        frame: { x: 0, y: 0, width: 1440, height: 900 },
        insets: { top: 0, left: 0, right: 0, bottom: 0 },
      });
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: previousWindow,
        configurable: true,
        writable: true,
      });
    }
  });
});
