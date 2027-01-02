import { describe, expect, it, vi } from "vitest";
import {
  createNotificationOpenRouter,
  parseNotificationOpenTarget,
  type NotificationOpenTarget,
} from "./model";
import type { NotificationOpenSource, NotificationTap } from "./source";

class FakeSource implements NotificationOpenSource {
  listeners = new Set<(tap: NotificationTap) => void>();
  acknowledged: string[] = [];
  launchReads = 0;
  constructor(readonly launch: NotificationTap | null) {}
  subscribe(onTap: (tap: NotificationTap) => void) {
    this.listeners.add(onTap);
    return () => {
      this.listeners.delete(onTap);
    };
  }
  async takeLaunchTap() {
    this.launchReads++;
    return this.launch;
  }
  acknowledge(tap: NotificationTap) {
    this.acknowledged.push(tap.id);
  }
  tap(tap: NotificationTap) {
    for (const listener of this.listeners) listener(tap);
  }
}
const launch: NotificationTap = {
  id: "one",
  data: { serverId: "host", workspaceId: "stale", agentId: "agent" },
};
async function flush(iterations = 20) {
  for (let i = 0; i < iterations; i++) await Promise.resolve();
}

describe("notification open", () => {
  it.each([
    [undefined, null],
    [null, null],
    [[], null],
    [{ agentId: "a" }, null],
    [{ serverId: " " }, null],
    [{ serverId: " h " }, { kind: "host", serverId: "h" }],
    [
      { serverId: "h", agentId: "a" },
      { kind: "agent", serverId: "h", agentId: "a" },
    ],
    [
      { serverId: "h", workspaceId: "stale", agentId: "a" },
      { kind: "agent", serverId: "h", agentId: "a" },
    ],
    [
      { serverId: "h", workspaceId: "w", terminalId: "t", agentId: "a" },
      { kind: "terminal", serverId: "h", workspaceId: "w", terminalId: "t" },
    ],
    [{ kind: "plugin", serverId: "h", pluginId: "p" }, null],
    [{ kind: "plugin", serverId: "h", notificationId: "n" }, null],
    [
      {
        kind: "plugin",
        serverId: "h",
        pluginId: "ci",
        notificationId: "n-1",
        open: { type: "screen", screenId: "report", params: { id: "42" } },
        data: { buildId: 42 },
      },
      {
        kind: "plugin",
        serverId: "h",
        pluginId: "ci",
        notificationId: "n-1",
        open: { type: "screen", screenId: "report", params: { id: "42" } },
        data: { buildId: 42 },
      },
    ],
    [
      {
        kind: "plugin",
        serverId: "h",
        pluginId: "ci",
        notificationId: "n-redacted-agent",
        open: { type: "agent", agentId: "a-1" },
      },
      {
        kind: "plugin",
        serverId: "h",
        pluginId: "ci",
        notificationId: "n-redacted-agent",
        open: { type: "agent", agentId: "a-1" },
      },
    ],
    [
      { kind: "plugin", serverId: "h", pluginId: "ci", notificationId: "n-redacted-bare" },
      { kind: "plugin", serverId: "h", pluginId: "ci", notificationId: "n-redacted-bare" },
    ],
  ])("parses %j", (data, expected) => {
    expect(parseNotificationOpenTarget(data)).toEqual(expected);
  });

  function setup(
    whenReadyToNavigate = () => Promise.resolve(),
    options: {
      launch?: NotificationTap | null;
      openPlugin?: (
        target: Extract<NotificationOpenTarget, { kind: "plugin" }>,
      ) => void | Promise<void>;
    } = {},
  ) {
    const launchTap = options.launch === undefined ? launch : options.launch;
    const source = new FakeSource(launchTap);
    const agents: unknown[] = [];
    const routes: string[] = [];
    const terminals: unknown[] = [];
    const router = createNotificationOpenRouter({
      source,
      openAgent: (target) => {
        agents.push(target);
      },
      openTerminal: (target) => {
        terminals.push(target);
      },
      openRoute: (route) => {
        routes.push(route);
      },
      ...(options.openPlugin ? { openPlugin: options.openPlugin } : {}),
      whenReadyToNavigate,
    });
    return { source, agents, routes, terminals, router };
  }

  it("takes the launch tap once across remounts", async () => {
    const { source, agents, router } = setup();
    router.start()();
    const stop = router.start();
    await flush();
    expect(source.launchReads).toBe(1);
    expect(agents).toEqual([{ serverId: "host", agentId: "agent" }]);
    stop();
  });

  it("ignores listener replay of the launch tap after remount", async () => {
    const { source, agents, router } = setup();
    const stop = router.start();
    await flush();
    stop();
    const stopAgain = router.start();
    source.tap(launch);
    await flush();
    expect(agents).toEqual([{ serverId: "host", agentId: "agent" }]);
    expect(source.acknowledged).toEqual(["one"]);
    stopAgain();
  });

  it("waits for readiness before dispatch and acknowledgement", async () => {
    let ready = () => {};
    const readiness = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const { source, agents, router } = setup(() => readiness);
    const stop = router.start();
    await flush();
    expect(agents).toEqual([]);
    expect(source.acknowledged).toEqual([]);
    ready();
    await flush();
    expect(agents).toEqual([{ serverId: "host", agentId: "agent" }]);
    expect(source.acknowledged).toEqual(["one"]);
    stop();
  });

  it("acknowledges each distinct tap including invalid targets", async () => {
    const { source, agents, router } = setup();
    const stop = router.start();
    await flush();
    source.tap({ id: "two", data: { serverId: "host", agentId: "second" } });
    source.tap({ id: "invalid", data: undefined });
    await flush();
    expect(agents).toEqual([
      { serverId: "host", agentId: "agent" },
      { serverId: "host", agentId: "second" },
    ]);
    expect(source.acknowledged).toEqual(["one", "two", "invalid"]);
    stop();
  });

  it("dispatches terminals and hosts through their navigation capabilities", async () => {
    const { source, routes, terminals, router } = setup();
    const stop = router.start();
    source.tap({
      id: "terminal",
      data: { serverId: "host", workspaceId: "ws", terminalId: "term" },
    });
    source.tap({ id: "host", data: { serverId: "host" } });
    await flush();
    expect(routes).toEqual(["/h/host"]);
    expect(terminals).toEqual([
      { kind: "terminal", serverId: "host", workspaceId: "ws", terminalId: "term" },
    ]);
    stop();
  });

  it("serializes a slow plugin open before a later agent tap", async () => {
    let releasePlugin = () => {};
    const pluginGate = new Promise<void>((resolve) => {
      releasePlugin = resolve;
    });
    const events: string[] = [];
    const { source, agents, router } = setup(undefined, {
      launch: null,
      openPlugin: async (target) => {
        events.push(`plugin-start:${target.notificationId}`);
        await pluginGate;
        events.push(`plugin-end:${target.notificationId}`);
      },
    });
    const stop = router.start();

    source.tap({
      id: "plugin",
      data: { kind: "plugin", serverId: "host", pluginId: "p", notificationId: "n" },
    });
    source.tap({ id: "agent", data: { serverId: "host", agentId: "a" } });
    await flush();

    expect(events).toEqual(["plugin-start:n"]);
    expect(agents).toEqual([]);
    expect(source.acknowledged).toEqual([]);

    releasePlugin();
    await flush();

    expect(events).toEqual(["plugin-start:n", "plugin-end:n"]);
    expect(agents).toEqual([{ serverId: "host", agentId: "a" }]);
    expect(source.acknowledged).toEqual(["plugin", "agent"]);
    stop();
  });

  it("acknowledges taps and keeps draining after handler failures", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const source = new FakeSource(null);
      const agents: unknown[] = [];
      const router = createNotificationOpenRouter({
        source,
        openAgent: (target) => {
          if (target.agentId === "broken") {
            throw new Error("agent open failed");
          }
          agents.push(target);
        },
        openTerminal: () => {},
        openRoute: () => {},
        openPlugin: async () => {
          throw new Error("plugin open failed");
        },
        whenReadyToNavigate: () => Promise.resolve(),
      });
      const stop = router.start();

      source.tap({
        id: "plugin",
        data: { kind: "plugin", serverId: "host", pluginId: "p", notificationId: "n" },
      });
      source.tap({ id: "broken", data: { serverId: "host", agentId: "broken" } });
      source.tap({ id: "ok", data: { serverId: "host", agentId: "ok" } });
      await flush();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(source.acknowledged).toEqual(["plugin", "broken", "ok"]);
      expect(agents).toEqual([{ serverId: "host", agentId: "ok" }]);
      expect(unhandled).toEqual([]);
      stop();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
    }
  });

  it("acknowledges and continues when readiness fails for a tap", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let readinessChecks = 0;
      const source = new FakeSource(null);
      const agents: unknown[] = [];
      const router = createNotificationOpenRouter({
        source,
        openAgent: (target) => {
          agents.push(target);
        },
        openTerminal: () => {},
        openRoute: () => {},
        whenReadyToNavigate: async () => {
          readinessChecks++;
          if (readinessChecks === 1) {
            throw new Error("not ready");
          }
        },
      });
      const stop = router.start();

      source.tap({ id: "first", data: { serverId: "host", agentId: "first" } });
      source.tap({ id: "second", data: { serverId: "host", agentId: "second" } });
      await flush();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(source.acknowledged).toEqual(["first", "second"]);
      expect(agents).toEqual([{ serverId: "host", agentId: "second" }]);
      expect(unhandled).toEqual([]);
      stop();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
    }
  });

  it("deduplicates repeated tap ids while the first is still queued", async () => {
    let ready = () => {};
    const readiness = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const { source, agents, router } = setup(() => readiness, { launch: null });
    const stop = router.start();

    source.tap({ id: "same", data: { serverId: "host", agentId: "first" } });
    source.tap({ id: "same", data: { serverId: "host", agentId: "second" } });
    await flush();
    expect(agents).toEqual([]);

    ready();
    await flush();
    expect(agents).toEqual([{ serverId: "host", agentId: "first" }]);
    expect(source.acknowledged).toEqual(["same"]);
    stop();
  });

  it("keeps only the most recent handled ids", async () => {
    const { source, agents, router } = setup(undefined, { launch: null });
    const stop = router.start();

    for (let index = 0; index <= 200; index++) {
      source.tap({
        id: `tap-${index}`,
        data: { serverId: "host", agentId: `tap-${index}` },
      });
    }
    await flush(2000);
    expect(agents).toHaveLength(201);

    source.tap({ id: "tap-0", data: { serverId: "host", agentId: "tap-0" } });
    source.tap({ id: "tap-200", data: { serverId: "host", agentId: "tap-200" } });
    await flush();

    expect(agents).toHaveLength(202);
    expect(agents[agents.length - 1]).toEqual({ serverId: "host", agentId: "tap-0" });
    expect(source.acknowledged).toHaveLength(202);
    expect(source.acknowledged[source.acknowledged.length - 1]).toBe("tap-0");
    stop();
  });
});
