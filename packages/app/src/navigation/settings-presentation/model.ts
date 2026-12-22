import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { requestSettingsReveal } from "@/settings-search/reveal";
import { isSettingsPathname, parseSettingsHostServerIdFromPathname } from "@/utils/host-routes";
import { createStore } from "zustand/vanilla";

interface SettingsRouteEntry {
  key: string;
  pathname: string;
}

interface SettingsSelectionState {
  selectedServerId: string | null;
  sidebarWorkspace: ActiveWorkspaceSelection | null;
  /** Kept outside the sidebar, which remounts with every page it opens. */
  searchQuery: string;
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
    searchQuery: "",
  }));
  const enteredRoutes = new Map<string, string>();
  let inSettings = false;
  let sidebarOffset = 0;
  let sidebarOwner: object | null = null;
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

  function attachSidebar() {
    const owner = {};
    sidebarOwner = owner;
    return {
      get offset() {
        return sidebarOffset;
      },
      remember(offset: number) {
        if (sidebarOwner === owner) sidebarOffset = offset;
      },
      detach() {
        if (sidebarOwner === owner) sidebarOwner = null;
      },
    };
  }

  function enterRoute(entry: SettingsRouteEntry | null, workspaceServerId: string | null) {
    if (!entry || !isSettingsPathname(entry.pathname)) {
      clearSidebarVisit();
      sidebarOffset = 0;
      sidebarOwner = null;
      inSettings = false;
      enteredRoutes.clear();
      setSearchQuery("");
      requestSettingsReveal(null);
      return;
    }
    const { key, pathname } = entry;
    // A retained route returning through Back must not replay its old host intent.
    if (enteredRoutes.get(key) === pathname) return;
    const isNewVisit = !inSettings;
    inSettings = true;
    enteredRoutes.set(key, pathname);

    const routeServerId = parseSettingsHostServerIdFromPathname(pathname);
    if (routeServerId) {
      store.setState({ selectedServerId: routeServerId });
    } else if (isNewVisit) {
      store.setState({ selectedServerId: workspaceServerId });
    }
  }

  function setSearchQuery(searchQuery: string): void {
    if (store.getState().searchQuery !== searchQuery) store.setState({ searchQuery });
  }

  function selectHost(serverId: string): void {
    store.setState({ selectedServerId: serverId });
  }

  return {
    store,
    enterRoute,
    selectHost,
    setSearchQuery,
    attachSidebar,
    beginSidebarVisit,
    clearSidebarVisit,
    getSidebarWorkspace,
    presentContent,
  };
}
