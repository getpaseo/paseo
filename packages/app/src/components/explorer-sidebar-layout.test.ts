import { describe, expect, it } from "vitest";
import {
  resolveExplorerSidebarDockSizes,
  resolveExplorerSidebarWidth,
} from "@/components/explorer-sidebar-layout";

describe("Explorer sidebar layout", () => {
  it("keeps the sidebar width fixed when the workspace body changes size", () => {
    const narrow = resolveExplorerSidebarDockSizes({ requestedWidth: 320, containerWidth: 1200 });
    const wide = resolveExplorerSidebarDockSizes({ requestedWidth: 320, containerWidth: 1520 });

    expect(narrow[1] * 1200).toBeCloseTo(320);
    expect(wide[1] * 1520).toBeCloseTo(320);
  });

  it("has no fixed maximum while preserving room for the workspace body", () => {
    expect(resolveExplorerSidebarWidth({ requestedWidth: 100, containerWidth: 1200 })).toBe(240);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 900, containerWidth: 1600 })).toBe(900);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 900, containerWidth: 1200 })).toBe(840);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 600, containerWidth: 750 })).toBe(390);
  });

  it("applies panel minWidth as a non-destructive floor capped by workspace body minimum", () => {
    // Widens default 320px to 480px
    expect(resolveExplorerSidebarWidth({ containerWidth: 1200, minWidth: 480 })).toBe(480);
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 1200, minWidth: 480 }),
    ).toBe(480);
    // Preserves wider user-saved width
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 560, containerWidth: 1200, minWidth: 480 }),
    ).toBe(560);
    // Caps at containerWidth - 360 on narrow windows
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 750, minWidth: 480 }),
    ).toBe(390);
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 500, minWidth: 480 }),
    ).toBe(240);
    // Omitted or <= 240 leaves behavior identical
    expect(
      resolveExplorerSidebarWidth({
        requestedWidth: 320,
        containerWidth: 1200,
        minWidth: undefined,
      }),
    ).toBe(320);
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 1200, minWidth: 200 }),
    ).toBe(320);
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 100, containerWidth: 1200, minWidth: 240 }),
    ).toBe(240);
    // Dock sizes honor minWidth
    const dockSizes = resolveExplorerSidebarDockSizes({ containerWidth: 1200, minWidth: 480 });
    expect(dockSizes[1] * 1200).toBeCloseTo(480);
    expect(dockSizes[0] * 1200).toBeCloseTo(720);
  });
});
