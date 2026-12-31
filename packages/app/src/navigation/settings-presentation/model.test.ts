import { describe, expect, it } from "vitest";
import { createSettingsPresentation, selectSettingsSidebarWorkspace } from "./model";
import {
  resolveHostEntryRoute,
  resolveRailHost,
  resolveSettingsEntryRoute,
} from "./settings-place";

const HOST_A = { serverId: "a" };
const HOST_B = { serverId: "b" };
const WORKSPACE = "/h/a/workspace/workspace";

describe("Settings last page", () => {
  function openedAt(
    settings: ReturnType<typeof createSettingsPresentation>,
    now: Partial<Parameters<typeof resolveSettingsEntryRoute>[0]> = {},
  ) {
    return resolveSettingsEntryRoute({
      lastPage: settings.store.getState().lastPage,
      hosts: [HOST_A, HOST_B],
      isHostOffline: false,
      hasKeyboard: true,
      ...now,
    });
  }

  it("opens on General until the user has been somewhere", () => {
    expect(openedAt(createSettingsPresentation())).toBe("/settings/general");
  });

  it("reopens the page the user left, on the app or a host, with its open item", () => {
    const settings = createSettingsPresentation();
    for (const page of ["/settings/appearance", "/settings/hosts/a/providers/claude"]) {
      settings.enterRoute(page);
      settings.enterRoute(WORKSPACE);
      settings.enterRoute("/settings");
      expect(openedAt(settings)).toBe(page);
    }
  });

  it("skips paths that only redirect and a profile that was never saved", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/a/agent-profiles");
    settings.enterRoute("/settings/hosts/a/new-agent-profile");
    settings.enterRoute("/settings/hosts/a");
    settings.enterRoute("/settings/hosts");
    expect(openedAt(settings)).toBe("/settings/hosts/a/agent-profiles");
  });

  it("falls back to General when the page's host is gone", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/a/providers");
    expect(openedAt(settings, { hosts: [HOST_B] })).toBe("/settings/general");
  });

  it("opens on Connection when the last page's host went offline", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/a/providers/claude");
    expect(openedAt(settings, { isHostOffline: true })).toBe("/settings/hosts/a/connection");
  });

  it("opens on General when the last page was Shortcuts and the keyboard is gone", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/shortcuts");
    expect(openedAt(settings)).toBe("/settings/shortcuts");
    expect(openedAt(settings, { hasKeyboard: false })).toBe("/settings/general");
  });

  it("opens each host on its own last page, and an unvisited or offline one on Connection", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/a/providers");
    settings.enterRoute("/settings/hosts/b/daemon");
    settings.enterRoute("/settings/appearance");
    const { lastHostPages } = settings.store.getState();
    const entry = (serverId: string, isOffline = false) =>
      resolveHostEntryRoute({ serverId, lastHostPages, isOffline });
    expect(entry("a")).toBe("/settings/hosts/a/providers");
    expect(entry("b")).toBe("/settings/hosts/b/daemon");
    expect(entry("c")).toBe("/settings/hosts/c/connection");
    expect(entry("a", true)).toBe("/settings/hosts/a/connection");
  });
});

describe("Settings open host", () => {
  function openHost(
    settings: ReturnType<typeof createSettingsPresentation>,
    hosts = [HOST_A, HOST_B],
  ) {
    return resolveRailHost(settings.store.getState().railHost, hosts);
  }

  it("shows a lone host's pages on arrival, and no host's when there are several", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/general");
    expect(openHost(settings, [HOST_A])).toBe("a");
    expect(openHost(settings)).toBeNull();
  });

  it("opens the host whose page is open, one at a time, and keeps it open on app pages", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/a/providers");
    expect(openHost(settings)).toBe("a");
    settings.enterRoute("/settings/hosts/b/daemon");
    expect(openHost(settings)).toBe("b");
    settings.enterRoute("/settings/appearance");
    expect(openHost(settings)).toBe("b");
  });

  it("stays closed while the user moves within Settings, and reopens on the next visit", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/a/providers");
    settings.closeRailHost();
    settings.enterRoute("/settings/hosts/a/providers/claude");
    settings.enterRoute("/settings/appearance");
    expect(openHost(settings, [HOST_A])).toBeNull();

    settings.enterRoute(WORKSPACE);
    settings.enterRoute("/settings/appearance");
    expect(openHost(settings, [HOST_A])).toBe("a");
  });

  it("closes a removed host", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/removed/connection");
    expect(openHost(settings)).toBeNull();
    expect(openHost(settings, [HOST_A])).toBe("a");
  });
});

