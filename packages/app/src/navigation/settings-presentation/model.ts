import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { isSettingsPathname } from "@/utils/host-routes";
import { createStore } from "zustand/vanilla";

interface SettingsRouteEntry {
  key: string;
  pathname: string;
}

interface SettingsSelectionState {
  selectedServerId: string | null;
  sidebarWorkspace: ActiveWorkspaceSelection | null;
}

export function selectSettingsSidebarWorkspace(
  state: SettingsSelectionState,
): ActiveWorkspaceSelection | null {
  return state.sidebarWorkspace;
}

export function createSettingsPresentation() {
  const store = createStore<SettingsSelectionState>(() => ({
    selectedServerId: null,
    sidebarWorkspace: null,
  }));
  const enteredRoutes = new Map<string, string>();
  let inSettings = false;
  const scrollOffsets = new Map<string, number>();
  const scrollOwners = new Map<string, object>();
  /** The item each list not scrolled yet was opened beside. */
  const openedBeside = new Map<string, string>();
  let awaitingContentPresentation = false;

  function beginSidebarVisit(workspace: ActiveWorkspaceSelection | null) {
    awaitingContentPresentation = true;
    store.setState({
      sidebarWorkspace: workspace
        ? { serverId: workspace.serverId, workspaceId: workspace.workspaceId }
        : null,
    });
  }

  function presentContent(): boolean {
    if (!awaitingContentPresentation) return false;
    awaitingContentPresentation = false;
    return true;
  }

  function clearSidebarVisit() {
    awaitingContentPresentation = false;
    if (store.getState().sidebarWorkspace !== null) {
      store.setState({ sidebarWorkspace: null });
    }
  }

  function getSidebarWorkspace(): ActiveWorkspaceSelection | null {
    return selectSettingsSidebarWorkspace(store.getState());
  }

  /**
   * Takes over where one scrolling part of Settings, named by `key`, is scrolled to.
   *
   * A list that first appears beside an open item, named by `openItem`, is unplaced: it waits to be
   * scrolled to that item's row. Once it has been shown alone, scrolled, or another item has been
   * opened, the user has seen where it is, and it stays there.
   */
  function attachScroll(key: string, openItem: string | null = null) {
    const owner = {};
    scrollOwners.set(key, owner);
    if (!scrollOffsets.has(key)) {
      if (openItem !== null && (openedBeside.get(key) ?? openItem) === openItem) {
        openedBeside.set(key, openItem);
      } else {
        scrollOffsets.set(key, 0);
      }
    }
    return {
      get isPlaced() {
        return scrollOffsets.has(key);
      },
      get offset() {
        return scrollOffsets.get(key) ?? 0;
      },
      /** The scroll view says where it is. Its resting top, while it lays out, places nothing. */
      scrolled(offset: number) {
        if (scrollOwners.get(key) !== owner) return;
        if (scrollOffsets.has(key) || offset > 0) scrollOffsets.set(key, offset);
      },
      /** The marked row is brought on screen, which may leave the list at its top. */
      reveal(offset: number) {
        if (scrollOwners.get(key) === owner) scrollOffsets.set(key, offset);
      },
      detach() {
        if (scrollOwners.get(key) === owner) scrollOwners.delete(key);
      },
    };
  }

  function enterRoute(entry: SettingsRouteEntry | null, workspaceServerId: string | null) {
    if (!entry || !isSettingsPathname(entry.pathname)) {
      clearSidebarVisit();
      scrollOffsets.clear();
      scrollOwners.clear();
      openedBeside.clear();
      inSettings = false;
      enteredRoutes.clear();
      return;
    }
    const { key, pathname } = entry;
    // A retained route returning through Back must not replay its old host intent.
    if (enteredRoutes.get(key) === pathname) return;
    const isNewVisit = !inSettings;
    inSettings = true;
    enteredRoutes.set(key, pathname);

    const hostMatch = /^\/settings\/hosts\/([^/]+)(?:\/|$)/.exec(pathname);
    if (hostMatch) {
      store.setState({ selectedServerId: decodeURIComponent(hostMatch[1]) });
    } else if (isNewVisit) {
      store.setState({ selectedServerId: workspaceServerId });
    }
  }

  function selectHost(serverId: string): void {
    store.setState({ selectedServerId: serverId });
  }

  return {
    store,
    enterRoute,
    selectHost,
    attachScroll,
    beginSidebarVisit,
    clearSidebarVisit,
    getSidebarWorkspace,
    presentContent,
  };
}
