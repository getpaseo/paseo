import { describe, expect, it, vi } from "vitest";
import { createDesktopWindowOwner, type OwnedDesktopWindow } from "./desktop-window-owner.js";

interface Target {
  id: string;
}

interface FakeWindow extends OwnedDesktopWindow<Target> {
  setState(next: Partial<{ destroyed: boolean; visible: boolean; minimized: boolean }>): void;
  restore: ReturnType<typeof vi.fn<() => void>>;
  show: ReturnType<typeof vi.fn<() => void>>;
  focus: ReturnType<typeof vi.fn<() => void>>;
}

function harness() {
  const windows: FakeWindow[] = [];
  const launches: Array<{ initialRoute: string | null; restoreWindowState: boolean }> = [];
  const sent: Array<{ webContentsId: number; target: Target }> = [];
  let nextId = 1;
  let focused: FakeWindow | null = null;
  let closeWindow = (_id: number) => {};
  const owner = createDesktopWindowOwner<Target>({
    async create(input) {
      launches.push({
        initialRoute: input.initialRoute,
        restoreWindowState: input.restoreWindowState,
      });
      const id = nextId++;
      closeWindow = input.onClosed;
      const state = { destroyed: false, visible: true, minimized: false };
      const restore = vi.fn(() => {
        state.minimized = false;
      });
      const show = vi.fn(() => {
        state.visible = true;
      });
      const focus = vi.fn();
      const window: FakeWindow = {
        webContentsId: id,
        isDestroyed: () => state.destroyed,
        isVisible: () => state.visible,
        isMinimized: () => state.minimized,
        restore,
        show,
        focus,
        sendNavigation: (target) => sent.push({ webContentsId: id, target }),
        setState(next) {
          Object.assign(state, next);
        },
      };
      windows.push(window);
      input.onCreated(id);
      return window;
    },
    windows: () => windows,
    focusedWindow: () => focused,
    navigationRoute: (target) => `/agent/${target.id}`,
    deliverNavigation: (_id, target) => target,
  });
  return {
    owner,
    launches,
    sent,
    windows,
    setFocused: (window: FakeWindow | null) => {
      focused = window;
    },
    close: (id: number) => closeWindow(id),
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

  it("removes pending routing state when a window closes", async () => {
    const h = harness();
    await h.owner.openAdditional({ pendingProjectPath: "/project/a" });
    h.close(1);
    expect(h.owner.takePendingProject(1)).toBeNull();
  });

  it("opens a primary window on activation when no live windows exist", async () => {
    const h = harness();
    await h.owner.restoreWhenActivated();
    expect(h.launches).toEqual([{ initialRoute: null, restoreWindowState: true }]);

    h.windows[0].setState({ destroyed: true });
    await h.owner.restoreWhenActivated();
    expect(h.launches).toHaveLength(2);
  });

  it("shows and focuses an existing hidden window on activation without opening another", async () => {
    const h = harness();
    await h.owner.openPrimary();
    h.windows[0].setState({ visible: false });

    await h.owner.restoreWhenActivated();

    expect(h.launches).toHaveLength(1);
    expect(h.windows[0].restore).not.toHaveBeenCalled();
    expect(h.windows[0].show).toHaveBeenCalledTimes(1);
    expect(h.windows[0].focus).toHaveBeenCalledTimes(1);
  });

  it("restores, shows, and focuses a minimized window on activation", async () => {
    const h = harness();
    await h.owner.openPrimary();
    h.windows[0].setState({ visible: false, minimized: true });

    await h.owner.restoreWhenActivated();

    expect(h.launches).toHaveLength(1);
    expect(h.windows[0].restore).toHaveBeenCalledTimes(1);
    expect(h.windows[0].show).toHaveBeenCalledTimes(1);
    expect(h.windows[0].focus).toHaveBeenCalledTimes(1);
  });

  it("focuses a visible window on activation instead of restoring a minimized sibling", async () => {
    const h = harness();
    await h.owner.openPrimary();
    await h.owner.openAdditional();
    h.windows[0].setState({ visible: false, minimized: true });

    await h.owner.restoreWhenActivated();

    expect(h.windows[0].restore).not.toHaveBeenCalled();
    expect(h.windows[1].show).toHaveBeenCalledTimes(1);
    expect(h.windows[1].focus).toHaveBeenCalledTimes(1);
  });
});
