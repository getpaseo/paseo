import { openFirstVisitTabs } from "@/workspace-tabs/first-visit";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { usePanelStore } from "@/stores/panel-store";
import { startupAsyncStorage } from "@/runtime/startup-storage";
import { useSyncExternalStore } from "react";
import {
  createLastWorkspaceSelectionStore,
  LAST_WORKSPACE_SELECTION_STORAGE_KEY,
  type ActiveWorkspaceSelection,
  type LastWorkspaceSelectionStorage,
} from "@/stores/last-workspace-selection";
import {
  navigateToLastWorkspace as navigateToLastWorkspacePure,
  navigateToWorkspace as navigateToWorkspacePure,
  type NavigateToWorkspaceDeps,
  type NavigateToWorkspaceInput,
} from "./navigation";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit } from "@/utils/host-route-browser";
import { navigateToHostWorkspaceRoute } from "@/navigation/workspace-route-navigation";
import { clearSettingsSidebarVisit } from "@/navigation/settings-presentation/session";
import { recordWorkspaceVisit } from "@/workspace-switcher/mru";
import {
  useActiveWorkspaceRef,
  useActiveWorkspaceSelection,
  useDeferredActiveWorkspaceSelection,
} from "@/navigation/route-location";

export { useActiveWorkspaceRef, useActiveWorkspaceSelection, useDeferredActiveWorkspaceSelection };
export type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
export type { NavigateToWorkspaceInput } from "./navigation";

const lastWorkspaceSelectionStorage: LastWorkspaceSelectionStorage = {
  read: () => startupAsyncStorage.getItem(LAST_WORKSPACE_SELECTION_STORAGE_KEY),
  write: (value) => startupAsyncStorage.setItem(LAST_WORKSPACE_SELECTION_STORAGE_KEY, value),
  clear: () => startupAsyncStorage.removeItem(LAST_WORKSPACE_SELECTION_STORAGE_KEY),
};

const lastWorkspaceSelectionStore = createLastWorkspaceSelectionStore(
  lastWorkspaceSelectionStorage,
);

const beforeNavigateListeners = new Set<() => void>();

/**
 * Runs synchronously at the entry of `navigateToWorkspace`, before layout, focus, or route state
 * is touched, so a pending sidebar workspace switch can cancel if an external navigation wins.
 */
export function registerBeforeNavigateToWorkspaceListener(listener: () => void): () => void {
  beforeNavigateListeners.add(listener);
  return () => {
    beforeNavigateListeners.delete(listener);
  };
}

function notifyBeforeNavigateToWorkspace(): void {
  for (const listener of beforeNavigateListeners) {
    listener();
  }
}

/**
 * Single post-commit observer called by `RouteLocationProvider` whenever a workspace route
 * actually commits. Never called pre-navigation, so vetoed transitions (e.g. `usePreventRemove`)
 * never persist stale selections or mutate MRU order.
 */
export function recordCommittedWorkspaceSelection(selection: ActiveWorkspaceSelection): void {
  lastWorkspaceSelectionStore.remember(selection);
  recordWorkspaceVisit(selection);
}

function navigateDeps(): NavigateToWorkspaceDeps {
  return {
    beforeNavigate: notifyBeforeNavigateToWorkspace,
    revealTab: revealWorkspaceTab,
    clearSettingsSidebarReturn: clearSettingsSidebarVisit,
    revealWorkspace: (workspaceKey, surface) => {
      useWorkspaceLayoutStore.getState().focusWorkspace(workspaceKey);
      const panels = usePanelStore.getState();
      if (surface === "sidebar") panels.showMobileAgentList();
      else panels.showMobileAgent();
    },
    openFirstVisitTabs,
    getSessionWorkspaces: (serverId) => useSessionStore.getState().sessions[serverId]?.workspaces,
    isWorkspaceLayoutHydrated: () => useWorkspaceLayoutStore.persist.hasHydrated(),
    deferOpenTab: (input) => useWorkspaceLayoutStore.getState().deferOpenTab(input),
    openTab: (input) => useWorkspaceLayoutStore.getState().openTab(input),
    navigateToRoute: (route) => {
      navigateToHostWorkspaceRoute(route);
      stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit();
    },
  };
}

export function hydrateLastWorkspaceSelection(): Promise<void> {
  return lastWorkspaceSelectionStore.hydrate();
}

export function getLastWorkspaceSelection(): ActiveWorkspaceSelection | null {
  return lastWorkspaceSelectionStore.getSelection();
}

function getLastWorkspaceServerId(): string | null {
  return lastWorkspaceSelectionStore.getSelection()?.serverId ?? null;
}

export function getIsLastWorkspaceSelectionHydrated(): boolean {
  return lastWorkspaceSelectionStore.isHydrated();
}

export function navigateToWorkspace(input: NavigateToWorkspaceInput): string {
  return navigateToWorkspacePure(input, navigateDeps());
}

export function navigateToLastWorkspace(): boolean {
  return navigateToLastWorkspacePure({
    ...navigateDeps(),
    getLastWorkspaceSelection: () => lastWorkspaceSelectionStore.getSelection(),
  });
}

export function useLastWorkspaceSelection(): ActiveWorkspaceSelection | null {
  return useSyncExternalStore(
    lastWorkspaceSelectionStore.subscribe,
    getLastWorkspaceSelection,
    getLastWorkspaceSelection,
  );
}

export function useLastWorkspaceServerId(): string | null {
  return useSyncExternalStore(
    lastWorkspaceSelectionStore.subscribe,
    getLastWorkspaceServerId,
    getLastWorkspaceServerId,
  );
}

export function useIsLastWorkspaceSelectionHydrated(): boolean {
  return useSyncExternalStore(
    lastWorkspaceSelectionStore.subscribe,
    getIsLastWorkspaceSelectionHydrated,
    getIsLastWorkspaceSelectionHydrated,
  );
}
