import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  replaceBrowserRouteWithCanonicalHostWorkspaceRoute,
  stripHostWorkspaceRouteEchoSearchFromBrowserUrl,
  stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit,
} from "./host-route-browser";

function getCurrentRoute(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

describe("host-route-browser", () => {
  let originalRoute = "/";
  let originalState: unknown = null;

  beforeEach(() => {
    originalRoute = getCurrentRoute();
    originalState = window.history.state;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(originalState ?? null, "", originalRoute);
  });

  it("preserves window.history.state when replacing with the canonical workspace route", () => {
    const historyState = { id: "entry-1", custom: "keep-me" };
    window.history.replaceState(historyState, "", "/h/srv/workspace/ws-b?open=agent%3Aa1");

    replaceBrowserRouteWithCanonicalHostWorkspaceRoute(
      "/h/srv/workspace/ws-b?serverId=srv&workspaceId=ws-b&pop=true#section",
    );

    expect(getCurrentRoute()).toBe("/h/srv/workspace/ws-b#section");
    expect(window.history.state).toEqual(historyState);
  });

  it("preserves window.history.state when stripping echo search params from the browser URL", () => {
    const historyState = { id: "entry-2" };
    window.history.replaceState(
      historyState,
      "",
      "/h/srv/workspace/ws-b?serverId=srv&workspaceId=ws-b&pop=true&keep=1",
    );

    stripHostWorkspaceRouteEchoSearchFromBrowserUrl();

    expect(getCurrentRoute()).toBe("/h/srv/workspace/ws-b?keep=1");
    expect(window.history.state).toEqual(historyState);
  });

  it("does not call replaceState when the current URL is already canonical", () => {
    const historyState = { id: "entry-3" };
    window.history.replaceState(historyState, "", "/h/srv/workspace/ws-b");
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");

    stripHostWorkspaceRouteEchoSearchFromBrowserUrl();

    expect(replaceStateSpy).not.toHaveBeenCalled();
    expect(getCurrentRoute()).toBe("/h/srv/workspace/ws-b");
    expect(window.history.state).toEqual(historyState);
  });

  it("preserves window.history.state in the post-commit timeout stripper", async () => {
    const historyState = { id: "entry-4" };
    window.history.replaceState(historyState, "", "/h/srv/workspace/ws-b?pop=true");

    stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit();

    await vi.waitFor(() => {
      expect(getCurrentRoute()).toBe("/h/srv/workspace/ws-b");
    });
    expect(window.history.state).toEqual(historyState);
  });
});