describe("Settings sidebar presentation", () => {
  it("restores across replacements and rejects callbacks from older sidebars", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/general");
    const oldSidebar = settings.attachScroll("sidebar");
    oldSidebar.scrolled(246);
    settings.enterRoute("/settings/hosts/host/providers");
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
    settings.enterRoute("/settings/general");
    const sidebar = settings.attachScroll("sidebar");
    const list = settings.attachScroll("providers:host");
    sidebar.scrolled(246);
    list.scrolled(90);
    expect(settings.attachScroll("sidebar").offset).toBe(246);
    expect(settings.attachScroll("providers:host").offset).toBe(90);
  });

  it("resets on leaving Settings and rejects callbacks from a previous visit", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/general");
    const previousVisit = settings.attachScroll("sidebar");
    previousVisit.scrolled(246);
    settings.enterRoute("/h/host/workspace/workspace");
    settings.enterRoute("/settings/general");
    previousVisit.scrolled(246);
    expect(settings.attachScroll("sidebar").offset).toBe(0);
  });

  it("leaves a list opened beside an item unplaced until that item's row is scrolled to", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/host/projects/far");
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
    settings.enterRoute("/settings/hosts/host/projects/far");
    const list = settings.attachScroll("projects:host", "far");
    list.scrolled(0);
    expect(list.isPlaced).toBe(false);
  });

  it("keeps where the user scrolled before the marked row arrived", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/host/projects/far");
    settings.attachScroll("projects:host", "far").scrolled(90);
    const list = settings.attachScroll("projects:host", "far");
    expect(list.isPlaced).toBe(true);
    expect(list.offset).toBe(90);
  });

  it("places a list whose marked row already shows at its top", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/host/projects/near");
    const list = settings.attachScroll("projects:host", "near");
    list.reveal(0);
    expect(list.isPlaced).toBe(true);
  });

  it("keeps a list the user has seen where it is", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/host/projects");
    expect(settings.attachScroll("projects:host").isPlaced).toBe(true);
    expect(settings.attachScroll("projects:host", "far").isPlaced).toBe(true);

    settings.attachScroll("providers:host", "missing");
    // Another item opened by hand, so the list stays put.
    expect(settings.attachScroll("providers:host", "codex").isPlaced).toBe(true);
  });

  it("keeps the same row on top when the title over a list changes size", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/host/projects");
    const alone = settings.attachScroll("projects:host");
    alone.startsAt(120);
    alone.scrolled(300);

    const besideItem = settings.attachScroll("projects:host", "far");
    besideItem.startsAt(16);
    expect(besideItem.offset).toBe(196);
    besideItem.scrolled(250);

    const aloneAgain = settings.attachScroll("projects:host");
    aloneAgain.startsAt(120);
    expect(aloneAgain.offset).toBe(354);
  });

  it("keeps a list at its top when the title over it changes size", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/host/projects/near");
    settings.attachScroll("projects:host").startsAt(16);
    const alone = settings.attachScroll("projects:host");
    alone.startsAt(120);
    expect(alone.offset).toBe(0);
  });

  it("opens a list beside an item afresh on the next visit to Settings", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/general");
    settings.attachScroll("projects:host");
    settings.enterRoute("/h/host/workspace/workspace");
    settings.enterRoute("/settings/hosts/host/projects/far");
    expect(settings.attachScroll("projects:host", "far").isPlaced).toBe(false);
  });

  it("remembers list search per list across Settings routes and resets on leaving Settings", () => {
    const settings = createSettingsPresentation();
    settings.enterRoute("/settings/hosts/host/agent-profiles");
    settings.rememberSearch("agent-profiles:host", "Deep");
    settings.enterRoute("/settings/hosts/host/agent-profiles/deep");
    expect(settings.store.getState().searches["agent-profiles:host"]).toBe("Deep");
    expect(settings.store.getState().searches["agent-profiles:other"]).toBeUndefined();

    settings.enterRoute("/h/host/workspace/workspace");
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

    settings.enterRoute("/settings");
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    expect(settings.presentContent()).toBe(true);
    expect(settings.presentContent()).toBe(false);
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.enterRoute("/settings/appearance");
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.enterRoute("/settings");
    expect(settings.getSidebarWorkspace()).toBe(openingSelection);

    settings.enterRoute("/h/host/workspace/workspace");
    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(selectSettingsSidebarWorkspace(settings.store.getState())).toBeNull();
  });

  it("supports opening Settings from a non-workspace route without a workspace highlight", () => {
    const settings = createSettingsPresentation();
    settings.beginSidebarVisit(null);
    settings.enterRoute("/settings");

    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(settings.presentContent()).toBe(true);
    expect(settings.presentContent()).toBe(false);
  });

  it("clears pending presentation and origin when leaving Settings before presentation or explicitly", () => {
    const settings = createSettingsPresentation();
    const origin = { serverId: "host", workspaceId: "workspace" };

    settings.beginSidebarVisit(origin);
    settings.enterRoute("/settings");
    settings.enterRoute(null);
    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(settings.presentContent()).toBe(false);

    settings.beginSidebarVisit(origin);
    settings.clearSidebarVisit();
    expect(settings.getSidebarWorkspace()).toBeNull();
    expect(settings.presentContent()).toBe(false);
  });
});
