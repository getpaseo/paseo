import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { describe, expect, it } from "vitest";
import {
  createOpenProjectLaunchCoordinator,
  getOpenProjectTargetServerId,
  isDaemonConnectionLostError,
  resolveOpenProjectHostChoiceMode,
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

describe("resolveOpenProjectHostChoiceMode", () => {
  it("waits while startup is still waiting for host sources even if a remote host already loaded", () => {
    expect(
      resolveOpenProjectHostChoiceMode({
        isWaitingForHost: true,
        daemonStartIsRunning: false,
        hasDaemonStartError: false,
        startupBlocker: { kind: "none" },
      }),
    ).toBe("wait");
  });

  it("waits while a managed daemon startup error is shown for Retry", () => {
    expect(
      resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        hasDaemonStartError: true,
        startupBlocker: { kind: "managed-daemon-error", message: "EADDRINUSE" },
      }),
    ).toBe("wait");
  });

  it("requires explicit host choice when the managed daemon failed at startup while another host is online", () => {
    expect(
      resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        hasDaemonStartError: true,
        startupBlocker: { kind: "none" },
      }),
    ).toBe("explicit");
  });

  it("waits while a managed daemon Retry is running even when another host clears the splash blocker", () => {
    expect(
      resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: true,
        hasDaemonStartError: false,
        startupBlocker: { kind: "none" },
      }),
    ).toBe("wait");
  });

  it("waits when a startup blocker is active even without a daemon start error", () => {
    expect(
      resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        hasDaemonStartError: false,
        startupBlocker: { kind: "managed-daemon-starting" },
      }),
    ).toBe("wait");
  });

  it("allows automatic single-host selection once startup and daemon start settle without errors or blockers", () => {
    expect(
      resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        hasDaemonStartError: false,
        startupBlocker: { kind: "none" },
      }),
    ).toBe("auto");
  });
});

describe("isDaemonConnectionLostError", () => {
  it("matches DaemonConnectionError with DAEMON_CONNECTION_LOST", () => {
    expect(
      isDaemonConnectionLostError(
        new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"),
      ),
    ).toBe(true);
    expect(
      isDaemonConnectionLostError(
        new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST", {
          outcome: "unknown",
        }),
      ),
    ).toBe(true);
  });

  it("rejects timeouts and non-connection errors", () => {
    expect(
      isDaemonConnectionLostError(new DaemonConnectionError("Timed out", "DAEMON_REQUEST_TIMEOUT")),
    ).toBe(false);
    expect(isDaemonConnectionLostError(new Error("Directory not found"))).toBe(false);
  });
});

