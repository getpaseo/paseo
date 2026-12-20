import { describe, expect, it } from "vitest";
import { createDesktopWindowOwner, type OwnedDesktopWindow } from "./desktop-window-owner.js";
import { createOwnedWindowRegistry } from "./owned-window-registry.js";

interface Target {
  id: string;
}

function harness(deferNavigation = false) {
  const windows: OwnedDesktopWindow<Target>[] = [];
  const launches: Array<{ initialRoute: string | null; restoreWindowState: boolean }> = [];
  const delivered: Target[] = [];
  const sent: Array<{ webContentsId: number; target: Target }> = [];
  const closedHandlers = new Map<number, (webContentsId: number) => void>();
  const registry = createOwnedWindowRegistry<OwnedDesktopWindow<Target>>({
    webContentsId: (window) => window.webContentsId,
    isDestroyed: (window) => window.isDestroyed(),
  });
  let nextId = 1;
  let focused: OwnedDesktopWindow<Target> | null = null;
  const makeWindow = (webContentsId: number): OwnedDesktopWindow<Target> => ({
    webContentsId,
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    restore: () => {},
    show: () => {},
    focus: () => {},
    sendNavigation: (target) => sent.push({ webContentsId, target }),
  });
  const addUnownedWindow = (webContentsId: number): OwnedDesktopWindow<Target> => {
    const window = makeWindow(webContentsId);
    windows.push(window);
    return window;
  };
  const owner = createDesktopWindowOwner<Target>({
    async create(input) {
      launches.push({
        initialRoute: input.initialRoute,
        restoreWindowState: input.restoreWindowState,
      });
      const id = nextId++;
      const window = makeWindow(id);
      windows.push(window);
      registry.add(window);
      closedHandlers.set(id, input.onClosed);
      input.onCreated(id);
      return window;
    },
    windows: () => registry.windows(),
    focusedWindow: () => registry.focused(focused),
    navigationRoute: (target) => (deferNavigation ? null : `/agent/${target.id}`),
    deliverNavigation: (_id, target) => {
      delivered.push(target);
      return deferNavigation ? null : target;
    },
  });
  return {
    owner,
    launches,
    sent,
    delivered,
    windows,
    addUnownedWindow,
    setFocused: (window: OwnedDesktopWindow<Target>) => {
      focused = window;
    },
    close: (id: number) => {
      registry.remove(id);
      closedHandlers.get(id)?.(id);
    },
  };
}

