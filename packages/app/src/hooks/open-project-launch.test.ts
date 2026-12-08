import { describe, expect, it } from "vitest";
import {
  canChooseOpenProjectHost,
  createOpenProjectLaunchCoordinator,
  getOpenProjectTargetServerId,
  type OpenProjectChooseHost,
  type OpenProjectLaunchState,
} from "./open-project-launch";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("canChooseOpenProjectHost", () => {
  it("waits while startup is still waiting for host sources even if a remote host already loaded", () => {
    expect(
      canChooseOpenProjectHost({
        isWaitingForHost: true,
        daemonStartIsRunning: false,
        startupBlocker: { kind: "none" },
      }),
    ).toBe(false);
  });

  it("waits while a managed daemon startup error is shown for Retry", () => {
    expect(
      canChooseOpenProjectHost({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        startupBlocker: { kind: "managed-daemon-error", message: "EADDRINUSE" },
      }),
    ).toBe(false);
  });

  it("waits while a managed daemon Retry is running even when another host clears the splash blocker", () => {
    expect(
      canChooseOpenProjectHost({
        isWaitingForHost: false,
        daemonStartIsRunning: true,
        startupBlocker: { kind: "none" },
      }),
    ).toBe(false);
  });

  it("allows choosing a host once startup and daemon start have settled without a blocker", () => {
    expect(
      canChooseOpenProjectHost({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        startupBlocker: { kind: "none" },
      }),
    ).toBe(true);
  });
});

