import { describe, expect, it } from "vitest";
import {
  clampSidebarNavShare,
  DEFAULT_SIDEBAR_NAV_SHARE,
  DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT,
  effectiveSidebarNavShare,
  MAX_SIDEBAR_NAV_SHARE,
  MIN_SIDEBAR_NAV_SHARE,
  parseSidebarNavShare,
} from "./share";

describe("sidebar nav share", () => {
  it("defaults to the 50% cap the nav block always had", () => {
    expect(DEFAULT_SIDEBAR_NAV_SHARE).toBe(0.5);
    expect(DEFAULT_SIDEBAR_NAV_SHARE).toBe(MAX_SIDEBAR_NAV_SHARE);
  });

  it("clamps into the allowed range", () => {
    expect(clampSidebarNavShare(0.3)).toBe(0.3);
    expect(clampSidebarNavShare(0)).toBe(MIN_SIDEBAR_NAV_SHARE);
    expect(clampSidebarNavShare(0.9)).toBe(MAX_SIDEBAR_NAV_SHARE);
  });

  it("falls back to the default for stored values that are not finite numbers", () => {
    for (const value of ["0.2", null, undefined, NaN, Infinity, {}, []]) {
      expect(parseSidebarNavShare(value)).toBe(DEFAULT_SIDEBAR_NAV_SHARE);
    }
  });

  it("clamps stored numbers instead of discarding them", () => {
    expect(parseSidebarNavShare(0.25)).toBe(0.25);
    expect(parseSidebarNavShare(-3)).toBe(MIN_SIDEBAR_NAV_SHARE);
    expect(parseSidebarNavShare(7)).toBe(MAX_SIDEBAR_NAV_SHARE);
  });

  it("caps effective nav share on short desktop viewports without affecting taller windows", () => {
    // Unmeasured container keeps the clamped requested share.
    expect(effectiveSidebarNavShare(0.5, 0)).toBe(0.5);
    expect(effectiveSidebarNavShare(0.5, Number.NaN)).toBe(0.5);

    // 480px short desktop viewport trims nav below 50% so the sticky filter bar + first row fit.
    const shortShare = effectiveSidebarNavShare(0.5, 480);
    expect(shortShare).toBeCloseTo((480 - DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT) / 480, 6);
    expect(shortShare).toBeLessThan(0.5);
    // A user-dragged smaller share still wins on short viewports.
    expect(effectiveSidebarNavShare(0.25, 480)).toBe(0.25);

    // 560px+ viewports preserve the full 50% default cap untouched.
    expect(effectiveSidebarNavShare(0.5, 560)).toBe(0.5);
    expect(effectiveSidebarNavShare(0.5, 900)).toBe(0.5);

    // Extremely short containers floor safely at MIN_SIDEBAR_NAV_SHARE.
    expect(effectiveSidebarNavShare(0.5, 200)).toBe(MIN_SIDEBAR_NAV_SHARE);
  });
});
