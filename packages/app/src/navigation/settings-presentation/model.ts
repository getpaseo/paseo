import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { isSettingsPathname } from "@/utils/host-routes";
import { createStore } from "zustand/vanilla";

interface SettingsRouteEntry {
  key: string;
  pathname: string;
}

/** Where a list is scrolled to, or the item whose row it has yet to be scrolled to. */
type ScrollPlacement = { offset: number } | { awaitingRowOf: string };

interface SettingsSelectionState {
  selectedServerId: string | null;
  sidebarWorkspace: ActiveWorkspaceSelection | null;
  /** What is typed in the search of each list, by the list's name. */
  searches: Readonly<Record<string, string>>;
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
    searches: {},
  }));
  const enteredRoutes = new Map<string, string>();
  let inSettings = false;
  const scrollPlacements = new Map<string, ScrollPlacement>();
  const scrollOwners = new Map<string, object>();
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

  function placedOffset(key: string): number | null {
    const placement = scrollPlacements.get(key);
    return placement && "offset" in placement ? placement.offset : null;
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
    const placement = scrollPlacements.get(key);
    if (!placement || "awaitingRowOf" in placement) {
      const awaitsRow = openItem !== null && (!placement || placement.awaitingRowOf === openItem);
      scrollPlacements.set(key, awaitsRow ? { awaitingRowOf: openItem } : { offset: 0 });
    }
    return {
      get isPlaced() {
        return placedOffset(key) !== null;
      },
      get offset() {
        return placedOffset(key) ?? 0;
      },
      /** The scroll view says where it is. Its resting top, while it lays out, places nothing. */
      scrolled(offset: number) {
        if (scrollOwners.get(key) !== owner) return;
        if (placedOffset(key) !== null || offset > 0) scrollPlacements.set(key, { offset });
      },
      /** The marked row is brought on screen, which may leave the list at its top. */
      reveal(offset: number) {
        if (scrollOwners.get(key) === owner) scrollPlacements.set(key, { offset });
      },
      detach() {
        if (scrollOwners.get(key) === owner) scrollOwners.delete(key);
      },
    };
  }

  function rememberSearch(key: string, text: string): void {
    store.setState({ searches: { ...store.getState().searches, [key]: text } });
  }

  function enterRoute(entry: SettingsRouteEntry | null, workspaceServerId: string | null) {
    if (!entry || !isSettingsPathname(entry.pathname)) {
      clearSidebarVisit();
      scrollPlacements.clear();
      scrollOwners.clear();
      store.setState({ searches: {} });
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
    rememberSearch,
    beginSidebarVisit,
    clearSidebarVisit,
    getSidebarWorkspace,
    presentContent,
  };
}
