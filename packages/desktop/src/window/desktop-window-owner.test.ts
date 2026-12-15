import { describe, expect, it } from "vitest";
import { createExternalUrlOpener } from "../features/opener.js";
import { createDesktopWindowOwner, type OwnedDesktopWindow } from "./desktop-window-owner.js";

interface Target {
  id: string;
}

function harness(beforePrimary?: Promise<void>, beforePrimaryLoad?: Promise<void>) {
  const windows: OwnedDesktopWindow<Target>[] = [];
  const launches: Array<{ initialRoute: string | null; restoreWindowState: boolean }> = [];
  const sent: Array<{ webContentsId: number; target: Target }> = [];
  let nextId = 1;
  let focused: OwnedDesktopWindow<Target> | null = null;
  let closeWindow = (_id: number) => {};
  const owner = createDesktopWindowOwner<Target>({
    async create(input) {
      launches.push({
        initialRoute: input.initialRoute,
        restoreWindowState: input.restoreWindowState,
      });
      if (input.restoreWindowState && beforePrimary) await beforePrimary;
      const id = nextId++;
      closeWindow = input.onClosed;
      const window: OwnedDesktopWindow<Target> = {
        webContentsId: id,
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        restore: () => {},
        show: () => {},
        focus: () => {},
        sendNavigation: (target) => sent.push({ webContentsId: id, target }),
      };
      windows.push(window);
      input.onCreated(id);
      if (input.restoreWindowState) await beforePrimaryLoad;
      return window;
    },
    windows: () => windows,
    focusedWindow: () => focused,
    navigationRoute: (target) => (target.id === "workspace-path" ? null : `/agent/${target.id}`),
    deliverNavigation: (_id, target) => target,
  });
  return {
    owner,
    launches,
    sent,
    windows,
    setFocused: (window: OwnedDesktopWindow<Target>) => {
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

  it("does not replay a cold-launch workspace link after a newer opener activation", async () => {
    const load = Promise.withResolvers<void>();
    const h = harness(undefined, load.promise);
    const startup = { id: "workspace-path" };
    const newer = { id: "/repo/newer-checkout" };
    const opener = createExternalUrlOpener({
      trustedOrigin: "paseo://app",
      policy: { authorize: async () => false },
      openExternal: async () => {
        throw new Error("Expected an internal link");
      },
      openInternal: async (target) => {
        if (target.kind !== "workspace-path") throw new Error("Expected a workspace link");
        await h.owner.openOrFocusNavigation(
          { id: target.target.path },
          { preferredWindow: h.windows[0] },
        );
      },
    });
    h.owner.queueStartupNavigation(startup);
    const creation = h.owner.openStartupWindow(null);
    const expected = [{ webContentsId: 1, target: newer }];
    try {
      expect(
        await opener.open("paseo://h/srv_test/open-workspace?path=%2Frepo%2Fnewer-checkout"),
      ).toBe(true);
      expect(h.sent).toEqual(expected);
    } finally {
      load.resolve();
      await h.owner.deliverStartupNavigation(await creation);
    }
    expect(h.sent).toEqual(expected);
  });

  it("delivers a deferred workspace link to its primary window even if a project window gains focus", async () => {
    const creation = Promise.withResolvers<void>();
    const h = harness(creation.promise);
    const target = { id: "workspace-path" };
    h.owner.queueStartupNavigation(target);
    const pending = h.owner.openStartupWindow(null);

    await h.owner.openAdditional({ pendingProjectPath: "/project/other" });
    const projectWindow = h.windows[0];
    h.setFocused(projectWindow);
    creation.resolve();
    await h.owner.deliverStartupNavigation(await pending);

    const primaryWindow = h.windows[1];
    expect(h.sent).toEqual([{ webContentsId: primaryWindow.webContentsId, target }]);
    expect(h.owner.takePendingProject(projectWindow.webContentsId)).toBe("/project/other");
  });

  it.each(["workspace-path", "agent-7"])(
    "shares cold window creation and delivers only the newer link when %s arrives first",
    async (first) => {
      const creation = Promise.withResolvers<void>();
      const h = harness(creation.promise);
      const latest = { id: first === "workspace-path" ? "agent-7" : "workspace-path" };
      const earlier = h.owner.openOrFocusNavigation({ id: first });
      const later = h.owner.openOrFocusNavigation(latest);
      creation.resolve();
      await Promise.all([earlier, later]);

      expect(h.launches).toEqual([
        {
          initialRoute: first === "workspace-path" ? null : "/agent/agent-7",
          restoreWindowState: true,
        },
      ]);
      expect(h.sent).toEqual([{ webContentsId: 1, target: latest }]);
    },
  );

  it("removes pending routing state when a window closes", async () => {
    const h = harness();
    await h.owner.openAdditional({ pendingProjectPath: "/project/a" });
    h.close(1);
    expect(h.owner.takePendingProject(1)).toBeNull();
  });
});
