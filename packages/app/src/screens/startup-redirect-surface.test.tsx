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

import { StartupRouteSurface } from "./startup-redirect-surface";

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
  it("skips mounting StartupSplashScreen when startup redirects immediately on render 1", () => {
    act(() => {
      root?.render(<StartupRouteSurface redirectHref="/h/srv_1" />);
    });

    expect(document.querySelector('[data-testid="startup-splash"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="redirect-marker"]')?.getAttribute("data-href"),
    ).toBe("/h/srv_1");
    expect(holdCalls).toContain(true);
  });

  it("keeps StartupSplashScreen mounted across the redirect when startup waited in splash first", () => {
    act(() => {
      root?.render(<StartupRouteSurface redirectHref={null} />);
    });
    expect(document.querySelector('[data-testid="startup-splash"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="redirect-marker"]')).toBeNull();

    act(() => {
      root?.render(<StartupRouteSurface redirectHref="/h/srv_1" />);
    });
    expect(document.querySelector('[data-testid="startup-splash"]')).not.toBeNull();
    expect(
      document.querySelector('[data-testid="redirect-marker"]')?.getAttribute("data-href"),
    ).toBe("/h/srv_1");
  });
});
