import { describe, expect, it } from "vitest";
import { usesHoverSafeZoneBridge as usesGpuiBridge } from "./use-hover-safe-zone.gpui";
import { usesHoverSafeZoneBridge as usesWebBridge } from "./use-hover-safe-zone.web";
import { usesHoverSafeZoneBridge as usesNativeBridge } from "./use-hover-safe-zone";

describe("use-hover-safe-zone seam", () => {
  it("enables the pointer-reactive gap bridge only on GPUI", () => {
    expect(usesGpuiBridge).toBe(true);
    expect(usesWebBridge).toBe(false);
    expect(usesNativeBridge).toBe(false);
  });
});
