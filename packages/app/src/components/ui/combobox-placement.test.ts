import { describe, expect, it } from "vitest";
import {
  resolveDesktopFloatingPlacement,
  resolveIsDesktopAboveSearch,
  shouldUseMeasuredTopStart,
} from "./combobox-frame-style";

describe("combobox desktop placement", () => {
  it("enables above-search when usesDesktopComboboxPlacement is true (web and GPUI)", () => {
    expect(
      resolveIsDesktopAboveSearch({
        isMobile: false,
        usesDesktopComboboxPlacement: true,
        effectiveOptionsPosition: "above-search",
      }),
    ).toBe(true);

    expect(
      resolveIsDesktopAboveSearch({
        isMobile: false,
        usesDesktopComboboxPlacement: false,
        effectiveOptionsPosition: "above-search",
      }),
    ).toBe(false);

    expect(
      resolveIsDesktopAboveSearch({
        isMobile: true,
        usesDesktopComboboxPlacement: true,
        effectiveOptionsPosition: "above-search",
      }),
    ).toBe(false);
  });

  it("honors top-start floating placement and measured anchoring on desktop placement targets", () => {
    expect(
      resolveDesktopFloatingPlacement({
        usesDesktopComboboxPlacement: true,
        desktopPlacement: "top-start",
      }),
    ).toBe("top-start");

    expect(
      resolveDesktopFloatingPlacement({
        usesDesktopComboboxPlacement: false,
        desktopPlacement: "top-start",
      }),
    ).toBe("bottom-start");

    expect(
      shouldUseMeasuredTopStart({
        isDesktopAboveSearch: false,
        usesDesktopComboboxPlacement: true,
        isMobile: false,
        desktopPlacement: "top-start",
        referenceTop: 720,
        referenceLeft: 120,
        desktopContentWidth: 260,
      }),
    ).toBe(true);

    expect(
      shouldUseMeasuredTopStart({
        isDesktopAboveSearch: false,
        usesDesktopComboboxPlacement: false,
        isMobile: false,
        desktopPlacement: "top-start",
        referenceTop: 720,
        referenceLeft: 120,
        desktopContentWidth: 260,
      }),
    ).toBe(false);
  });
});
