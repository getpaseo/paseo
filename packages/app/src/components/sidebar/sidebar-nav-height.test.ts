import { describe, expect, it } from "vitest";
import {
  DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT,
  resolveSidebarNavMaxHeight,
} from "./sidebar-nav-height";

describe("resolveSidebarNavMaxHeight", () => {
  it("keeps the usual half-height cap on a tall sidebar", () => {
    expect(resolveSidebarNavMaxHeight(900)).toBeNull();
    expect(resolveSidebarNavMaxHeight(DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT * 2)).toBeNull();
  });

  it("shrinks the nav block so the first workspace row keeps its room on a short sidebar", () => {
    expect(resolveSidebarNavMaxHeight(480)).toBe(480 - DESKTOP_SIDEBAR_NON_NAV_MIN_HEIGHT);
  });

  it("never shrinks the nav block below a tenth of the sidebar", () => {
    expect(resolveSidebarNavMaxHeight(300)).toBe(30);
    expect(resolveSidebarNavMaxHeight(100)).toBe(10);
  });

  it("ignores a height that has not been measured", () => {
    expect(resolveSidebarNavMaxHeight(0)).toBeNull();
    expect(resolveSidebarNavMaxHeight(Number.NaN)).toBeNull();
    expect(resolveSidebarNavMaxHeight(-5)).toBeNull();
  });

  it("returns the nav room when the window grows again", () => {
    expect(resolveSidebarNavMaxHeight(480)).not.toBeNull();
    expect(resolveSidebarNavMaxHeight(800)).toBeNull();
  });
});