describe("createOpenProjectLaunchCoordinator", () => {
  it("keeps the pending folder across a startup failure and adds it after Retry succeeds", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const chooserCalls: string[] = [];
    const addedPaths: string[] = [];
    const chooseHost: OpenProjectChooseHost = ({ title, onChooseHost }) => {
      chooserCalls.push(title);
      onChooseHost("local-host");
    };
    const openProject = async (path: string) => {
      addedPaths.push(path);
    };

    coordinator.queuePath("  C:\\Projects\\demo  ");

    // Startup fails and shows the Retry error screen: must not consume the pending path.
    coordinator.sync({
      canChooseHost: canChooseOpenProjectHost({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        startupBlocker: { kind: "managed-daemon-error", message: "failed to bind" },
      }),
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(chooserCalls).toEqual([]);
    expect(coordinator.getState()).toMatchObject({
      kind: "awaiting-host",
      path: "C:\\Projects\\demo",
    });

    // User clicks Retry: daemon is starting again.
    coordinator.sync({
      canChooseHost: canChooseOpenProjectHost({
        isWaitingForHost: false,
        daemonStartIsRunning: true,
        startupBlocker: { kind: "managed-daemon-starting" },
      }),
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(chooserCalls).toEqual([]);

    // Retry succeeds and adds local-host; chooser selects it, then waits for connection.
    coordinator.sync({
      canChooseHost: canChooseOpenProjectHost({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        startupBlocker: { kind: "none" },
      }),
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(chooserCalls).toEqual(["Choose host"]);
    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("local-host");
    expect(addedPaths).toEqual([]);

    // Host connects: project is added once.
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost,
      openProject,
    });
    await flushMicrotasks();
    expect(addedPaths).toEqual(["C:\\Projects\\demo"]);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });

  it("does not duplicate addProject on mid-flight disconnect and reconnect or duplicate syncs", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const deferred = createDeferred<void>();
    const addedPaths: string[] = [];

    coordinator.queuePath("/repo/app");
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => onChooseHost("host-1"),
      openProject: async () => undefined,
    });

    const openProjectFirst = (path: string) => {
      addedPaths.push(path);
      return deferred.promise;
    };

    // Connects and dispatches addProject once.
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject: openProjectFirst,
    });
    expect(addedPaths).toEqual(["/repo/app"]);
    expect(coordinator.getState().kind).toBe("submitting");

    // Duplicate sync with a new openProject callback while in flight does not re-send.
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });

    // Disconnect and reconnect while still in flight does not re-send.
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: () => undefined,
      openProject: openProjectFirst,
    });
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject: openProjectFirst,
    });
    expect(addedPaths).toEqual(["/repo/app"]);

    // After the original call settles, a later reconnect also does not re-send.
    deferred.resolve(undefined);
    await flushMicrotasks();
    expect(coordinator.getState()).toEqual({ kind: "idle" });

    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: () => undefined,
      openProject: openProjectFirst,
    });
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject: openProjectFirst,
    });
    expect(addedPaths).toEqual(["/repo/app"]);
  });

  it("clears the request if addProject rejects so a later reconnect does not re-add it", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const deferred = createDeferred<void>();
    const addedPaths: string[] = [];

    coordinator.queuePath("/repo/rejected");
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => onChooseHost("host-1"),
      openProject: async () => undefined,
    });

    const openProject = (path: string) => {
      addedPaths.push(path);
      return deferred.promise;
    };

    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject,
    });
    expect(addedPaths).toEqual(["/repo/rejected"]);

    deferred.reject(new Error("transport closed"));
    await flushMicrotasks();
    expect(coordinator.getState()).toEqual({ kind: "idle" });

    // Reconnecting later must not re-run addProject for the failed launch request.
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject,
    });
    expect(addedPaths).toEqual(["/repo/rejected"]);
  });

  it("opens the chooser only once across repeated sync calls while waiting for user choice", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const pickHandlers: Array<(serverId: string) => void> = [];
    const chooseHost: OpenProjectChooseHost = ({ onChooseHost }) => {
      pickHandlers.push(onChooseHost);
    };

    coordinator.queuePath("/repo/multi-host");
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost,
      openProject: async () => undefined,
    });
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost,
      openProject: async () => undefined,
    });

    expect(pickHandlers).toHaveLength(1);
    expect(coordinator.getState().kind).toBe("choosing-host");
    expect(getOpenProjectTargetServerId(coordinator.getState())).toBeNull();

    pickHandlers[0]?.("chosen-host");
    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("chosen-host");
  });

  it("ignores blank paths and preserves a newer queued path when an older request finishes", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const seenStates: OpenProjectLaunchState["kind"][] = [];
    const unsubscribe = coordinator.subscribe(() => {
      seenStates.push(coordinator.getState().kind);
    });

    coordinator.queuePath("   ");
    expect(coordinator.getState()).toEqual({ kind: "idle" });
    expect(seenStates).toEqual([]);

    const firstDeferred = createDeferred<void>();
    const addedPaths: string[] = [];

    coordinator.queuePath("/repo/first");
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => onChooseHost("host-1"),
      openProject: async () => undefined,
    });
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject: (path) => {
        addedPaths.push(path);
        return firstDeferred.promise;
      },
    });

    // Queue a second path before the first settles.
    coordinator.queuePath("/repo/second");
    firstDeferred.resolve(undefined);
    await flushMicrotasks();

    expect(coordinator.getState()).toMatchObject({
      kind: "awaiting-host",
      path: "/repo/second",
    });

    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => onChooseHost("host-1"),
      openProject: async () => undefined,
    });
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    await flushMicrotasks();

    expect(addedPaths).toEqual(["/repo/first", "/repo/second"]);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
    unsubscribe();
  });

  it("ignores a stale chooser callback after a newer path replaces it", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const pickHandlers: Array<(serverId: string) => void> = [];

    coordinator.queuePath("/repo/stale");
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        pickHandlers.push(onChooseHost);
      },
      openProject: async () => undefined,
    });

    coordinator.queuePath("/repo/fresh");
    pickHandlers[0]?.("old-host");

    expect(coordinator.getState()).toMatchObject({
      kind: "awaiting-host",
      path: "/repo/fresh",
    });
  });

  it("ignores a duplicate chooser callback after the request has moved on", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const pickHandlers: Array<(serverId: string) => void> = [];

    coordinator.queuePath("/repo/once");
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        pickHandlers.push(onChooseHost);
      },
      openProject: async () => undefined,
    });

    pickHandlers[0]?.("host-a");
    pickHandlers[0]?.("host-b");

    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("host-a");
  });

  it("does not clear a newer submitting request when an earlier submission settles", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const first = createDeferred<void>();
    const second = createDeferred<void>();

    coordinator.queuePath("/repo/first");
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => onChooseHost("host-1"),
      openProject: async () => undefined,
    });
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject: () => first.promise,
    });

    coordinator.queuePath("/repo/second");
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => onChooseHost("host-2"),
      openProject: async () => undefined,
    });
    coordinator.sync({
      canChooseHost: true,
      isHostConnected: true,
      chooseHost: () => undefined,
      openProject: () => second.promise,
    });

    first.resolve(undefined);
    await flushMicrotasks();

    expect(coordinator.getState()).toMatchObject({
      kind: "submitting",
      serverId: "host-2",
      path: "/repo/second",
    });

    second.resolve(undefined);
    await flushMicrotasks();
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });
});
