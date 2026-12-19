import { describe, expect, it } from "vitest";
import { shouldRenderDesktopPaneFallback } from "@/constants/layout";

describe("shouldRenderDesktopPaneFallback", () => {
  it("renders the single-pane layout in a wide window with no split container", () => {
    expect(shouldRenderDesktopPaneFallback({ isCompact: false, supportsPaneSplits: false })).toBe(
      true,
    );
  });

  it("leaves the pane to the split container where panes can split", () => {
    expect(shouldRenderDesktopPaneFallback({ isCompact: false, supportsPaneSplits: true })).toBe(
      false,
    );
  });

  it("keeps the compact layout for narrow windows", () => {
    expect(shouldRenderDesktopPaneFallback({ isCompact: true, supportsPaneSplits: false })).toBe(
      false,
    );
    expect(shouldRenderDesktopPaneFallback({ isCompact: true, supportsPaneSplits: true })).toBe(
      false,
    );
  });
});
