import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { holdCalls, redirects } = vi.hoisted(() => ({
  holdCalls: [] as boolean[],
  redirects: [] as unknown[],
}));

vi.mock("expo-router", () => ({
  Redirect: ({ href }: { href: unknown }) => {
    redirects.push(href);
    return React.createElement("div", {
      "data-testid": "redirect-marker",
      "data-href": String(href),
    });
  },
}));

vi.mock("@/native-splash", () => ({
  useNativeSplashHold: (active: boolean) => {
    holdCalls.push(active);
  },
}));

vi.mock("./startup-splash-screen", () => ({
  StartupSplashScreen: () => React.createElement("div", { "data-testid": "startup-splash" }),
}));

import { StartupRouteSurface, StartupSplashContinuityProvider } from "./startup-redirect-surface";

let root: Root | null = null;

beforeEach(() => {
  holdCalls.length = 0;
  redirects.length = 0;
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Node", dom.window.Node);
  vi.stubGlobal("navigator", dom.window.navigator);

  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

describe("StartupRouteSurface", () => {
  it("skips mounting StartupSplashScreen across both root and host redirects on a fast render-1 redirect", () => {
    act(() => {
      root?.render(
        <StartupSplashContinuityProvider>
          <StartupRouteSurface key="root-index" redirectHref="/h/srv_1" />
        </StartupSplashContinuityProvider>,
      );
    });

    expect(document.querySelector('[data-testid="startup-splash"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="redirect-marker"]')?.getAttribute("data-href"),
    ).toBe("/h/srv_1");
    expect(holdCalls).toContain(true);

    // Host index mounts next with an immediate workspace redirect and also skips the splash.
    act(() => {
      root?.render(
        <StartupSplashContinuityProvider>
          <StartupRouteSurface key="host-index" redirectHref="/h/srv_1/workspace/ws_1" />
        </StartupSplashContinuityProvider>,
      );
    });

    expect(document.querySelector('[data-testid="startup-splash"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="redirect-marker"]')?.getAttribute("data-href"),
    ).toBe("/h/srv_1/workspace/ws_1");
  });

  it("keeps the same StartupSplashScreen instance mounted across redirect and preserves splash across the host-index hop", () => {
    act(() => {
      root?.render(
        <StartupSplashContinuityProvider>
          <StartupRouteSurface key="root-index" redirectHref={null} />
        </StartupSplashContinuityProvider>,
      );
    });
    const firstSplash = document.querySelector('[data-testid="startup-splash"]');
    expect(firstSplash).not.toBeNull();
    expect(document.querySelector('[data-testid="redirect-marker"]')).toBeNull();

    act(() => {
      root?.render(
        <StartupSplashContinuityProvider>
          <StartupRouteSurface key="root-index" redirectHref="/h/srv_1" />
        </StartupSplashContinuityProvider>,
      );
    });
    const splashDuringRootRedirect = document.querySelector('[data-testid="startup-splash"]');
    expect(splashDuringRootRedirect).toBe(firstSplash);
    expect(
      document.querySelector('[data-testid="redirect-marker"]')?.getAttribute("data-href"),
    ).toBe("/h/srv_1");

    // Unmount root index and mount host index with a non-null href: splash continuity persists.
    act(() => {
      root?.render(
        <StartupSplashContinuityProvider>
          <StartupRouteSurface key="host-index" redirectHref="/h/srv_1/workspace/ws_1" />
        </StartupSplashContinuityProvider>,
      );
    });
    expect(document.querySelector('[data-testid="startup-splash"]')).not.toBeNull();
    expect(
      document.querySelector('[data-testid="redirect-marker"]')?.getAttribute("data-href"),
    ).toBe("/h/srv_1/workspace/ws_1");
  });
});
