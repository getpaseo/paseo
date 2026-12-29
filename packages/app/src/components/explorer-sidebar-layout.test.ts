import { describe, expect, it } from "vitest";
import { resolveExplorerSidebarWidth } from "@/components/explorer-sidebar-layout";

describe("Explorer sidebar layout", () => {
  it("has no fixed maximum while preserving room for the workspace body", () => {
    expect(resolveExplorerSidebarWidth({ requestedWidth: 100, containerWidth: 1200 })).toBe(240);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 900, containerWidth: 1600 })).toBe(900);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 900, containerWidth: 1200 })).toBe(800);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 600, containerWidth: 750 })).toBe(350);
  });

  it.each([
    { containerWidth: 600, explorerWidth: 240, bodyWidth: 360 },
    { containerWidth: 639, explorerWidth: 240, bodyWidth: 399 },
    { containerWidth: 640, explorerWidth: 240, bodyWidth: 400 },
    { containerWidth: 720, explorerWidth: 320, bodyWidth: 400 },
  ])(
    "keeps the Explorer floor in a $containerWidth dp shell",
    ({ containerWidth, explorerWidth, bodyWidth }) => {
      expect(resolveExplorerSidebarWidth({ containerWidth })).toBe(explorerWidth);
      expect(containerWidth - explorerWidth).toBe(bodyWidth);
    },
  );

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
    // Caps at containerWidth - MIN_WORKSPACE_BODY_WIDTH on narrow windows
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 750, minWidth: 480 }),
    ).toBe(350);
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
  });
});
