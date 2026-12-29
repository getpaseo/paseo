import { describe, expect, it, vi } from "vitest";

import {
  applyMacWindowControlsUpdate,
  buildStandardContextMenuItems,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  getMainWindowChromeOptions,
  getWindowBackgroundColor,
  readBadgeCount,
  readWindowChromeUpdate,
  readWindowTheme,
  resolveWindowBounds,
} from "./window-manager";

function hasOpenLinkAction(items: ReturnType<typeof buildStandardContextMenuItems>): boolean {
  return items.some((item) => item.label?.startsWith("Open Link"));
}

describe("window-manager", () => {
  describe("readBadgeCount", () => {
    it("returns valid non-negative integers", () => {
      expect(readBadgeCount(0)).toBe(0);
      expect(readBadgeCount(3)).toBe(3);
    });

    it("falls back to zero for invalid payloads", () => {
      expect(readBadgeCount(undefined)).toBe(0);
      expect(readBadgeCount(null)).toBe(0);
      expect(readBadgeCount(Number.NaN)).toBe(0);
      expect(readBadgeCount(Number.POSITIVE_INFINITY)).toBe(0);
      expect(readBadgeCount(-1)).toBe(0);
      expect(readBadgeCount(1.5)).toBe(0);
      expect(readBadgeCount("2")).toBe(0);
      expect(readBadgeCount({ count: 2 })).toBe(0);
    });
  });

  describe("getWindowBackgroundColor", () => {
    it("uses pure black for dark and white for light", () => {
      expect(getWindowBackgroundColor("dark")).toBe("#000000");
      expect(getWindowBackgroundColor("light")).toBe("#ffffff");
    });
  });

  describe("readWindowTheme", () => {
    it("accepts supported title bar themes", () => {
      expect(readWindowTheme("light")).toBe("light");
      expect(readWindowTheme("dark")).toBe("dark");
    });

    it("rejects invalid title bar themes", () => {
      expect(readWindowTheme(undefined)).toBeNull();
      expect(readWindowTheme("auto")).toBeNull();
      expect(readWindowTheme("system")).toBeNull();
    });
  });

  describe("readWindowChromeUpdate", () => {
    it("accepts partial runtime overlay updates", () => {
      expect(
        readWindowChromeUpdate({
          backgroundColor: "#181B1A",
          appearance: "system",
          darkBackgroundColor: "#181B1A",
          lightBackgroundColor: "#FFFFFF",
          trafficLightOffsetY: -5,
        }),
      ).toEqual({
        backgroundColor: "#181B1A",
        appearance: "system",
        darkBackgroundColor: "#181B1A",
        lightBackgroundColor: "#FFFFFF",
        trafficLightOffsetY: -5,
      });
    });

    it("accepts appearance-only updates and ignores unknown appearance values", () => {
      expect(readWindowChromeUpdate({ appearance: "light" })).toEqual({
        appearance: "light",
      });
      expect(readWindowChromeUpdate({ appearance: "sepia" })).toBeNull();
      expect(
        readWindowChromeUpdate({
          backgroundColor: "#1f1f1e",
          appearance: "sepia",
        }),
      ).toEqual({
        backgroundColor: "#1f1f1e",
      });
    });

    it("rejects empty and invalid payloads", () => {
      expect(readWindowChromeUpdate(undefined)).toBeNull();
      expect(readWindowChromeUpdate({})).toBeNull();
      expect(readWindowChromeUpdate({ backgroundColor: 12 })).toBeNull();
      expect(readWindowChromeUpdate({ trafficLightOffsetY: -11 })).toBeNull();
    });

    it("preserves fractional traffic-light offsets", () => {
      expect(readWindowChromeUpdate({ trafficLightOffsetY: 1.5 })).toEqual({
        trafficLightOffsetY: 1.5,
      });
    });
  });

  describe("applyMacWindowControlsUpdate", () => {
    it("uses the focus and normal traffic-light positions", () => {
      const setWindowButtonPosition = vi.fn();

      applyMacWindowControlsUpdate({
        win: { setWindowButtonPosition },
        update: { trafficLightOffsetY: -5 },
      });
      applyMacWindowControlsUpdate({
        win: { setWindowButtonPosition },
        update: { trafficLightOffsetY: 0.5 },
      });

      expect(setWindowButtonPosition).toHaveBeenNthCalledWith(1, { x: 16, y: 9 });
      expect(setWindowButtonPosition).toHaveBeenNthCalledWith(2, { x: 16, y: 14.5 });
    });
  });

  describe("getMainWindowChromeOptions", () => {
    it("uses renderer-painted controls on windows", () => {
      expect(
        getMainWindowChromeOptions({
          mode: "custom-windows",
        }),
      ).toEqual({
        frame: false,
        autoHideMenuBar: true,
      });
    });

    it("uses renderer-painted controls on linux", () => {
      expect(
        getMainWindowChromeOptions({
          mode: "custom-linux",
        }),
      ).toEqual({
        frame: false,
        autoHideMenuBar: true,
      });
    });

    it("keeps the mac traffic-light path separate", () => {
      expect(
        getMainWindowChromeOptions({
          mode: "native-mac",
        }),
      ).toEqual({
        titleBarStyle: "hidden",
        titleBarOverlay: true,
        trafficLightPosition: { x: 16, y: 14 },
      });
    });
  });

  describe("resolveWindowBounds", () => {
    it("falls back to the default size when no state is saved", () => {
      expect(resolveWindowBounds(null)).toEqual({
        width: DEFAULT_WINDOW_WIDTH,
        height: DEFAULT_WINDOW_HEIGHT,
      });
    });

    it("restores the full size and position", () => {
      expect(
        resolveWindowBounds({ x: 120, y: 80, width: 1024, height: 720, isMaximized: false }),
      ).toEqual({ width: 1024, height: 720, x: 120, y: 80 });
    });

    it("omits the position when only the size was persisted", () => {
      expect(resolveWindowBounds({ width: 1024, height: 720, isMaximized: true })).toEqual({
        width: 1024,
        height: 720,
      });
    });
  });

  describe("buildStandardContextMenuItems", () => {
    const fakeContents = {} as never;
    const baseParams = {
      misspelledWord: "",
      dictionarySuggestions: [],
      linkURL: "",
      hasImageContents: false,
      srcURL: "",
      x: 0,
      y: 0,
      isEditable: false,
      selectionText: "",
      editFlags: { canCut: false },
    } as never;

    it("routes web, custom-scheme, and internal paseo:// links through onOpenLink in main window", () => {
      const opened: string[] = [];
      const onOpenLink = (url: string) => opened.push(url);

      const webItems = buildStandardContextMenuItems(
        fakeContents,
        { ...(baseParams as object), linkURL: "https://example.com" } as never,
        { onOpenLink },
      );
      expect(webItems[0]?.label).toBe("Open Link in Browser");
      (webItems[0]?.click as (() => void) | undefined)?.();

      const customItems = buildStandardContextMenuItems(
        fakeContents,
        { ...(baseParams as object), linkURL: "vscode://file/a.ts" } as never,
        { onOpenLink },
      );
      expect(customItems[0]?.label).toBe("Open Link in External App");
      (customItems[0]?.click as (() => void) | undefined)?.();

      const internalItems = buildStandardContextMenuItems(
        fakeContents,
        { ...(baseParams as object), linkURL: "paseo://h/s1/agent/a1" } as never,
        { onOpenLink },
      );
      expect(internalItems[0]?.label).toBe("Open Link in Paseo");
      (internalItems[0]?.click as (() => void) | undefined)?.();

      expect(opened).toEqual([
        "https://example.com/",
        "vscode://file/a.ts",
        "paseo://h/s1/agent/a1",
      ]);
    });

    it("omits link actions for blocked schemes and restricts httpOnlyLinks to HTTP(S)", () => {
      const onOpenLink = vi.fn();

      for (const linkURL of [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "ms-msdt:/id",
        "paseo://pair#offer=abc",
      ]) {
        const items = buildStandardContextMenuItems(
          fakeContents,
          { ...(baseParams as object), linkURL } as never,
          { onOpenLink },
        );
        expect(hasOpenLinkAction(items)).toBe(false);
      }

      const webviewCustom = buildStandardContextMenuItems(
        fakeContents,
        { ...(baseParams as object), linkURL: "vscode://file/a.ts" } as never,
        { onOpenLink, httpOnlyLinks: true },
      );
      expect(hasOpenLinkAction(webviewCustom)).toBe(false);

      const webviewInternal = buildStandardContextMenuItems(
        fakeContents,
        { ...(baseParams as object), linkURL: "paseo://h/s1/agent/a1" } as never,
        { onOpenLink, httpOnlyLinks: true },
      );
      expect(hasOpenLinkAction(webviewInternal)).toBe(false);
    });
  });
});
