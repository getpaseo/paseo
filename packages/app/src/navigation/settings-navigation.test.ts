import { afterEach, describe, expect, it } from "vitest";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { usePanelStore } from "@/stores/panel-store";
import { openSettingsFromSidebar, returnFromSettings } from "./settings-navigation";
import { settingsPresentation } from "./settings-presentation/session";

const initialPanelState = usePanelStore.getState();

afterEach(() => {
  usePanelStore.setState(initialPanelState, true);
  settingsPresentation.enterRoute({ key: "reset", pathname: "/open-project" }, null);
  settingsPresentation.clearSidebarReturn();
});

describe("settings navigation sidebar handoff", () => {
  const origin: ActiveWorkspaceSelection = { serverId: "host-a", workspaceId: "ws-origin" };

  it("starts a sidebar visit on compact when opening Settings from an open sidebar", () => {
    const panels = usePanelStore.getState();
    panels.showMobileAgentList();
    const pushed: unknown[] = [];

    openSettingsFromSidebar(
      { workspace: origin, isCompact: true },
      { push: (route) => pushed.push(route) },
    );

    expect(settingsPresentation.store.getState().sidebarReturn).toEqual({
      workspace: origin,
      phase: "opening",
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");
    expect(pushed).toEqual(["/settings"]);
  });

  it("closes the mobile panel instead of starting a sidebar visit on wide or without a workspace", () => {
    const panels = usePanelStore.getState();
    panels.showMobileAgentList();
    const pushed: unknown[] = [];

    openSettingsFromSidebar(
      { workspace: origin, isCompact: false },
      { push: (route) => pushed.push(route) },
    );

    expect(settingsPresentation.store.getState().sidebarReturn).toBeNull();
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(pushed).toEqual(["/settings"]);
  });

  it("slides the sidebar back in before leaving Settings root and completes once covered", () => {
    const panels = usePanelStore.getState();
    panels.applyPanelLayout({ isCompact: true, leftSidebar: "suspended" });
    panels.showMobileAgentList();
    const openRev = usePanelStore.getState().mobilePanel.revision;
    settingsPresentation.syncSettledPanel({ target: "agent-list", revision: openRev });
    settingsPresentation.beginSidebarVisit(origin);
    settingsPresentation.presentContent();
    usePanelStore.getState().showMobileAgent();

    const navigatedOrigins: ActiveWorkspaceSelection[] = [];
    let fallbackCalls = 0;

    returnFromSettings(
      { kind: "root" },
      {
        navigateToOrigin: (destination) => navigatedOrigins.push(destination),
        navigateToLastWorkspace: () => {
          fallbackCalls += 1;
          return true;
        },
      },
    );

    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");
    expect(navigatedOrigins).toEqual([]);
    expect(fallbackCalls).toBe(0);

    const closeRev = usePanelStore.getState().mobilePanel.revision;
    const completed = settingsPresentation.syncSettledPanel({
      target: "agent-list",
      revision: closeRev,
    });
    expect(completed).toEqual(origin);
  });

  it("completes immediately when returning before the sidebar open slide begins", () => {
    const panels = usePanelStore.getState();
    panels.applyPanelLayout({ isCompact: true, leftSidebar: "suspended" });
    panels.showMobileAgentList();
    const openRev = usePanelStore.getState().mobilePanel.revision;
    settingsPresentation.syncSettledPanel({ target: "agent-list", revision: openRev });
    settingsPresentation.beginSidebarVisit(origin);

    const navigatedOrigins: ActiveWorkspaceSelection[] = [];
    returnFromSettings(
      { kind: "root" },
      {
        navigateToOrigin: (destination) => navigatedOrigins.push(destination),
        navigateToLastWorkspace: () => false,
      },
    );

    expect(navigatedOrigins).toEqual([origin]);
  });

  it("falls back to last workspace or open-project when returning without a sidebar visit", () => {
    const replaced: unknown[] = [];
    let dismissed = false;

    returnFromSettings(
      { kind: "root" },
      {
        navigateToLastWorkspace: () => false,
        canDismiss: () => true,
        dismissAll: () => {
          dismissed = true;
        },
        replace: (route) => replaced.push(route),
      },
    );

    expect(dismissed).toBe(true);
    expect(replaced).toEqual(["/open-project"]);
  });
});
