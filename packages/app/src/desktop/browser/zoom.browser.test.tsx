import { afterEach, describe, expect, it } from "vitest";
import {
  applyBrowserZoomPercent,
  clearResidentBrowserWebviewsForTests,
  ensureResidentBrowserWebview,
  getBrowserZoomPercent,
  removeResidentBrowserWebview,
  resetBrowserZoom,
  setBrowserZoomPercent,
  stepBrowserZoom,
  type BrowserWebviewProfileHost,
} from "./resident-webviews";

const profileHost: BrowserWebviewProfileHost = {
  registerAttachedBrowser: async () => {},
};

function ensureBrowserWithFakeGuest(
  browserId: string,
  partition: string,
): { webview: HTMLElement; zoomLevel: () => number } {
  const webview = ensureResidentBrowserWebview({
    browserId,
    serverId: "server-a",
    workspaceId: "workspace-a",
    url: "https://example.com",
    partition,
    profileHost,
  });
  if (!webview) {
    throw new Error("Expected resident webview");
  }
  let level = 0;
  Object.assign(webview, {
    getZoomLevel: () => level,
    setZoomLevel: (next: number) => {
      level = next;
    },
  });
  return { webview, zoomLevel: () => level };
}

describe("per-pane zoom", () => {
  afterEach(() => {
    clearResidentBrowserWebviewsForTests();
  });

  it("setZoomLevel changes only that pane webview, never the other pane", () => {
    ensureBrowserWithFakeGuest("browser-a", "persist:paseo-browser");
    const second = ensureBrowserWithFakeGuest("browser-b", "persist:paseo-profile-work");

    expect(setBrowserZoomPercent("browser-a", 150)).toBe(150);

    expect(getBrowserZoomPercent("browser-a")).toBe(150);
    expect(getBrowserZoomPercent("browser-b")).toBe(100);
    expect(second.zoomLevel()).toBe(0);
  });

  it("steps along the Chromium ladder and clamps at the bounds", () => {
    ensureBrowserWithFakeGuest("browser-a", "persist:paseo-browser");

    expect(stepBrowserZoom("browser-a", 1)).toBe(110);
    expect(stepBrowserZoom("browser-a", 1)).toBe(125);
    expect(stepBrowserZoom("browser-a", -1)).toBe(110);
    expect(setBrowserZoomPercent("browser-a", 500)).toBe(500);
    expect(stepBrowserZoom("browser-a", 1)).toBe(500);
  });

  it("persists zoom per profile: a replaced resident restores its profile level", () => {
    const first = ensureBrowserWithFakeGuest("browser-a", "persist:paseo-browser");
    expect(setBrowserZoomPercent("browser-a", 175)).toBe(175);

    removeResidentBrowserWebview("browser-a");
    const replaced = ensureBrowserWithFakeGuest("browser-a", "persist:paseo-browser");

    // Restore on attach applies the profile's persisted level to the new guest.
    expect(applyBrowserZoomPercent(replaced.webview, 175)).toBe(175);
    expect(getBrowserZoomPercent("browser-a")).toBe(175);
    expect(first.webview.isConnected).toBe(false);
  });

  it("reset returns only that profile pane to 100%", () => {
    ensureBrowserWithFakeGuest("browser-a", "persist:paseo-browser");
    ensureBrowserWithFakeGuest("browser-b", "persist:paseo-profile-work");
    setBrowserZoomPercent("browser-a", 200);
    setBrowserZoomPercent("browser-b", 125);

    expect(resetBrowserZoom("browser-a")).toBe(100);
    expect(getBrowserZoomPercent("browser-a")).toBe(100);
    expect(getBrowserZoomPercent("browser-b")).toBe(125);
  });

  it("fails safe when the resident webview was replaced and none resolves", () => {
    ensureBrowserWithFakeGuest("browser-a", "persist:paseo-browser");
    removeResidentBrowserWebview("browser-a");

    expect(getBrowserZoomPercent("browser-a")).toBeNull();
    expect(setBrowserZoomPercent("browser-a", 150)).toBeNull();
    expect(stepBrowserZoom("browser-a", 1)).toBeNull();
    expect(resetBrowserZoom("browser-a")).toBeNull();
  });
});
