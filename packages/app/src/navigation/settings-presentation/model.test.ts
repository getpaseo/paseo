import { describe, expect, it } from "vitest";
import { createSettingsPresentation, selectSettingsSidebarWorkspace } from "./model";

describe("Settings host selection", () => {
  it("keeps picker choices across sections, replacement and Back", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "/settings", pathname: "/settings" }, "workspace-host");
    expect(settings.store.getState().selectedServerId).toBe("workspace-host");
    settings.selectHost("chosen-host");
    settings.enterRoute(
      {
        key: "/settings/hosts/chosen-host/connections",
        pathname: "/settings/hosts/chosen-host/connections",
      },
      "workspace-host",
    );
    settings.enterRoute({ key: "/settings", pathname: "/settings" }, "workspace-host");
    settings.enterRoute(
      { key: "/settings/appearance", pathname: "/settings/appearance" },
      "workspace-host",
    );
    settings.enterRoute(
      { key: "/settings/general", pathname: "/settings/general" },
      "workspace-host",
    );
    expect(settings.store.getState().selectedServerId).toBe("chosen-host");
  });

  it("applies explicit host links once, including project and plugin screens", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute(
      {
        key: "/settings/hosts/linked-host/projects/project",
        pathname: "/settings/hosts/linked-host/projects/project",
      },
      "workspace-host",
    );
    expect(settings.store.getState().selectedServerId).toBe("linked-host");
    settings.selectHost("chosen-host");
    settings.enterRoute(
      {
        key: "/settings/hosts/linked-host/projects/project",
        pathname: "/settings/hosts/linked-host/projects/project",
      },
      "workspace-host",
    );
    expect(settings.store.getState().selectedServerId).toBe("chosen-host");
    settings.enterRoute(
      {
        key: "/settings/hosts/plugin-host/plugins/plugin/screen",
        pathname: "/settings/hosts/plugin-host/plugins/plugin/screen",
      },
      "workspace-host",
    );
    expect(settings.store.getState().selectedServerId).toBe("plugin-host");
  });

  it("seeds each new visit from the workspace, including a retained settings route", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute(
      { key: "/settings/general", pathname: "/settings/general" },
      "first-workspace-host",
    );
    settings.selectHost("chosen-host");
    settings.enterRoute(
      {
        key: "/h/second-workspace-host/workspace/workspace",
        pathname: "/h/second-workspace-host/workspace/workspace",
      },
      "second-workspace-host",
    );
    settings.enterRoute(
      { key: "/settings/general", pathname: "/settings/general" },
      "second-workspace-host",
    );
    expect(settings.store.getState().selectedServerId).toBe("second-workspace-host");
  });

  it("does not replay a retained host route after a newer picker choice", () => {
    const settings = createSettingsPresentation();
    const oldRoute = { key: "old-host-screen", pathname: "/settings/hosts/first/host" };
    settings.enterRoute(oldRoute, "workspace-host");
    settings.selectHost("second");
    settings.enterRoute(
      { key: "new-host-screen", pathname: "/settings/hosts/second/host" },
      "workspace-host",
    );
    settings.enterRoute(oldRoute, "workspace-host");
    settings.enterRoute({ key: "app-screen", pathname: "/settings/appearance" }, "workspace-host");
    expect(settings.store.getState().selectedServerId).toBe("second");
    settings.enterRoute({ ...oldRoute, key: "explicit-new-entry" }, "workspace-host");
    expect(settings.store.getState().selectedServerId).toBe("first");
  });

  it("does not reseed a visit when remembered workspace state changes", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "/settings", pathname: "/settings" }, null);
    settings.selectHost("chosen-host");
    settings.enterRoute({ key: "/settings", pathname: "/settings" }, "workspace-host");
    expect(settings.store.getState().selectedServerId).toBe("chosen-host");
  });
});

describe("Settings sidebar presentation", () => {
  it("restores across replacements and rejects callbacks from older sidebars", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/general" }, "host");
    const oldSidebar = settings.attachSidebar();
    oldSidebar.remember(246);
    settings.enterRoute({ key: "host", pathname: "/settings/hosts/host/providers" }, "host");
    const currentSidebar = settings.attachSidebar();
    expect(currentSidebar.offset).toBe(246);
    oldSidebar.remember(0);
    oldSidebar.detach();
    expect(currentSidebar.offset).toBe(246);
    currentSidebar.remember(190);
    currentSidebar.detach();
    currentSidebar.remember(0);
    expect(settings.attachSidebar().offset).toBe(190);
  });

  it("resets on leaving Settings and rejects callbacks from a previous visit", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/general" }, "host");
    const previousVisit = settings.attachSidebar();
    previousVisit.remember(246);
    settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host");
    settings.enterRoute({ key: "app", pathname: "/settings/general" }, "host");
    previousVisit.remember(246);
    expect(settings.attachSidebar().offset).toBe(0);
  });
});

