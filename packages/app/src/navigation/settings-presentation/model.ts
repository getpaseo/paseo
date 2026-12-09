import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { MobilePanelSelection } from "@/stores/panel-store";
import { parseHostWorkspaceRouteFromPathname } from "@/utils/host-routes";
import { createStore } from "zustand/vanilla";

interface SettingsRouteEntry {
  key: string;
  pathname: string;
}

export type SettingsSidebarVisit =
  | { workspace: ActiveWorkspaceSelection; phase: "opening" | "open" | "completing" }
  | { workspace: ActiveWorkspaceSelection; phase: "closing"; closeRevision: number };

export type SettingsSidebarCloseDecision =
  | { kind: "none" }
  | { kind: "closing" }
  | { kind: "complete"; destination: ActiveWorkspaceSelection };

export type SettingsRouteExitSidebarAction = "none" | "discard" | "restore";

interface SettingsSelectionState {
  selectedServerId: string | null;
  sidebarReturn: SettingsSidebarVisit | null;
}

export function selectSettingsSidebarWorkspace(
  state: SettingsSelectionState,
): ActiveWorkspaceSelection | null {
  return state.sidebarReturn?.workspace ?? null;
}

export function createSettingsPresentation() {
  const store = createStore<SettingsSelectionState>(() => ({
    selectedServerId: null,
    sidebarReturn: null,
  }));
  const enteredRoutes = new Map<string, string>();
  let inSettings = false;
  let sidebarOffset = 0;
  let sidebarOwner: object | null = null;
  let settledPanel: MobilePanelSelection = { target: "agent", revision: 0 };

  function beginSidebarVisit(workspace: ActiveWorkspaceSelection) {
    store.setState({
      sidebarReturn: {
        workspace: { serverId: workspace.serverId, workspaceId: workspace.workspaceId },
        phase: "opening",
      },
    });
  }

  function presentContent(): boolean {
    const origin = store.getState().sidebarReturn;
    if (origin?.phase !== "opening") return false;
    store.setState({
      sidebarReturn: {
        workspace: origin.workspace,
        phase: "open",
      },
    });
    return true;
  }

  function beginSidebarClose(input: {
    panel: MobilePanelSelection;
    openSidebar: () => number;
  }): SettingsSidebarCloseDecision {
    const origin = store.getState().sidebarReturn;
    if (!origin || origin.phase === "completing") return { kind: "none" };
    if (
      origin.phase === "closing" &&
      (input.panel.target === "agent-list" || input.panel.revision < origin.closeRevision)
    ) {
      return { kind: "closing" };
    }

    const destination = origin.workspace;
    const isSidebarCovered =
      input.panel.target === "agent-list" &&
      settledPanel.target === "agent-list" &&
      settledPanel.revision === input.panel.revision;
    if (isSidebarCovered) {
      store.setState({ sidebarReturn: { workspace: destination, phase: "completing" } });
      return { kind: "complete", destination };
    }

    const closeRevision = input.openSidebar();
    store.setState({
      sidebarReturn: { workspace: destination, phase: "closing", closeRevision },
    });
    return { kind: "closing" };
  }

  function syncSettledPanel(next: MobilePanelSelection): ActiveWorkspaceSelection | null {
    const wasAtAgent = settledPanel.target === "agent";
    settledPanel = next;
    const origin = store.getState().sidebarReturn;
    if (!origin || origin.phase === "completing") {
      return null;
    }
    if (origin.phase === "closing") {
      if (next.revision < origin.closeRevision) {
        return null;
      }
      if (next.target !== "agent-list") {
        // Swiping or tapping the sidebar away aborts the close so Back starts a new close.
        store.setState({ sidebarReturn: { workspace: origin.workspace, phase: "open" } });
        return null;
      }
      const destination = origin.workspace;
      store.setState({ sidebarReturn: { workspace: destination, phase: "completing" } });
      return destination;
    }
    if (origin.phase === "open" && wasAtAgent && next.target === "agent-list") {
      // Swiping the sidebar in over the Settings root completes the close once covered.
      const destination = origin.workspace;
      store.setState({ sidebarReturn: { workspace: destination, phase: "completing" } });
      return destination;
    }
    return null;
  }

  function clearSidebarReturn() {
    if (store.getState().sidebarReturn) store.setState({ sidebarReturn: null });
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

  function enterRoute(
    { key, pathname }: SettingsRouteEntry,
    workspaceServerId: string | null,
  ): SettingsRouteExitSidebarAction {
    const isSettings = pathname === "/settings" || pathname.startsWith("/settings/");
    if (!isSettings) {
      const origin = store.getState().sidebarReturn;
      const destination = parseHostWorkspaceRouteFromPathname(pathname);
      let sidebarAction: SettingsRouteExitSidebarAction = "none";
      if (origin !== null) {
        const matchesOrigin =
          origin.workspace.serverId === destination?.serverId &&
          origin.workspace.workspaceId === destination?.workspaceId;
        if (!matchesOrigin) {
          sidebarAction = "discard";
        } else if (origin.phase !== "completing") {
          sidebarAction = "restore";
        }
      }
      clearSidebarReturn();
      sidebarOffset = 0;
      sidebarOwner = null;
      inSettings = false;
      enteredRoutes.clear();
      return sidebarAction;
    }
    // A retained route returning through Back must not replay its old host intent.
    if (enteredRoutes.get(key) === pathname) return "none";
    const isNewVisit = !inSettings;
    inSettings = true;
    enteredRoutes.set(key, pathname);

    const hostMatch = /^\/settings\/hosts\/([^/]+)(?:\/|$)/.exec(pathname);
    if (hostMatch) {
      store.setState({ selectedServerId: decodeURIComponent(hostMatch[1]) });
    } else if (isNewVisit) {
      store.setState({ selectedServerId: workspaceServerId });
    }
    return "none";
  }

  function selectHost(serverId: string): void {
    store.setState({ selectedServerId: serverId });
  }

  return {
    store,
    enterRoute,
    selectHost,
    attachSidebar,
    beginSidebarVisit,
    beginSidebarClose,
    syncSettledPanel,
    clearSidebarReturn,
    getSidebarWorkspace,
    presentContent,
  };
}
