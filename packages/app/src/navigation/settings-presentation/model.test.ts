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
    const oldSidebar = settings.attachScroll("sidebar");
    oldSidebar.scrolled(246);
    settings.enterRoute({ key: "host", pathname: "/settings/hosts/host/providers" }, "host");
    const currentSidebar = settings.attachScroll("sidebar");
    expect(currentSidebar.offset).toBe(246);
    oldSidebar.scrolled(0);
    oldSidebar.detach();
    expect(currentSidebar.offset).toBe(246);
    currentSidebar.scrolled(190);
    currentSidebar.detach();
    currentSidebar.scrolled(0);
    expect(settings.attachScroll("sidebar").offset).toBe(190);
  });

  it("keeps each scrolling part's offset to itself", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/general" }, "host");
    const sidebar = settings.attachScroll("sidebar");
    const list = settings.attachScroll("providers:host");
    sidebar.scrolled(246);
    list.scrolled(90);
    expect(settings.attachScroll("sidebar").offset).toBe(246);
    expect(settings.attachScroll("providers:host").offset).toBe(90);
  });

  it("resets on leaving Settings and rejects callbacks from a previous visit", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/general" }, "host");
    const previousVisit = settings.attachScroll("sidebar");
    previousVisit.scrolled(246);
    settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host");
    settings.enterRoute({ key: "app", pathname: "/settings/general" }, "host");
    previousVisit.scrolled(246);
    expect(settings.attachScroll("sidebar").offset).toBe(0);
  });

  it("leaves a list opened beside an item unplaced until that item's row is scrolled to", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/hosts/host/projects/far" }, "host");
    const list = settings.attachScroll("projects:host", "far");
    expect(list.isPlaced).toBe(false);
    // The list is attached again before its rows arrive.
    expect(settings.attachScroll("projects:host", "far").isPlaced).toBe(false);
    const shown = settings.attachScroll("projects:host", "far");
    shown.reveal(320);
    expect(settings.attachScroll("projects:host", "far").offset).toBe(320);
  });

  it("waits for the marked row through the resting top a list reports while it lays out", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/hosts/host/projects/far" }, "host");
    const list = settings.attachScroll("projects:host", "far");
    list.scrolled(0);
    expect(list.isPlaced).toBe(false);
  });

  it("keeps where the user scrolled before the marked row arrived", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/hosts/host/projects/far" }, "host");
    settings.attachScroll("projects:host", "far").scrolled(90);
    const list = settings.attachScroll("projects:host", "far");
    expect(list.isPlaced).toBe(true);
    expect(list.offset).toBe(90);
  });

  it("places a list whose marked row already shows at its top", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/hosts/host/projects/near" }, "host");
    const list = settings.attachScroll("projects:host", "near");
    list.reveal(0);
    expect(list.isPlaced).toBe(true);
  });

  it("keeps a list the user has seen where it is", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/hosts/host/projects" }, "host");
    expect(settings.attachScroll("projects:host").isPlaced).toBe(true);
    expect(settings.attachScroll("projects:host", "far").isPlaced).toBe(true);

    settings.attachScroll("providers:host", "missing");
    // Another item opened by hand, so the list stays put.
    expect(settings.attachScroll("providers:host", "codex").isPlaced).toBe(true);
  });

  it("opens a list beside an item afresh on the next visit to Settings", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "app", pathname: "/settings/general" }, "host");
    settings.attachScroll("projects:host");
    settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host");
    settings.enterRoute({ key: "app", pathname: "/settings/hosts/host/projects/far" }, "host");
    expect(settings.attachScroll("projects:host", "far").isPlaced).toBe(false);
  });

  it("remembers list search per list across Settings routes and resets on leaving Settings", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute({ key: "list", pathname: "/settings/hosts/host/agent-profiles" }, "host");
    settings.rememberSearch("agent-profiles:host", "Deep");
    settings.enterRoute(
      { key: "item", pathname: "/settings/hosts/host/agent-profiles/deep" },
      "host",
    );
    expect(settings.store.getState().searches["agent-profiles:host"]).toBe("Deep");
    expect(settings.store.getState().searches["agent-profiles:other"]).toBeUndefined();

    settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host");
    expect(settings.store.getState().searches).toEqual({});
  });
});

describe("Settings sidebar visit", () => {
  it("slides out once on content presentation and keeps the originating workspace across Settings routes", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };

    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(selectSettingsSidebarWorkspace(settings.store.getState())).toBeNull();

    settings.beginSidebarVisit(origin);
    const openingSelection = settings.getSidebarWorkspace();
    expect(openingSelection).toEqual(origin);

    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    expect(settings.presentContent()).toBe(true);
    expect(settings.presentContent()).toBe(false);
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.enterRoute({ key: "appearance", pathname: "/settings/appearance" }, "host");
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.enterRoute({ key: "workspace", pathname: "/h/host/workspace/workspace" }, "host");
    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(selectSettingsSidebarWorkspace(settings.store.getState())).toBeNull();
  });

  it("supports opening Settings from a non-workspace route without a workspace highlight", () => {
    const settings = createSettingsPresentation();
    settings.beginSidebarVisit(null);
    settings.enterRoute({ key: "root", pathname: "/settings" }, null);

    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(settings.presentContent()).toBe(true);
    expect(settings.presentContent()).toBe(false);
  });

  it("clears pending presentation and origin when leaving Settings before presentation or explicitly", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };

    settings.beginSidebarVisit(origin);
    settings.enterRoute({ key: "root", pathname: "/settings" }, "host");
    settings.enterRoute(null, "host");
    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(settings.presentContent()).toBe(false);

    settings.beginSidebarVisit(origin);
    settings.clearSidebarVisit();
    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(settings.presentContent()).toBe(false);
  });
});
