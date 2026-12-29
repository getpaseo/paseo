import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useIsFocused, useNavigation } from "expo-router/react-navigation";
import { useLocalSearchParams } from "expo-router";
import { isWeb } from "@/constants/platform";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import { useRouteLocationStore } from "@/navigation/route-location";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  replaceBrowserRouteWithCanonicalHostWorkspaceRoute,
  stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit,
} from "@/utils/host-route-browser";
import {
  decodeWorkspaceIdFromPathSegment,
  parseWorkspaceOpenIntent,
  type WorkspaceOpenIntent,
} from "@/utils/host-routes";
import { prepareWorkspaceTab } from "@/utils/prepare-workspace-tab";
import { parseWorkspaceRef, type WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

function getParamValue(value: string | string[] | undefined): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const firstValue = value[0];
    return typeof firstValue === "string" ? firstValue.trim() : "";
  }
  return "";
}

function getOpenIntentTarget(openIntent: WorkspaceOpenIntent): WorkspaceTabTarget {
  if (openIntent.kind === "agent") {
    return { kind: "agent", agentId: openIntent.agentId };
  }
  if (openIntent.kind === "terminal") {
    return { kind: "terminal", terminalId: openIntent.terminalId };
  }
  if (openIntent.kind === "file") {
    return { kind: "file", path: openIntent.path };
  }
  if (openIntent.kind === "setup") {
    return { kind: "setup", workspaceId: openIntent.workspaceId };
  }
  return { kind: "draft", draftId: openIntent.draftId };
}

// COMPAT(workspace-open-url): added in v0.12.0, remove after 2027-01-22.
// Bookmarks and older clients still send ?open=; internal navigation uses pending model state.
function stripOpenSearchParamFromBrowserUrl() {
  if (!isWeb || typeof window === "undefined") {
    return;
  }
  const url = new URL(window.location.href);
  if (!url.searchParams.has("open")) {
    return;
  }
  url.searchParams.delete("open");
  replaceBrowserRouteWithCanonicalHostWorkspaceRoute(`${url.pathname}${url.search}${url.hash}`);
}

function clearConsumedOpenIntent(input: {
  navigation: { setParams: (params: { open?: string | undefined }) => void };
}) {
  input.navigation.setParams({ open: undefined });
  if (isWeb) {
    // Expo commits the incoming browser URL after setParams. Strip the consumed legacy input
    // after that commit so it cannot be restored into the address bar and replayed on reload.
    window.setTimeout(stripOpenSearchParamFromBrowserUrl, 0);
  }
}

/**
 * Owns matched-route workspace identity and `?open=` consumption for the host workspace leaf.
 *
 * Reads matched params locally (`useHostRouteServerId()` + `useLocalSearchParams()`) and gates on
 * synchronous `useIsFocused()`, so `?open=` always binds to the matched destination workspace in
 * Commit 1 with zero `null` flash on return from Settings or New workspace.
 */
export function useHostWorkspaceRoute(): WorkspaceRef | null {
  const navigation = useNavigation();
  const routeServerId = useHostRouteServerId();
  const isRouteFocused = useIsFocused();
  const routeStore = useRouteLocationStore();
  const params = useLocalSearchParams<{
    workspaceId?: string | string[];
    open?: string | string[];
  }>();

  const routeWorkspace = useMemo(() => {
    const rawWorkspaceId = getParamValue(params.workspaceId);
    const workspaceId = rawWorkspaceId ? decodeWorkspaceIdFromPathSegment(rawWorkspaceId) : null;
    if (!routeServerId || !workspaceId) return null;
    const parsed = parseWorkspaceRef({ serverId: routeServerId, workspaceId });
    if (!parsed) return null;
    const storeActive = routeStore.getSnapshot().activeWorkspaceRef;
    return storeActive !== null && storeActive.key === parsed.key ? storeActive : parsed;
  }, [routeServerId, params.workspaceId, routeStore]);

  const activeWorkspace = isRouteFocused ? routeWorkspace : null;
  const openValue = getParamValue(params.open);
  const hasCommittedInitialMountRef = useRef(false);

  useEffect(() => {
    if (!activeWorkspace) {
      return;
    }
    stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit();
  }, [activeWorkspace]);

  // Consumes ?open= strictly against the matched routeWorkspace in the same render as params.open,
  // eliminating any cross-workspace race when switching WS1 -> WS2?open=...
  useLayoutEffect(() => {
    if (!openValue || !routeWorkspace || !isRouteFocused) return;
    const openIntent = parseWorkspaceOpenIntent(openValue);
    if (openIntent) {
      prepareWorkspaceTab(
        {
          serverId: routeWorkspace.serverId,
          workspaceId: routeWorkspace.workspaceId,
          target: getOpenIntentTarget(openIntent),
          pin: openIntent.kind === "agent",
        },
        { openTab: useWorkspaceLayoutStore.getState().deferOpenTab },
      );
    }
    if (hasCommittedInitialMountRef.current) {
      clearConsumedOpenIntent({
        navigation: navigation as unknown as {
          setParams: (params: { open?: string | undefined }) => void;
        },
      });
    }
  }, [navigation, openValue, routeWorkspace, isRouteFocused]);

  // On initial mount of the workspace leaf (e.g. cold launch directly onto `?open=`), the parent
  // `h/[serverId]` Stack has not yet flushed its initial mount effect to Expo Router's `useLinking`.
  // Deferring `setParams({ open: undefined })` by one microtask lets `useLinking` finish recording
  // the initial entry first so the follow-up `onStateChange` updates `history.get(0).path` cleanly
  // and later browser Back preserves route identity instead of calling `resetRoot`.
  useEffect(() => {
    const isInitialMount = !hasCommittedInitialMountRef.current;
    hasCommittedInitialMountRef.current = true;
    if (!isInitialMount || !openValue || !routeWorkspace || !isRouteFocused) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      clearConsumedOpenIntent({
        navigation: navigation as unknown as {
          setParams: (params: { open?: string | undefined }) => void;
        },
      });
    });
    return () => {
      cancelled = true;
    };
  }, [navigation, openValue, routeWorkspace, isRouteFocused]);

  return activeWorkspace;
}
