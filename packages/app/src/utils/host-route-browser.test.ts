import { afterEach, describe, expect, it } from "vitest";
import {
  replaceBrowserRouteWithCanonicalHostWorkspaceRoute,
  stripHostWorkspaceRouteEchoSearchFromBrowserUrl,
  stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit,
} from "./host-route-browser";

interface ReplaceCall {
  state: unknown;
  title: string;
  url: string | URL | null | undefined;
}

function installFakeBrowserWindow(initial: { href: string; state: unknown }) {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  let currentState = initial.state;
  let currentUrl = new URL(initial.href);
  const replaceCalls: ReplaceCall[] = [];

  const fakeWindow = {
    location: {
      get pathname() {
        return currentUrl.pathname;
      },
      get search() {
        return currentUrl.search;
      },
      get hash() {
        return currentUrl.hash;
      },
    },
    history: {
      get state() {
        return currentState;
      },
      replaceState(state: unknown, title: string, url?: string | URL | null) {
        replaceCalls.push({ state, title, url });
        currentState = state;
        if (url != null) {
          currentUrl = new URL(String(url), currentUrl.origin);
        }
      },
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: fakeWindow,
  });

  return {
    replaceCalls,
    getState: () => currentState,
    getRoute: () => `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`,
    restore() {
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, "window", originalWindowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    },
  };
}

describe("host-route-browser", () => {
  let restoreWindow: (() => void) | null = null;

  afterEach(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  it("preserves window.history.state when replacing with the canonical workspace route", () => {
    const historyState = { id: "entry-1", custom: "keep-me" };
    const fake = installFakeBrowserWindow({
      href: "http://localhost:8081/h/srv/workspace/ws-b?open=agent%3Aa1",
      state: historyState,
    });
    restoreWindow = fake.restore;

    replaceBrowserRouteWithCanonicalHostWorkspaceRoute(
      "/h/srv/workspace/ws-b?serverId=srv&workspaceId=ws-b&pop=true#section",
    );

    expect(fake.getRoute()).toBe("/h/srv/workspace/ws-b#section");
    expect(fake.getState()).toEqual(historyState);
    expect(fake.replaceCalls).toEqual([
      {
        state: historyState,
        title: "",
        url: "/h/srv/workspace/ws-b#section",
      },
    ]);
  });

  it("preserves window.history.state when stripping echo search params from the browser URL", () => {
    const historyState = { id: "entry-2" };
    const fake = installFakeBrowserWindow({
      href: "http://localhost:8081/h/srv/workspace/ws-b?serverId=srv&workspaceId=ws-b&pop=true&keep=1",
      state: historyState,
    });
    restoreWindow = fake.restore;

    stripHostWorkspaceRouteEchoSearchFromBrowserUrl();

    expect(fake.getRoute()).toBe("/h/srv/workspace/ws-b?keep=1");
    expect(fake.getState()).toEqual(historyState);
    expect(fake.replaceCalls).toHaveLength(1);
  });

  it("does not call replaceState when the current URL is already canonical", () => {
    const historyState = { id: "entry-3" };
    const fake = installFakeBrowserWindow({
      href: "http://localhost:8081/h/srv/workspace/ws-b",
      state: historyState,
    });
    restoreWindow = fake.restore;

    stripHostWorkspaceRouteEchoSearchFromBrowserUrl();

    expect(fake.replaceCalls).toHaveLength(0);
    expect(fake.getState()).toEqual(historyState);
  });

  it("preserves window.history.state in the post-commit timeout stripper", async () => {
    const historyState = { id: "entry-4" };
    const fake = installFakeBrowserWindow({
      href: "http://localhost:8081/h/srv/workspace/ws-b?pop=true",
      state: historyState,
    });
    restoreWindow = fake.restore;

    stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fake.getRoute()).toBe("/h/srv/workspace/ws-b");
    expect(fake.getState()).toEqual(historyState);
  });
});
