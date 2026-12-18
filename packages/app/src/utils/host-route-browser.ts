import { isWeb } from "@/constants/platform";
import { stripHostWorkspaceRouteEchoSearch } from "@/utils/host-routes";

function getCurrentBrowserRoute(): string | null {
  if (!isWeb || typeof window === "undefined") {
    return null;
  }
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function replaceBrowserUrlPreservingHistoryState(route: string): void {
  if (!isWeb || typeof window === "undefined") {
    return;
  }
  window.history.replaceState(window.history.state ?? null, "", route);
}

export function replaceBrowserRouteWithCanonicalHostWorkspaceRoute(route: string): void {
  replaceBrowserUrlPreservingHistoryState(stripHostWorkspaceRouteEchoSearch(route));
}

export function stripHostWorkspaceRouteEchoSearchFromBrowserUrl(): void {
  const currentRoute = getCurrentBrowserRoute();
  if (!currentRoute) {
    return;
  }
  const canonicalRoute = stripHostWorkspaceRouteEchoSearch(currentRoute);
  if (canonicalRoute === currentRoute) {
    return;
  }
  replaceBrowserUrlPreservingHistoryState(canonicalRoute);
}

export function stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit(): void {
  if (!isWeb || typeof window === "undefined") {
    return;
  }
  window.setTimeout(stripHostWorkspaceRouteEchoSearchFromBrowserUrl, 0);
}