describe("Settings sidebar return", () => {
  it("slides out on content presentation, slides back in on close, and completes once covered", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };
    settings.syncSettledPanel({ target: "agent-list", revision: 1 });
    settings.beginSidebarVisit(origin);
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    settings.enterRoute({ key: "appearance", pathname: "/settings/appearance" }, "host");
    expect(settings.store.getState().sidebarReturn).toEqual({
      workspace: origin,
      phase: "opening",
    });

    expect(settings.presentContent()).toBe(true);
    expect(settings.presentContent()).toBe(false);
    expect(settings.store.getState().sidebarReturn).toEqual({ workspace: origin, phase: "open" });

    settings.syncSettledPanel({ target: "agent", revision: 2 });

    let openCalls = 0;
    const openSidebar = () => {
      openCalls += 1;
      return 3;
    };
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent", revision: 2 },
        openSidebar,
      }),
    ).toEqual({ kind: "closing" });
    expect(openCalls).toBe(1);
    expect(settings.store.getState().sidebarReturn).toEqual({
      workspace: origin,
      phase: "closing",
      closeRevision: 3,
    });

    // Duplicate Back taps during the slide-in wait without restarting the command.
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent-list", revision: 3 },
        openSidebar,
      }),
    ).toEqual({ kind: "closing" });
    expect(openCalls).toBe(1);

    // Stale settlements do not pop Settings before the closing slide covers it.
    expect(settings.syncSettledPanel({ target: "agent-list", revision: 1 })).toBeNull();
    expect(settings.syncSettledPanel({ target: "agent", revision: 2 })).toBeNull();
    expect(settings.syncSettledPanel({ target: "agent-list", revision: 3 })).toEqual(origin);
    expect(settings.store.getState().sidebarReturn).toEqual({
      workspace: origin,
      phase: "completing",
    });

    // Once completing, removal is no longer intercepted.
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent-list", revision: 3 },
        openSidebar,
      }),
    ).toEqual({ kind: "none" });
    expect(
      settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host"),
    ).toBe("none");
    expect(settings.store.getState().sidebarReturn).toBeNull();
  });

  it("waits for the reversal revision when closing mid-slide before open has settled", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };
    settings.syncSettledPanel({ target: "agent-list", revision: 1 });
    settings.beginSidebarVisit(origin);
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    expect(settings.presentContent()).toBe(true);

    // Panel target is already "agent" (rev 2), while settledPanel is still "agent-list" (rev 1).
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent", revision: 2 },
        openSidebar: () => 3,
      }),
    ).toEqual({ kind: "closing" });
    expect(settings.syncSettledPanel({ target: "agent-list", revision: 1 })).toBeNull();
    expect(settings.syncSettledPanel({ target: "agent-list", revision: 3 })).toEqual(origin);
  });

  it("completes immediately if closed before the open slide starts", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };
    settings.syncSettledPanel({ target: "agent-list", revision: 1 });
    settings.beginSidebarVisit(origin);
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");

    let openCalls = 0;
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent-list", revision: 1 },
        openSidebar: () => {
          openCalls += 1;
          return 2;
        },
      }),
    ).toEqual({ kind: "complete", destination: origin });
    expect(openCalls).toBe(0);
    // Late presentation after an immediate close must not slide the sidebar away.
    expect(settings.presentContent()).toBe(false);
    expect(
      settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host"),
    ).toBe("none");
  });

  it("restores the sidebar when returning to the origin without a coordinated close", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };
    settings.beginSidebarVisit(origin);
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    settings.presentContent();
    expect(
      settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host"),
    ).toBe("restore");
    expect(settings.store.getState().sidebarReturn).toBeNull();
  });

  it("discards the sidebar when returning to a different workspace", () => {
    const settings = createSettingsPresentation();
    settings.beginSidebarVisit({ serverId: "host", workspaceId: "workspace" });
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    expect(settings.enterRoute({ key: "other", pathname: "/h/host/workspace/other" }, "host")).toBe(
      "discard",
    );
    expect(settings.store.getState().sidebarReturn).toBeNull();
  });

  it("does not carry sidebar returns into another visit or a wide layout", () => {
    const settings = createSettingsPresentation();
    settings.beginSidebarVisit({ serverId: "host", workspaceId: "workspace" });
    settings.clearSidebarReturn();
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    expect(settings.store.getState().sidebarReturn).toBeNull();
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent", revision: 1 },
        openSidebar: () => 2,
      }),
    ).toEqual({ kind: "none" });
    expect(createSettingsPresentation().store.getState().sidebarReturn).toBeNull();
  });

  it("keeps the originating workspace selected through every phase of a sidebar visit", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };

    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(selectSettingsSidebarWorkspace(settings.store.getState())).toBeNull();

    settings.syncSettledPanel({ target: "agent-list", revision: 1 });
    settings.beginSidebarVisit(origin);
    const openingSelection = settings.getSidebarWorkspace();
    expect(openingSelection).toEqual(origin);

    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    expect(settings.presentContent()).toBe(true);
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.enterRoute({ key: "appearance", pathname: "/settings/appearance" }, "host");
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.syncSettledPanel({ target: "agent", revision: 2 });
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent", revision: 2 },
        openSidebar: () => 3,
      }),
    ).toEqual({ kind: "closing" });
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    expect(settings.syncSettledPanel({ target: "agent-list", revision: 3 })).toEqual(origin);
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host");
    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(selectSettingsSidebarWorkspace(settings.store.getState())).toBeNull();
  });

  it("restarts the sidebar close if the user swipes the sidebar closed mid slide-in", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };
    let nextRevision = 2;
    let openCalls = 0;
    const openSidebar = () => {
      openCalls += 1;
      nextRevision += 1;
      return nextRevision;
    };

    settings.syncSettledPanel({ target: "agent-list", revision: 1 });
    settings.beginSidebarVisit(origin);
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    settings.presentContent();
    settings.syncSettledPanel({ target: "agent", revision: 2 });

    expect(
      settings.beginSidebarClose({
        panel: { target: "agent", revision: 2 },
        openSidebar,
      }),
    ).toEqual({ kind: "closing" });
    expect(openCalls).toBe(1);

    // Swiping the sidebar closed before the slide settles moves the panel back to agent.
    expect(settings.syncSettledPanel({ target: "agent", revision: 4 })).toBeNull();
    expect(settings.store.getState().sidebarReturn).toEqual({
      workspace: origin,
      phase: "open",
    });

    // Pressing Back again reopens the sidebar instead of waiting forever on revision 3.
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent", revision: 4 },
        openSidebar,
      }),
    ).toEqual({ kind: "closing" });
    expect(openCalls).toBe(2);
    expect(settings.syncSettledPanel({ target: "agent-list", revision: 5 })).toEqual(origin);
  });

  it("restarts the sidebar close immediately when canceled before settling", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };
    let nextRevision = 2;
    let openCalls = 0;
    const openSidebar = () => {
      openCalls += 1;
      nextRevision += 1;
      return nextRevision;
    };

    settings.syncSettledPanel({ target: "agent-list", revision: 1 });
    settings.beginSidebarVisit(origin);
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    settings.presentContent();
    settings.syncSettledPanel({ target: "agent", revision: 2 });

    expect(
      settings.beginSidebarClose({
        panel: { target: "agent", revision: 2 },
        openSidebar,
      }),
    ).toEqual({ kind: "closing" });
    expect(openCalls).toBe(1);

    // Panel already switched away to rev 4 before settledPanel caught up.
    expect(
      settings.beginSidebarClose({
        panel: { target: "agent", revision: 4 },
        openSidebar,
      }),
    ).toEqual({ kind: "closing" });
    expect(openCalls).toBe(2);
    expect(settings.syncSettledPanel({ target: "agent-list", revision: 5 })).toEqual(origin);
  });

  it("completes the visit when an edge swipe drags the sidebar in over Settings and stays open when canceled", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };
    settings.syncSettledPanel({ target: "agent-list", revision: 1 });
    settings.beginSidebarVisit(origin);
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    expect(settings.presentContent()).toBe(true);

    // Before the open slide finishes settling at agent, stale agent-list settles are ignored.
    expect(settings.syncSettledPanel({ target: "agent-list", revision: 1 })).toBeNull();
    expect(settings.store.getState().sidebarReturn?.phase).toBe("open");

    // Once settled at agent, an abandoned drag returns to agent and keeps Settings open.
    expect(settings.syncSettledPanel({ target: "agent", revision: 2 })).toBeNull();
    expect(settings.syncSettledPanel({ target: "agent", revision: 2 })).toBeNull();
    expect(settings.store.getState().sidebarReturn).toEqual({
      workspace: origin,
      phase: "open",
    });

    // Completing an edge swipe settles at agent-list and removes Settings once covered.
    expect(settings.syncSettledPanel({ target: "agent-list", revision: 3 })).toEqual(origin);
    expect(settings.store.getState().sidebarReturn).toEqual({
      workspace: origin,
      phase: "completing",
    });
  });
});