describe("createOpenProjectLaunchCoordinator", () => {
  it("keeps the pending folder across a startup failure and adds it after Retry succeeds", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const chooserCalls: Array<{ title: string; requireExplicitChoice: boolean }> = [];
    const addedPaths: string[] = [];
    const chooseHost: OpenProjectChooseHost = ({
      title,
      requireExplicitChoice = false,
      onChooseHost,
    }) => {
      chooserCalls.push({ title, requireExplicitChoice });
      onChooseHost("local-host");
      return true;
    };
    const openProject = async (path: string) => {
      addedPaths.push(path);
    };

    coordinator.queuePath("  C:\\Projects\\demo  ");

    // Startup fails and shows the Retry error screen: must not consume the pending path.
    coordinator.sync({
      hostChoiceMode: resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        hasDaemonStartError: true,
        startupBlocker: { kind: "managed-daemon-error", message: "failed to bind" },
      }),
      hasHosts: false,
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
      hostChoiceMode: resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: true,
        hasDaemonStartError: false,
        startupBlocker: { kind: "managed-daemon-starting" },
      }),
      hasHosts: false,
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(chooserCalls).toEqual([]);

    // Retry succeeds and adds local-host; chooser selects it automatically, then waits for connection.
    coordinator.sync({
      hostChoiceMode: resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        hasDaemonStartError: false,
        startupBlocker: { kind: "none" },
      }),
      hasHosts: true,
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(chooserCalls).toEqual([{ title: "Choose host", requireExplicitChoice: false }]);
    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("local-host");
    expect(addedPaths).toEqual([]);

    // Host connects: project is added once.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost,
      openProject,
    });
    await flushMicrotasks();
    expect(addedPaths).toEqual(["C:\\Projects\\demo"]);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });

  it("opens the chooser explicitly when local daemon failed while a remote host is online, and never double-submits if local recovers", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const chooserCalls: Array<{ requireExplicitChoice: boolean }> = [];
    const pickHandlers: Array<(serverId: string) => void> = [];
    const addedPaths: string[] = [];

    coordinator.queuePath("C:\\Projects\\local-failed");
    coordinator.sync({
      hostChoiceMode: resolveOpenProjectHostChoiceMode({
        isWaitingForHost: false,
        daemonStartIsRunning: false,
        hasDaemonStartError: true,
        startupBlocker: { kind: "none" },
      }),
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ requireExplicitChoice = false, onChooseHost }) => {
        chooserCalls.push({ requireExplicitChoice });
        pickHandlers.push(onChooseHost);
        return true;
      },
      openProject: async () => undefined,
    });

    expect(chooserCalls).toEqual([{ requireExplicitChoice: true }]);
    expect(coordinator.getState().kind).toBe("choosing-host");

    // Local daemon recovers while the chooser is open: must not re-open chooser or auto-submit.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => {
        chooserCalls.push({ requireExplicitChoice: false });
        return true;
      },
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    expect(chooserCalls).toHaveLength(1);
    expect(addedPaths).toEqual([]);

    // User explicitly picks the remote host: submitted once.
    pickHandlers[0]?.("remote-host");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    await flushMicrotasks();
    expect(addedPaths).toEqual(["C:\\Projects\\local-failed"]);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });

  it("opens Add Host once when no hosts exist and resumes once a host is added and connected", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    let addHostOpenCount = 0;
    const addedPaths: string[] = [];
    let availableHosts: string[] = [];

    const chooseHost: OpenProjectChooseHost = ({ onChooseHost }) => {
      if (availableHosts.length === 0) {
        addHostOpenCount += 1;
        return false;
      }
      onChooseHost(availableHosts[0]);
      return true;
    };
    const openProject = async (path: string) => {
      addedPaths.push(path);
    };

    coordinator.queuePath("C:\\Projects\\manual-host");

    // No hosts saved and built-in daemon disabled: opens Add Host once, then waits.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: false,
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(addHostOpenCount).toBe(1);
    expect(coordinator.getState()).toMatchObject({
      kind: "awaiting-first-host",
      path: "C:\\Projects\\manual-host",
    });

    // Repeated syncs while still without hosts must not re-open Add Host in a loop.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: false,
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(addHostOpenCount).toBe(1);

    // User adds a host via Add Host, but startup blocker is momentarily active -> still waits.
    availableHosts = ["manual-1"];
    coordinator.sync({
      hostChoiceMode: "wait",
      hasHosts: true,
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(coordinator.getState().kind).toBe("awaiting-first-host");

    // Host is available and ready: coordinator picks it and waits for connection.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost,
      openProject,
    });
    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("manual-1");
    expect(addedPaths).toEqual([]);

    // Host connects: folder is added once.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost,
      openProject,
    });
    await flushMicrotasks();
    expect(addedPaths).toEqual(["C:\\Projects\\manual-host"]);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });

  it("drops the pending folder when Add Host is dismissed so a later host addition does not auto-submit it", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const dismissHandlers: Array<() => void> = [];
    let chooseHostCalls = 0;

    coordinator.queuePath("C:\\Projects\\dismissed-add-host");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: false,
      isHostConnected: false,
      chooseHost: ({ onDismiss }) => {
        chooseHostCalls += 1;
        if (onDismiss) {
          dismissHandlers.push(onDismiss);
        }
        return false;
      },
      openProject: async () => undefined,
    });

    expect(chooseHostCalls).toBe(1);
    expect(coordinator.getState().kind).toBe("awaiting-first-host");

    // User closes Add Host without adding a host.
    dismissHandlers[0]?.();
    expect(coordinator.getState()).toEqual({ kind: "idle" });

    // Later, user adds a host for an unrelated reason -> old folder must not be submitted.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => {
        chooseHostCalls += 1;
        return true;
      },
      openProject: async () => undefined,
    });
    expect(chooseHostCalls).toBe(1);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });

  it("opens the multi-host chooser once multiple hosts appear after awaiting the first host", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const pickHandlers: Array<(serverId: string) => void> = [];
    const seenExplicitFlags: boolean[] = [];

    coordinator.queuePath("/repo/multi-after-first");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: false,
      isHostConnected: false,
      chooseHost: () => false,
      openProject: async () => undefined,
    });
    expect(coordinator.getState().kind).toBe("awaiting-first-host");

    coordinator.sync({
      hostChoiceMode: "explicit",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost, requireExplicitChoice = false }) => {
        seenExplicitFlags.push(requireExplicitChoice);
        pickHandlers.push(onChooseHost);
        return true;
      },
      openProject: async () => undefined,
    });
    expect(seenExplicitFlags).toEqual([true]);
    expect(pickHandlers).toHaveLength(1);
    expect(coordinator.getState().kind).toBe("choosing-host");

    pickHandlers[0]?.("host-2");
    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("host-2");
  });

  it("clears pending state when the multi-host chooser is dismissed without choosing", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const dismissHandlers: Array<() => void> = [];

    coordinator.queuePath("/repo/dismissed");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onDismiss }) => {
        if (onDismiss) {
          dismissHandlers.push(onDismiss);
        }
        return true;
      },
      openProject: async () => undefined,
    });
    expect(coordinator.getState().kind).toBe("choosing-host");

    dismissHandlers[0]?.();
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });

  it("ignores a stale chooser dismiss callback after a newer path replaces it", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const dismissHandlers: Array<() => void> = [];

    coordinator.queuePath("/repo/first");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onDismiss }) => {
        if (onDismiss) {
          dismissHandlers.push(onDismiss);
        }
        return true;
      },
      openProject: async () => undefined,
    });

    coordinator.queuePath("/repo/second");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: () => true,
      openProject: async () => undefined,
    });

    dismissHandlers[0]?.();
    expect(coordinator.getState()).toMatchObject({
      kind: "choosing-host",
      path: "/repo/second",
    });
  });

  it("ignores a dismiss callback after the chooser already selected a host", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const pickHandlers: Array<(serverId: string) => void> = [];
    const dismissHandlers: Array<() => void> = [];

    coordinator.queuePath("/repo/picked-then-dismissed");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost, onDismiss }) => {
        pickHandlers.push(onChooseHost);
        if (onDismiss) {
          dismissHandlers.push(onDismiss);
        }
        return true;
      },
      openProject: async () => undefined,
    });

    pickHandlers[0]?.("host-1");
    dismissHandlers[0]?.();
    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("host-1");
  });

  it("does not duplicate addProject on mid-flight disconnect and reconnect or duplicate syncs", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const deferred = createDeferred<void>();
    const addedPaths: string[] = [];

    coordinator.queuePath("/repo/app");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });

    const openProjectFirst = (path: string) => {
      addedPaths.push(path);
      return deferred.promise;
    };

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: openProjectFirst,
    });
    expect(addedPaths).toEqual(["/repo/app"]);
    expect(coordinator.getState().kind).toBe("submitting");

    // Duplicate sync with a new openProject callback while in flight does not re-send.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });

    // Disconnect and reconnect while still in flight does not re-send.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: () => true,
      openProject: openProjectFirst,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: openProjectFirst,
    });
    expect(addedPaths).toEqual(["/repo/app"]);

    // After the original call settles, a later reconnect also does not re-send.
    deferred.resolve(undefined);
    await flushMicrotasks();
    expect(coordinator.getState()).toEqual({ kind: "idle" });

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: () => true,
      openProject: openProjectFirst,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: openProjectFirst,
    });
    expect(addedPaths).toEqual(["/repo/app"]);
  });

  it("retries once on reconnect after a DAEMON_CONNECTION_LOST drop when disconnect arrives after rejection", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const firstAttempt = createDeferred<void>();
    const addedPaths: string[] = [];

    coordinator.queuePath("/repo/dropped-before-offline");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: (path) => {
        addedPaths.push(path);
        return firstAttempt.promise;
      },
    });
    expect(addedPaths).toEqual(["/repo/dropped-before-offline"]);

    // Transport drops and rejects BEFORE React renders isHostConnected=false.
    firstAttempt.reject(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"));
    await flushMicrotasks();
    expect(coordinator.getState()).toMatchObject({
      kind: "awaiting-reconnect",
      serverId: "host-1",
      path: "/repo/dropped-before-offline",
    });
    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("host-1");

    // Stale connected sync must not spin-retry or leave awaiting-reconnect before disconnect.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    expect(addedPaths).toEqual(["/repo/dropped-before-offline"]);
    expect(coordinator.getState().kind).toBe("awaiting-reconnect");

    // Disconnect observed -> transitions to awaiting-connection.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    expect(coordinator.getState().kind).toBe("awaiting-connection");

    // Host reconnects -> retries once and clears to idle.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    await flushMicrotasks();
    expect(addedPaths).toEqual(["/repo/dropped-before-offline", "/repo/dropped-before-offline"]);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });

  it("retries once on reconnect after DAEMON_CONNECTION_LOST when disconnect was already observed", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const firstAttempt = createDeferred<void>();
    const addedPaths: string[] = [];

    coordinator.queuePath("/repo/dropped-after-offline");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: (path) => {
        addedPaths.push(path);
        return firstAttempt.promise;
      },
    });

    // Disconnect observed BEFORE the promise rejects.
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: () => true,
      openProject: async () => undefined,
    });

    firstAttempt.reject(
      new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST", {
        outcome: "unknown",
      }),
    );
    await flushMicrotasks();
    expect(coordinator.getState()).toMatchObject({
      kind: "awaiting-connection",
      serverId: "host-1",
      path: "/repo/dropped-after-offline",
    });

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    await flushMicrotasks();
    expect(addedPaths).toEqual(["/repo/dropped-after-offline", "/repo/dropped-after-offline"]);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });

  it("caps DAEMON_CONNECTION_LOST retries to once and clears to idle on a second transport drop", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const firstAttempt = createDeferred<void>();
    const secondAttempt = createDeferred<void>();
    const addedPaths: string[] = [];

    coordinator.queuePath("/repo/drop-twice");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: (path) => {
        addedPaths.push(path);
        return firstAttempt.promise;
      },
    });
    firstAttempt.reject(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"));
    await flushMicrotasks();
    expect(coordinator.getState().kind).toBe("awaiting-reconnect");

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: () => true,
      openProject: async () => undefined,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: (path) => {
        addedPaths.push(path);
        return secondAttempt.promise;
      },
    });
    expect(addedPaths).toEqual(["/repo/drop-twice", "/repo/drop-twice"]);

    secondAttempt.reject(
      new DaemonConnectionError("Connection lost again", "DAEMON_CONNECTION_LOST"),
    );
    await flushMicrotasks();
    expect(coordinator.getState()).toEqual({ kind: "idle" });

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    expect(addedPaths).toEqual(["/repo/drop-twice", "/repo/drop-twice"]);
  });

  it("clears the request on daemon rejection or non-connection errors so reconnect does not retry", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const deferred = createDeferred<void>();
    const addedPaths: string[] = [];

    coordinator.queuePath("/repo/timeout");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });

    const openProject = (path: string) => {
      addedPaths.push(path);
      return deferred.promise;
    };

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject,
    });
    expect(addedPaths).toEqual(["/repo/timeout"]);

    deferred.reject(new DaemonConnectionError("Timed out", "DAEMON_REQUEST_TIMEOUT"));
    await flushMicrotasks();
    expect(coordinator.getState()).toEqual({ kind: "idle" });

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject,
    });
    expect(addedPaths).toEqual(["/repo/timeout"]);
  });

  it("opens the chooser only once across repeated sync calls while waiting for user choice", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const pickHandlers: Array<(serverId: string) => void> = [];
    const chooseHost: OpenProjectChooseHost = ({ onChooseHost }) => {
      pickHandlers.push(onChooseHost);
      return true;
    };

    coordinator.queuePath("/repo/multi-host");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost,
      openProject: async () => undefined,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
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

  it("ignores blank paths and preserves a newer queued path when an older request settles", async () => {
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
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: (path) => {
        addedPaths.push(path);
        return firstDeferred.promise;
      },
    });

    coordinator.queuePath("/repo/second");
    firstDeferred.resolve(undefined);
    await flushMicrotasks();

    expect(coordinator.getState()).toMatchObject({
      kind: "awaiting-host",
      path: "/repo/second",
    });

    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: async (path) => {
        addedPaths.push(path);
      },
    });
    await flushMicrotasks();

    expect(addedPaths).toEqual(["/repo/first", "/repo/second"]);
    expect(coordinator.getState()).toEqual({ kind: "idle" });
    unsubscribe();
  });

  it("ignores a stale transport rejection after a newer path replaces it", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const first = createDeferred<void>();

    coordinator.queuePath("/repo/stale-drop");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: () => first.promise,
    });

    coordinator.queuePath("/repo/fresh");
    first.reject(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"));
    await flushMicrotasks();

    expect(coordinator.getState()).toMatchObject({
      kind: "awaiting-host",
      path: "/repo/fresh",
    });
  });

  it("ignores a stale chooser callback after a newer path replaces it", () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const pickHandlers: Array<(serverId: string) => void> = [];

    coordinator.queuePath("/repo/stale");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        pickHandlers.push(onChooseHost);
        return true;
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
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        pickHandlers.push(onChooseHost);
        return true;
      },
      openProject: async () => undefined,
    });

    pickHandlers[0]?.("host-a");
    pickHandlers[0]?.("host-b");

    expect(getOpenProjectTargetServerId(coordinator.getState())).toBe("host-a");
  });

  it("does not clear a newer submitting request when an earlier submission settles or rejects", async () => {
    const coordinator = createOpenProjectLaunchCoordinator();
    const first = createDeferred<void>();
    const second = createDeferred<void>();

    coordinator.queuePath("/repo/first");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-1");
        return true;
      },
      openProject: async () => undefined,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: () => first.promise,
    });

    coordinator.queuePath("/repo/second");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-2");
        return true;
      },
      openProject: async () => undefined,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: () => second.promise,
    });

    first.reject(new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"));
    await flushMicrotasks();

    expect(coordinator.getState()).toMatchObject({
      kind: "submitting",
      serverId: "host-2",
      path: "/repo/second",
    });

    const third = createDeferred<void>();
    coordinator.queuePath("/repo/third");
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: false,
      chooseHost: ({ onChooseHost }) => {
        onChooseHost("host-3");
        return true;
      },
      openProject: async () => undefined,
    });
    coordinator.sync({
      hostChoiceMode: "auto",
      hasHosts: true,
      isHostConnected: true,
      chooseHost: () => true,
      openProject: () => third.promise,
    });

    second.resolve(undefined);
    await flushMicrotasks();
    expect(coordinator.getState()).toMatchObject({
      kind: "submitting",
      serverId: "host-3",
      path: "/repo/third",
    });

    third.resolve(undefined);
    await flushMicrotasks();
    expect(coordinator.getState()).toEqual({ kind: "idle" });
  });
});
