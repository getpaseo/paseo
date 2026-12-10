import { describe, expect, it } from "vitest";
import { createNotificationOpenRouter, parseNotificationOpenTarget } from "./model";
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
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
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
  ])("parses %j", (data, expected) => {
    expect(parseNotificationOpenTarget(data)).toEqual(expected);
  });

  function setup(
    whenReadyToNavigate = () => Promise.resolve(),
    prepareTarget?: Parameters<typeof createNotificationOpenRouter>[0]["prepareTarget"],
  ) {
    const source = new FakeSource(launch);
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
      prepareTarget,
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

  it("prepares the target before readiness settles and waits for preparation before dispatch", async () => {
    let ready = () => {};
    let finishPrepare = () => {};
    const prepared: unknown[] = [];
    const readiness = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const preparation = new Promise<void>((resolve) => {
      finishPrepare = resolve;
    });
    const { source, agents, router } = setup(
      () => readiness,
      (target) => {
        prepared.push(target);
        return preparation;
      },
    );
    const stop = router.start();
    await flush();
    expect(prepared).toEqual([{ kind: "agent", serverId: "host", agentId: "agent" }]);
    expect(agents).toEqual([]);

    ready();
    await flush();
    expect(agents).toEqual([]);
    expect(source.acknowledged).toEqual([]);

    finishPrepare();
    await flush();
    expect(agents).toEqual([{ serverId: "host", agentId: "agent" }]);
    expect(source.acknowledged).toEqual(["one"]);
    stop();
  });

  it("still dispatches and acknowledges when target preparation fails", async () => {
    const { source, agents, router } = setup(
      () => Promise.resolve(),
      async () => {
        throw new Error("cache unavailable");
      },
    );
    const stop = router.start();
    await flush();
    expect(agents).toEqual([{ serverId: "host", agentId: "agent" }]);
    expect(source.acknowledged).toEqual(["one"]);
    stop();
  });

  it("prepares overlapping taps in parallel while dispatching them in delivery order", async () => {
    let finishFirstPrepare = () => {};
    const prepared: string[] = [];
    const firstPreparation = new Promise<void>((resolve) => {
      finishFirstPrepare = resolve;
    });
    const { source, agents, router } = setup(
      () => Promise.resolve(),
      (target) => {
        if (target.kind !== "agent") return;
        prepared.push(target.agentId);
        return target.agentId === "agent" ? firstPreparation : Promise.resolve();
      },
    );
    const stop = router.start();
    await flush();
    source.tap({ id: "two", data: { serverId: "host", agentId: "second" } });
    await flush();
    expect(prepared).toEqual(["agent", "second"]);
    expect(agents).toEqual([]);
    expect(source.acknowledged).toEqual([]);

    finishFirstPrepare();
    await flush();
    expect(agents).toEqual([
      { serverId: "host", agentId: "agent" },
      { serverId: "host", agentId: "second" },
    ]);
    expect(source.acknowledged).toEqual(["one", "two"]);
    stop();
  });
});
