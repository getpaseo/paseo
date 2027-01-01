import { describe, expect, it } from "vitest";

import { DEFAULT_DESKTOP_SETTINGS } from "../settings/desktop-settings";
import {
  createQuitLifecycle,
  registerExternalQuitSignals,
  shouldStopDesktopManagedDaemonOnQuit,
  stopDesktopManagedDaemonOnQuitIfNeeded,
} from "./quit-lifecycle";

const SETTINGS_STOP_ON_QUIT = DEFAULT_DESKTOP_SETTINGS;
const SETTINGS_KEEP_RUNNING = {
  ...DEFAULT_DESKTOP_SETTINGS,
  daemon: {
    ...DEFAULT_DESKTOP_SETTINGS.daemon,
    keepRunningAfterQuit: true,
  },
};

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const noDaemonStarting = { isDaemonStarting: () => false, endDaemonStarts: async () => {} };

const noopRestoreOutputMute = async () => {};

function waitForQuitLifecycle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("quit-lifecycle", () => {
  it("turns external termination signals into one Electron quit", () => {
    const listeners = new Map<NodeJS.Signals, () => void>();
    const quits: string[] = [];

    registerExternalQuitSignals({
      signals: {
        on: (signal, listener) => {
          listeners.set(signal, listener);
        },
      },
      quit: () => quits.push("quit"),
    });

    expect(Array.from(listeners.keys())).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
    listeners.get("SIGTERM")?.();
    listeners.get("SIGHUP")?.();
    expect(quits).toEqual(["quit"]);
  });

  it("stops by default and only keeps running when keepRunningAfterQuit is enabled", () => {
    expect(shouldStopDesktopManagedDaemonOnQuit(SETTINGS_STOP_ON_QUIT)).toBe(true);
    expect(shouldStopDesktopManagedDaemonOnQuit(SETTINGS_KEEP_RUNNING)).toBe(false);
  });

  it("short-circuits without inspecting the daemon when keep-running is on", async () => {
    const events: string[] = [];

    const stopped = await stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: { get: async () => SETTINGS_KEEP_RUNNING },
      ...noDaemonStarting,
      isDesktopManagedDaemonRunning: () => {
        events.push("inspect");
        return true;
      },
      stopDaemon: async () => {
        events.push("stop");
      },
      showShutdownFeedback: () => {
        events.push("feedback");
      },
    });

    expect(stopped).toBe(false);
    expect(events).toEqual([]);
  });

  it("does not stop a manually started daemon on quit", async () => {
    const events: string[] = [];

    const stopped = await stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: { get: async () => SETTINGS_STOP_ON_QUIT },
      ...noDaemonStarting,
      isDesktopManagedDaemonRunning: () => false,
      stopDaemon: async () => {
        events.push("stop");
      },
      showShutdownFeedback: () => {
        events.push("feedback");
      },
    });

    expect(stopped).toBe(false);
    expect(events).toEqual([]);
  });

  it("shows feedback then stops a desktop-managed daemon", async () => {
    const events: string[] = [];

    const stopped = await stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: { get: async () => SETTINGS_STOP_ON_QUIT },
      ...noDaemonStarting,
      isDesktopManagedDaemonRunning: () => true,
      stopDaemon: async () => {
        events.push("stop");
      },
      showShutdownFeedback: () => {
        events.push("feedback");
      },
    });

    expect(stopped).toBe(true);
    expect(events).toEqual(["feedback", "stop"]);
  });

  it("cancels a start in flight, then stops the daemon if it had already started", async () => {
    const events: string[] = [];

    await stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: { get: async () => SETTINGS_STOP_ON_QUIT },
      isDaemonStarting: () => true,
      endDaemonStarts: async () => {
        events.push("end-starts");
      },
      isDesktopManagedDaemonRunning: () => events.includes("end-starts"),
      stopDaemon: async () => {
        events.push("stop");
      },
      showShutdownFeedback: () => {
        events.push("feedback");
      },
    });

    expect(events).toEqual(["feedback", "end-starts", "stop"]);
  });

  it("revalidates updates after daemon shutdown before exiting", async () => {
    const stopDecision = deferred<boolean>();
    const updateDecision = deferred<boolean>();
    const events: string[] = [];

    const quitLifecycle = createQuitLifecycle({
      app: {
        exit: (code) => {
          events.push(`exit:${code}`);
        },
      },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => {
        events.push("close-transports");
      },
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: () => stopDecision.promise,
      installAppUpdateOnQuit: () => updateDecision.promise,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {
        events.push("stop-error");
      },
      onUpdateError: () => {
        events.push("update-error");
      },
    });

    quitLifecycle.handleBeforeQuit({
      preventDefault: () => {
        events.push("prevent-default");
      },
    });

    expect(events).toEqual(["close-transports", "prevent-default"]);

    events.push("daemon-stopped");
    stopDecision.resolve(false);
    await waitForQuitLifecycle();

    expect(events).toEqual(["close-transports", "prevent-default", "daemon-stopped"]);

    events.push("update-checked");
    updateDecision.resolve(false);
    await waitForQuitLifecycle();

    expect(events).toEqual([
      "close-transports",
      "prevent-default",
      "daemon-stopped",
      "update-checked",
      "exit:0",
    ]);

    quitLifecycle.handleBeforeQuit({
      preventDefault: () => {
        events.push("second-prevent-default");
      },
    });

    expect(events.at(-1)).toBe("close-transports");
    expect(events).not.toContain("second-prevent-default");
  });

  it("lets the updater own process exit when a validated update is installing", async () => {
    const exits: number[] = [];
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exits.push(code) },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => {},
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => true,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => {} });
    await waitForQuitLifecycle();
    quitLifecycle.handleBeforeQuitForUpdate();
    await waitForQuitLifecycle();

    expect(exits).toEqual([]);
  });

  it("recognizes a repeated quit as updater handoff", async () => {
    const exits: number[] = [];
    let preventedQuitCount = 0;
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exits.push(code) },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => {},
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => true,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => preventedQuitCount++ });
    await waitForQuitLifecycle();
    quitLifecycle.handleBeforeQuit({ preventDefault: () => preventedQuitCount++ });
    await waitForQuitLifecycle();

    expect(preventedQuitCount).toBe(1);
    expect(exits).toEqual([]);
  });

  it("exits when the updater does not take ownership before its deadline", async () => {
    const revalidationDeadline = new AbortController();
    const handoffDeadline = new AbortController();
    let deadlineCount = 0;
    const exits: number[] = [];
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exits.push(code) },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => {},
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => true,
      createUpdateDeadlineSignal: () =>
        deadlineCount++ === 0 ? revalidationDeadline.signal : handoffDeadline.signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => {} });
    await waitForQuitLifecycle();
    handoffDeadline.abort();
    await waitForQuitLifecycle();

    expect(exits).toEqual([0]);
  });

  it("does not intercept a quit started by a manual update", () => {
    const events: string[] = [];
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => events.push(`exit:${code}`) },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => events.push("close-transports"),
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => {
        events.push("stop-daemon");
        return false;
      },
      installAppUpdateOnQuit: async () => {
        events.push("revalidate-update");
        return false;
      },
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => events.push("stop-error"),
      onUpdateError: () => events.push("update-error"),
    });

    quitLifecycle.handleBeforeQuitForUpdate();
    quitLifecycle.handleBeforeQuit({
      preventDefault: () => events.push("prevent-default"),
    });

    expect(events).toEqual(["close-transports"]);
  });

  it("exits when update revalidation reaches its deadline", async () => {
    const deadline = new AbortController();
    const updateDecision = deferred<boolean>();
    const exits: number[] = [];
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exits.push(code) },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => {},
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: () => updateDecision.promise,
      createUpdateDeadlineSignal: () => deadline.signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => {} });
    await waitForQuitLifecycle();
    deadline.abort();
    await waitForQuitLifecycle();

    expect(exits).toEqual([0]);

    updateDecision.resolve(true);
    await waitForQuitLifecycle();
    expect(exits).toEqual([0]);
  });

  it("awaits restoreOutputMute before stopping the daemon on before-quit", async () => {
    const restoreStarted = deferred<void>();
    const releaseRestore = deferred<void>();
    const stopStarted = deferred<void>();
    const exited = deferred<void>();
    const events: string[] = [];

    const quitLifecycle = createQuitLifecycle({
      app: {
        exit: () => {
          events.push("exit");
          exited.resolve();
        },
      },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => events.push("close-transports"),
      restoreOutputMute: async () => {
        events.push("restore-mute:start");
        restoreStarted.resolve();
        await releaseRestore.promise;
        events.push("restore-mute:done");
      },
      stopDesktopManagedDaemonIfNeeded: async () => {
        events.push("stop-daemon");
        stopStarted.resolve();
        return false;
      },
      installAppUpdateOnQuit: async () => false,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => events.push("stop-error"),
      onUpdateError: () => events.push("update-error"),
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => events.push("prevent-default") });
    await restoreStarted.promise;
    expect(events).toEqual(["close-transports", "prevent-default", "restore-mute:start"]);

    releaseRestore.resolve();
    await stopStarted.promise;
    await exited.promise;
    expect(events).toEqual([
      "close-transports",
      "prevent-default",
      "restore-mute:start",
      "restore-mute:done",
      "stop-daemon",
      "exit",
    ]);
  });

  it("stops reading the login shell env first, so quitting never waits for a slow shell", async () => {
    const shellEnv = deferred<void>();
    const exited = deferred<number>();
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exited.resolve(code) },
      cancelLoginShellEnvRead: () => shellEnv.resolve(),
      closeTransportSessions: () => {},
      restoreOutputMute: () => shellEnv.promise,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => false,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => {} });

    await expect(exited.promise).resolves.toBe(0);
  });

  it("keeps a repeated quit blocked while restoreOutputMute is still running", async () => {
    const restoreStarted = deferred<void>();
    const releaseRestore = deferred<void>();
    const exited = deferred<void>();
    let preventedQuitCount = 0;
    const events: string[] = [];

    const quitLifecycle = createQuitLifecycle({
      app: {
        exit: () => {
          events.push("exit");
          exited.resolve();
        },
      },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => events.push("close-transports"),
      restoreOutputMute: async () => {
        events.push("restore-mute:start");
        restoreStarted.resolve();
        await releaseRestore.promise;
        events.push("restore-mute:done");
      },
      stopDesktopManagedDaemonIfNeeded: async () => {
        events.push("stop-daemon");
        return false;
      },
      installAppUpdateOnQuit: async () => {
        events.push("install-update");
        return false;
      },
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => events.push("stop-error"),
      onUpdateError: () => events.push("update-error"),
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => preventedQuitCount++ });
    await restoreStarted.promise;

    quitLifecycle.handleBeforeQuit({ preventDefault: () => preventedQuitCount++ });
    expect(preventedQuitCount).toBe(2);
    expect(events).toEqual(["close-transports", "restore-mute:start", "close-transports"]);

    releaseRestore.resolve();
    await exited.promise;
    expect(events).toEqual([
      "close-transports",
      "restore-mute:start",
      "close-transports",
      "restore-mute:done",
      "stop-daemon",
      "install-update",
      "exit",
    ]);
  });

  it("invokes restoreOutputMute on before-quit-for-update", async () => {
    const restoreStarted = deferred<void>();
    const events: string[] = [];

    const quitLifecycle = createQuitLifecycle({
      app: { exit: () => events.push("exit") },
      cancelLoginShellEnvRead: () => {},
      closeTransportSessions: () => events.push("close-transports"),
      restoreOutputMute: async () => {
        events.push("restore-mute");
        restoreStarted.resolve();
      },
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => false,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuitForUpdate();
    await restoreStarted.promise;
    expect(events).toEqual(["restore-mute"]);
  });
});