describe("desktop window owner", () => {
  it("restores only primary launches and routes pending projects per window", async () => {
    const h = harness();
    await h.owner.openPrimary({ pendingProjectPath: " /project/a " });
    await h.owner.openAdditional({ pendingProjectPath: "/project/b" });
    expect(h.launches).toEqual([
      { initialRoute: null, restoreWindowState: true },
      { initialRoute: null, restoreWindowState: false },
    ]);
    expect(h.owner.takePendingProject(1)).toBe("/project/a");
    expect(h.owner.takePendingProject(2)).toBe("/project/b");
  });

  it("queues targets that need renderer validation when creating a window", async () => {
    const h = harness(true);
    await h.owner.openOrFocusNavigation({ id: "plugin" });
    expect(h.launches).toEqual([{ initialRoute: null, restoreWindowState: true }]);
    expect(h.delivered).toEqual([{ id: "plugin" }]);
    expect(h.sent).toEqual([]);
  });

  it("focuses an existing window and delivers navigation through its inbox", async () => {
    const h = harness();
    await h.owner.openPrimary();
    h.setFocused(h.windows[0]);
    await h.owner.openOrFocusNavigation({ id: "agent-7" });
    expect(h.launches).toHaveLength(1);
    expect(h.sent).toEqual([{ webContentsId: 1, target: { id: "agent-7" } }]);
  });

  it("prefers the sender window when preferredWindow is specified", async () => {
    const h = harness();
    await h.owner.openPrimary();
    await h.owner.openAdditional();
    h.setFocused(h.windows[0]);

    await h.owner.openOrFocusNavigation({ id: "agent-9" }, { preferredWindow: h.windows[1] });
    expect(h.sent).toEqual([{ webContentsId: 2, target: { id: "agent-9" } }]);
  });

  it("accepts a preferred window wrapper matching an owned webContentsId", async () => {
    const h = harness();
    await h.owner.openPrimary();
    await h.owner.openAdditional();
    h.setFocused(h.windows[0]);

    const preferredWrapper = { ...h.windows[1] };
    await h.owner.openOrFocusNavigation({ id: "agent-10" }, { preferredWindow: preferredWrapper });
    expect(h.sent).toEqual([{ webContentsId: 2, target: { id: "agent-10" } }]);
  });

  it("removes pending routing state when a window closes", async () => {
    const h = harness();
    await h.owner.openAdditional({ pendingProjectPath: "/project/a" });
    h.close(1);
    expect(h.owner.takePendingProject(1)).toBeNull();
  });

  it("never selects a non app-owned popup as focused or fallback navigation target", async () => {
    const h = harness();
    await h.owner.openPrimary();
    const popup = h.addUnownedWindow(99);
    h.setFocused(popup);

    await h.owner.openOrFocusNavigation({ id: "agent-1" });

    expect(h.launches).toHaveLength(1);
    expect(h.sent).toEqual([{ webContentsId: 1, target: { id: "agent-1" } }]);
  });

  it("evicts closed app-owned windows from the registry", async () => {
    const h = harness();
    await h.owner.openPrimary();
    h.addUnownedWindow(99);
    h.close(1);
    h.setFocused(h.windows[0]);

    await h.owner.restoreWhenActivated();
    expect(h.launches).toEqual([
      { initialRoute: null, restoreWindowState: true },
      { initialRoute: null, restoreWindowState: true },
    ]);

    await h.owner.openOrFocusNavigation({ id: "agent-7" });
    expect(h.sent).toEqual([{ webContentsId: 2, target: { id: "agent-7" } }]);
  });

  it("restores the primary window on activation when no app-owned window is registered", async () => {
    const h = harness();

    await h.owner.restoreWhenActivated();

    expect(h.launches).toEqual([{ initialRoute: null, restoreWindowState: true }]);
  });

  it("creates a primary window instead of routing into a popup-only session", async () => {
    const h = harness();
    const popup = h.addUnownedWindow(99);
    h.setFocused(popup);

    await h.owner.openOrFocusNavigation({ id: "agent-3" });

    expect(h.launches).toEqual([{ initialRoute: "/agent/agent-3", restoreWindowState: true }]);
    expect(h.sent).toEqual([]);
  });

  it("keeps primary and additional app-owned windows selectable", async () => {
    const h = harness();
    await h.owner.openPrimary();
    await h.owner.openAdditional();
    const popup = h.addUnownedWindow(99);
    h.setFocused(popup);

    await h.owner.openOrFocusNavigation({ id: "agent-4" });
    expect(h.sent).toEqual([{ webContentsId: 1, target: { id: "agent-4" } }]);

    h.setFocused(h.windows[1]);
    await h.owner.openOrFocusNavigation({ id: "agent-5" });
    expect(h.sent).toEqual([
      { webContentsId: 1, target: { id: "agent-4" } },
      { webContentsId: 2, target: { id: "agent-5" } },
    ]);

    await h.owner.restoreWhenActivated();
    expect(h.launches).toHaveLength(2);
  });

  it("ignores a non app-owned preferred window", async () => {
    const h = harness();
    await h.owner.openPrimary();
    const popup = h.addUnownedWindow(99);

    await h.owner.openOrFocusNavigation({ id: "agent-6" }, { preferredWindow: popup });

    expect(h.sent).toEqual([{ webContentsId: 1, target: { id: "agent-6" } }]);
  });
});
