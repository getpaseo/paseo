import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { isSettingsPathname } from "@/utils/host-routes";
import { createStore } from "zustand/vanilla";
import {
  RAIL_AT_REST,
  parseSettingsPlace,
  type RailHost,
  type SettingsPlace,
} from "./settings-place";

/** Where a list is scrolled to, or the item whose row it has yet to be scrolled to. */
type ScrollPlacement = { offset: number } | { awaitingRowOf: string };

/**
 * Where to scroll once a list starts `after` rather than `before` down its page, because the title
 * over it changed. The same row stays on top; a list not yet scrolled past its start rests at the
 * page's top.
 */
function offsetFromNewStart(offset: number, before: number, after: number): number {
  return offset <= before ? 0 : offset + after - before;
}

export interface SettingsPresentationState {
  /** The last page the user was on, as its path. Outlives the visit, so reopening returns to it. */
  lastPage: string | null;
  /** The last page of each host, by server ID. */
  lastHostPages: Readonly<Record<string, string>>;
  lastServerId: string | null;
  railHost: RailHost;
  sidebarWorkspace: ActiveWorkspaceSelection | null;
  /** What is typed in the search of each list, by the list's name. */
  searches: Readonly<Record<string, string>>;
}

export function selectSettingsSidebarWorkspace(
  state: SettingsPresentationState,
): ActiveWorkspaceSelection | null {
  return state.sidebarWorkspace;
}

export function createSettingsPresentation() {
  const store = createStore<SettingsPresentationState>(() => ({
    lastPage: null,
    lastHostPages: {},
    lastServerId: null,
    railHost: RAIL_AT_REST,
    sidebarWorkspace: null,
    searches: {},
  }));
  /** Where the user is in this visit to Settings, or null outside Settings. */
  let place: SettingsPlace | null = null;
  const scrollPlacements = new Map<string, ScrollPlacement>();
  const scrollOwners = new Map<string, object>();
  /** How far down its page each list starts, as of its placement. */
  const listStarts = new Map<string, number>();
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
      /** The list was laid out this far down its page. */
      startsAt(start: number) {
        if (scrollOwners.get(key) !== owner) return;
        const before = listStarts.get(key) ?? start;
        listStarts.set(key, start);
        const offset = placedOffset(key);
        if (offset === null || start === before) return;
        scrollPlacements.set(key, { offset: offsetFromNewStart(offset, before, start) });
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

  function enterRoute(pathname: string | null) {
    if (pathname === null || !isSettingsPathname(pathname)) {
      clearSidebarVisit();
      scrollPlacements.clear();
      scrollOwners.clear();
      listStarts.clear();
      store.setState({ searches: {} });
      place = null;
      return;
    }
    const previous = place;
    if (previous?.pathname === pathname) return;
    const next = parseSettingsPlace(pathname);
    place = next;
    openPlaceInRail(previous, next);
    rememberPlace(next);
  }

  /** Moving to another host opens it. Moving within a host leaves one the user closed closed. */
  function openPlaceInRail(previous: SettingsPlace | null, next: SettingsPlace) {
    if (next.serverId !== null && next.serverId !== previous?.serverId) {
      openRailHost(next.serverId);
    } else if (!previous && store.getState().railHost.kind === "closed") {
      store.setState({ railHost: RAIL_AT_REST });
    }
  }

  function rememberPlace({ pathname, serverId, isPage }: SettingsPlace) {
    if (serverId !== null) store.setState({ lastServerId: serverId });
    if (!isPage) return;
    const { lastHostPages } = store.getState();
    store.setState({
      lastPage: pathname,
      lastHostPages: serverId === null ? lastHostPages : { ...lastHostPages, [serverId]: pathname },
    });
  }

  function openRailHost(serverId: string): void {
    store.setState({ railHost: { kind: "open", serverId } });
  }

  function closeRailHost(): void {
    store.setState({ railHost: { kind: "closed" } });
  }

  return {
    store,
    enterRoute,
    openRailHost,
    closeRailHost,
    attachScroll,
    rememberSearch,
    beginSidebarVisit,
    clearSidebarVisit,
    getSidebarWorkspace,
    presentContent,
  };
}
