import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDesktopAttachmentManager } from "../features/attachments";
import type { OutputMuteController } from "../features/output-mute/index";
import { DEFAULT_DESKTOP_SETTINGS } from "../settings/desktop-settings";
import { ExternalCliCommandError } from "./cli/external";
import {
  createDaemonCommandHandlers,
  keepsTerminalsOnStop,
  stopCapturedDaemon,
  type DesktopDaemonStopReason,
} from "./daemon-manager";

const mocks = vi.hoisted(() => ({
  paseoHome: "",
  settingsError: null as Error | null,
  settings: {
    releaseChannel: "stable" as "stable" | "nightly",
    updates: {
      mode: "automatic" as "automatic" | "notify" | "off",
    },
    notifications: {
      playSound: true,
    },
    daemon: {
      manageBuiltInDaemon: true,
      keepRunningAfterQuit: true,
    },
  },
  checkForAppUpdate: vi.fn(),
  downloadAndInstallUpdate: vi.fn(),
  runExternalCliJsonCommand: vi.fn(),
  runExternalCliTextCommand: vi.fn(),
  createNodeEntrypointInvocation: vi.fn(
    (): { command: string; args: string[]; env: NodeJS.ProcessEnv } => ({
      command: "node",
      args: [],
      env: {},
    }),
  ),
  spawnProcess: vi.fn(),
  stopDaemonInstance: vi.fn(),
  logInfo: vi.fn(),
  logError: vi.fn(),
  appLogPath: "",
  getElectronLogFile: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => mocks.paseoHome),
    getVersion: vi.fn(() => "1.2.3"),
    isPackaged: true,
  },
  autoUpdater: undefined,
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  ipcMain: { handle: vi.fn() },
  powerMonitor: { getSystemIdleTime: vi.fn(() => 0) },
}));

vi.mock("electron-log/main", () => ({
  default: {
    info: mocks.logInfo,
    error: mocks.logError,
    transports: {
      file: {
        getFile: mocks.getElectronLogFile,
      },
    },
  },
}));

vi.mock("@getpaseo/server/daemon-control", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  spawnProcess: mocks.spawnProcess,
  stopDaemonInstance: mocks.stopDaemonInstance,
}));

vi.mock("../settings/desktop-settings-electron.js", () => ({
  getDesktopSettingsStore: () => ({
    get: async () => {
      if (mocks.settingsError) {
        throw mocks.settingsError;
      }
      return mocks.settings;
    },
    patch: vi.fn(),
    migrateLegacyRendererSettings: vi.fn(),
  }),
}));

vi.mock("./runtime-paths.js", () => ({
  createNodeEntrypointInvocation: mocks.createNodeEntrypointInvocation,
  resolveDaemonRunnerEntrypoint: vi.fn(() => ({
    entryPath: path.join(mocks.paseoHome, "daemon.js"),
    execArgv: [],
  })),
}));

vi.mock("../features/auto-updater.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkForAppUpdate: mocks.checkForAppUpdate,
  downloadAndInstallUpdate: mocks.downloadAndInstallUpdate,
}));

vi.mock("./cli/external.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runExternalCliJsonCommand: mocks.runExternalCliJsonCommand,
  runExternalCliTextCommand: mocks.runExternalCliTextCommand,
}));

describe("daemon-manager commands", () => {
  let fixtureRoot: string;
  let originalPaseoHome: string | undefined;

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "paseo daemon manager "));
    originalPaseoHome = process.env.PASEO_HOME;
    mocks.paseoHome = path.join(fixtureRoot, "home");
    process.env.PASEO_HOME = mocks.paseoHome;
    mocks.appLogPath = path.join(fixtureRoot, "main.log");
    mocks.settingsError = null;
    mocks.settings = DEFAULT_DESKTOP_SETTINGS;
    mocks.checkForAppUpdate.mockReset();
    mocks.downloadAndInstallUpdate.mockReset();
    mocks.runExternalCliJsonCommand.mockReset();
    mocks.runExternalCliTextCommand.mockReset();
    mocks.createNodeEntrypointInvocation.mockReset();
    mocks.createNodeEntrypointInvocation.mockReturnValue({ command: "node", args: [], env: {} });
    mocks.spawnProcess.mockReset();
    mocks.stopDaemonInstance.mockReset();
    mocks.logInfo.mockReset();
    mocks.logError.mockReset();
    mocks.getElectronLogFile.mockReset();
    mocks.getElectronLogFile.mockReturnValue({ path: mocks.appLogPath });
  });

  afterEach(() => {
    if (originalPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = originalPaseoHome;
    }
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  const noopOutputMute: OutputMuteController = {
    setWindowDesired: async () => {},
    restoreAll: async () => {},
  };

  it("returns the Electron main-process log tail from electron-log", () => {
    writeFileSync(
      mocks.appLogPath,
      Array.from({ length: 105 }, (_value, index) => `main log line ${index + 1}`).join("\n"),
    );
    const handlers = createDaemonCommandHandlers({ outputMute: noopOutputMute });

    expect(handlers.desktop_app_logs()).toEqual({
      logPath: mocks.appLogPath,
      contents: Array.from({ length: 100 }, (_value, index) => `main log line ${index + 6}`).join(
        "\n",
      ),
    });
  });

  it("exposes updater diagnostics through the desktop command boundary", () => {
    const diagnostics = createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_update_diagnostics();

    expect(diagnostics).toMatchObject({
      platform: process.platform,
      currentVersion: "1.2.3",
    });
  });

  it("reports a stopped daemon without launching the CLI when no local daemon runs", async () => {
    mkdirSync(mocks.paseoHome);
    writeFileSync(path.join(mocks.paseoHome, "server-id"), "srv_existing\n");
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      home: mocks.paseoHome,
      pid: null,
      startedAt: null,
      listen: null,
      hostname: null,
      localDaemon: "stopped",
      desktopManaged: false,
      connectedDaemon: "not_probed",
    });

    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();

    expect(status).toMatchObject({ serverId: "", status: "stopped", pid: null });
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
  });

  it("selects owner IPC for a running local daemon even with a wildcard bind", async () => {
    mkdirSync(mocks.paseoHome);
    const instance = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hostname: hostname(),
      uid: process.getuid?.() ?? 0,
      listen: "0.0.0.0:6799",
      ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
    };
    writeFileSync(path.join(mocks.paseoHome, "paseo.pid"), JSON.stringify(instance));
    mocks.runExternalCliJsonCommand.mockResolvedValue({ ...instance, localDaemon: "running" });
    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();
    expect(status.listen).toBe(instance.listen);
    expect(status.ownerEndpoint).toBe(instance.ownerEndpoint);
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      ...instance,
      ownerEndpoint: undefined,
      localDaemon: "running",
    });
    const older = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();
    expect(older.ownerEndpoint).toBeUndefined();
    expect(older.listen).toBe(instance.listen);
  });
  it("reports an errored daemon when the local daemon state cannot be read", async () => {
    mkdirSync(mocks.paseoHome);
    writeFileSync(path.join(mocks.paseoHome, "paseo.pid"), "garbage");

    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();

    expect(status).toMatchObject({ serverId: "", status: "errored", pid: null });
    expect(status.error).toBeTruthy();
  });

  it("delegates update checks to checkForAppUpdate even when desktop-settings.json cannot be read", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.checkForAppUpdate.mockResolvedValue({
      hasUpdate: true,
      readyToInstall: false,
      downloading: true,
      currentVersion: "1.2.3",
      latestVersion: "1.2.4",
      body: null,
      date: null,
      errorMessage: null,
    });
    mocks.downloadAndInstallUpdate.mockResolvedValue({
      installed: true,
      version: "1.2.4",
      message: "Update downloaded.",
    });

    mocks.settingsError = new SyntaxError("Unexpected token } in JSON");
    try {
      await createDaemonCommandHandlers({ outputMute: noopOutputMute }).check_app_update({
        intent: "manual",
        releaseChannel: "nightly",
      });
      expect(mocks.checkForAppUpdate).toHaveBeenLastCalledWith({
        currentVersion: "1.2.3",
        releaseChannel: "nightly",
        intent: "manual",
      });

      await createDaemonCommandHandlers({ outputMute: noopOutputMute }).check_app_update({
        intent: "automatic",
      });
      expect(mocks.checkForAppUpdate).toHaveBeenLastCalledWith({
        currentVersion: "1.2.3",
        releaseChannel: "stable",
        intent: "automatic",
      });

      await createDaemonCommandHandlers({ outputMute: noopOutputMute }).install_app_update({});
      expect(mocks.downloadAndInstallUpdate).toHaveBeenLastCalledWith(
        { currentVersion: "1.2.3", releaseChannel: "stable" },
        expect.any(Function),
      );
    } finally {
      mocks.settingsError = null;
      consoleWarn.mockRestore();
    }
  }, 15_000);

  it("awaits outputMute.restoreAll() before stopping the daemon on install_app_update", async () => {
    mkdirSync(mocks.paseoHome);
    const instance = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hostname: hostname(),
      uid: process.getuid?.() ?? 0,
      listen: "127.0.0.1:6799",
      desktopManaged: true,
    };
    writeFileSync(path.join(mocks.paseoHome, "paseo.pid"), JSON.stringify(instance));

    const events: string[] = [];
    let markRestoreStarted!: () => void;
    const restoreStarted = new Promise<void>((resolve) => {
      markRestoreStarted = resolve;
    });
    let releaseRestore!: () => void;
    const restoreDone = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    mocks.stopDaemonInstance.mockImplementation(async () => {
      events.push("stop-daemon");
      return { action: "stopped", pid: instance.pid, forced: false, usedLifecycleRpc: true };
    });
    mocks.downloadAndInstallUpdate.mockImplementation(
      async (_input: unknown, onBeforeQuit?: () => Promise<void>) => {
        await onBeforeQuit?.();
        events.push("quit-and-install");
        return { installed: true, version: "1.2.4", message: "Update downloaded." };
      },
    );

    const handlers = createDaemonCommandHandlers({
      outputMute: {
        setWindowDesired: async () => {},
        restoreAll: async () => {
          events.push("restore-mute:start");
          markRestoreStarted();
          await restoreDone;
          events.push("restore-mute:done");
        },
      },
    });

    const installPromise = handlers.install_app_update({});
    await restoreStarted;
    expect(events).toEqual(["restore-mute:start"]);

    releaseRestore();
    await installPromise;
    expect(events).toEqual([
      "restore-mute:start",
      "restore-mute:done",
      "stop-daemon",
      "quit-and-install",
    ]);
  });

  it("registers set_output_mute_desired keyed on senderWebContentsId", async () => {
    const calls: string[] = [];
    const handlers = createDaemonCommandHandlers({
      outputMute: {
        setWindowDesired: async (windowId, muted) => {
          calls.push(`desired:${windowId}:${muted}`);
        },
        restoreAll: async () => {
          calls.push("restoreAll");
        },
      },
    });

    await handlers.set_output_mute_desired?.(
      { muted: true, windowId: 999 },
      { senderWebContentsId: 7 },
    );
    await handlers.set_output_mute_desired?.(
      { muted: false, windowId: 999 },
      { senderWebContentsId: 7 },
    );
    expect(calls).toEqual(["desired:7:true", "desired:7:false"]);
  });
});

describe("starting the built-in daemon", () => {
  let fixtureRoot: string;
  let home: string;
  let originalPaseoHome: string | undefined;

  const publishedLock = {
    hostname: "test-host",
    uid: process.getuid?.() ?? 0,
    listen: "127.0.0.1:6799",
    ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
    serverId: "srv_started",
  };

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "paseo daemon start "));
    originalPaseoHome = process.env.PASEO_HOME;
    home = path.join(fixtureRoot, "home");
    mkdirSync(home);
    mocks.paseoHome = home;
    process.env.PASEO_HOME = home;
    mocks.settingsError = null;
    mocks.settings = DEFAULT_DESKTOP_SETTINGS;
    mocks.runExternalCliJsonCommand.mockReset();
    mocks.runExternalCliTextCommand.mockReset();
    mocks.stopDaemonInstance.mockReset();
    mocks.createNodeEntrypointInvocation.mockReset();
  });

  afterEach(async () => {
    if (originalPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = originalPaseoHome;
    }
    await killFakeSupervisor();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  // The fake records its PID before anything else, so cleanup finds it even when a start fails.
  // Windows cannot remove its directory until it has exited.
  async function killFakeSupervisor(): Promise<void> {
    const pidPath = path.join(home, "spawned.pid");
    if (!existsSync(pidPath)) return;
    const pid = Number(readFileSync(pidPath, "utf8"));
    while (isAlive(pid)) {
      process.kill(pid, "SIGKILL");
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // Stands in for the supervisor: publishes a ready paseo.pid and keeps running.
  function useFakeSupervisor(input: { lockPid?: number } = {}): void {
    const script = `
      const { renameSync, writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const home = process.env.PASEO_HOME;
      writeFileSync(join(home, "spawned.pid"), String(process.pid));
      writeFileSync(join(home, "paseo.pid.tmp"), JSON.stringify({
        ...${JSON.stringify(publishedLock)},
        pid: ${input.lockPid ?? "process.pid"},
        startedAt: new Date().toISOString(),
        desktopManaged: process.env.PASEO_DESKTOP_MANAGED === "1",
      }));
      renameSync(join(home, "paseo.pid.tmp"), join(home, "paseo.pid"));
      setTimeout(() => {}, 60_000);
    `;
    mocks.createNodeEntrypointInvocation.mockReturnValue({
      command: process.execPath,
      args: ["-e", script],
      env: process.env,
    });
  }

  function readLock(): { pid: number; startedAt: string } {
    return JSON.parse(readFileSync(path.join(home, "paseo.pid"), "utf8"));
  }

  function startDesktopDaemon() {
    return createDaemonCommandHandlers({
      outputMute: { setWindowDesired: async () => {}, restoreAll: async () => {} },
    }).start_desktop_daemon();
  }

  function statusOfStartedDaemon() {
    const { pid, startedAt } = readLock();
    return {
      serverId: "srv_started",
      status: "running",
      listen: publishedLock.listen,
      ownerEndpoint: publishedLock.ownerEndpoint,
      hostname: "test-host",
      pid,
      home,
      version: "1.2.3",
      desktopManaged: true,
      ownedByDesktop: true,
      startedAt,
      error: null,
    };
  }

  it("reports a daemon it started from paseo.pid without running the CLI", async () => {
    useFakeSupervisor();

    const status = await startDesktopDaemon();

    expect(status).toEqual(statusOfStartedDaemon());
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
    expect(mocks.runExternalCliTextCommand).not.toHaveBeenCalled();
  });

  it("asks a running daemon for its version and replaces an older one", async () => {
    const older = {
      ...publishedLock,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      serverId: "srv_older",
      desktopManaged: true,
    };
    writeFileSync(path.join(home, "paseo.pid"), JSON.stringify(older));
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      ...older,
      localDaemon: "running",
      daemonVersion: "1.2.2",
    });
    mocks.stopDaemonInstance.mockImplementation(async () => {
      rmSync(path.join(home, "paseo.pid"));
      return { action: "stopped", pid: older.pid, forced: false, usedLifecycleRpc: true };
    });
    useFakeSupervisor();

    const status = await startDesktopDaemon();

    expect(mocks.stopDaemonInstance).toHaveBeenCalledTimes(1);
    expect(mocks.runExternalCliJsonCommand.mock.calls).toEqual([
      [["daemon", "status", "--home", home, "--json"]],
    ]);
    expect(status).toEqual(statusOfStartedDaemon());
  });

  it("asks the daemon for its status when another supervisor takes the home first", async () => {
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      ...publishedLock,
      pid: process.pid,
      localDaemon: "running",
      daemonVersion: "1.2.2",
      desktopManaged: false,
    });
    useFakeSupervisor({ lockPid: process.pid });

    const status = await startDesktopDaemon();

    expect(status).toMatchObject({ version: "1.2.2", desktopManaged: false });
    expect(mocks.runExternalCliJsonCommand).toHaveBeenCalledTimes(1);
  });
});

describe("desktop stops and terminals", () => {
  const reasons: DesktopDaemonStopReason[] = [
    "manual_ipc",
    "settings",
    "host_remove",
    "quit",
    "app_update",
    "version_mismatch",
    "restart",
  ];

  it("keeps terminals only for an app update or version-mismatch restart, never on Windows", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(reasons.filter((reason) => keepsTerminalsOnStop(reason, platform))).toEqual([
        "app_update",
        "version_mismatch",
      ]);
    }
    expect(reasons.filter((reason) => keepsTerminalsOnStop(reason, "win32"))).toEqual([]);
  });

  function stopHarness(runCliJson: (args: string[]) => Promise<unknown>) {
    const stops: Array<{ keepTerminals: boolean | undefined }> = [];
    const logged: string[] = [];
    const instance = {
      pid: 4242,
      startedAt: "2026-10-21T00:00:00.000Z",
      hostname: "host",
      uid: 501,
      listen: "127.0.0.1:6799",
      ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
    };
    const stopInstance = (async (
      _home: string,
      options: {
        keepTerminals?: boolean;
        requestShutdown?: (ready: { listen: string }) => Promise<void>;
      },
    ) => {
      stops.push({ keepTerminals: options.keepTerminals });
      await options.requestShutdown?.(instance);
      return { action: "stopped", pid: instance.pid, forced: false, usedLifecycleRpc: true };
    }) as unknown as NonNullable<Parameters<typeof stopCapturedDaemon>[0]["stopInstance"]>;
    return {
      stops,
      logged,
      input: {
        home: "/tmp/paseo-home",
        instance,
        stopInstance,
        runCliJson,
        log: (message: string) => logged.push(message),
      } as Omit<Parameters<typeof stopCapturedDaemon>[0], "reason" | "keepTerminals">,
    };
  }

  it("stops a pre-IPC daemon at its advertised address during a version upgrade", async () => {
    const calls: string[][] = [];
    const harness = stopHarness(async (args) => {
      calls.push(args);
      return { action: "shutdown_requested" };
    });
    delete harness.input.instance.ownerEndpoint;
    await stopCapturedDaemon({
      ...harness.input,
      reason: "version_mismatch",
      keepTerminals: false,
    });
    expect(calls).toEqual([["daemon", "stop", "--host", "127.0.0.1:6799", "--json"]]);
  });

  it("asks the daemon to keep its terminals on an app update", async () => {
    const calls: string[][] = [];
    const harness = stopHarness(async (args) => {
      calls.push(args);
      return { action: "shutdown_requested" };
    });

    await stopCapturedDaemon({ ...harness.input, reason: "app_update", keepTerminals: true });

    expect(harness.stops).toEqual([{ keepTerminals: true }]);
    expect(calls).toEqual([
      [
        "daemon",
        "stop",
        "--host",
        "/run/user/1000/paseo/owner-0123456789abcdef.sock",
        "--keep-terminals",
        "--json",
      ],
    ]);
  });

  it("stops a daemon without the capability with its terminals closed, and says so", async () => {
    const calls: string[][] = [];
    const harness = stopHarness(async (args) => {
      calls.push(args);
      if (args.includes("--keep-terminals")) {
        throw new ExternalCliCommandError("refused", {
          code: "TERMINALS_KEEP_UNSUPPORTED",
          version: "0.11.0",
        });
      }
      return { action: "shutdown_requested" };
    });

    await stopCapturedDaemon({ ...harness.input, reason: "app_update", keepTerminals: true });

    expect(harness.stops).toEqual([{ keepTerminals: true }, { keepTerminals: false }]);
    expect(calls[1]).toEqual([
      "daemon",
      "stop",
      "--host",
      "/run/user/1000/paseo/owner-0123456789abcdef.sock",
      "--json",
    ]);
    expect(harness.logged).toContain(
      "daemon v0.11.0 cannot keep terminals; stopping it and closing them",
    );
  });

  it("does not retry a keep stop that failed for another reason", async () => {
    const harness = stopHarness(async () => {
      throw new ExternalCliCommandError("unreachable", { code: "DAEMON_UNREACHABLE" });
    });

    await expect(
      stopCapturedDaemon({ ...harness.input, reason: "app_update", keepTerminals: true }),
    ).rejects.toThrow("unreachable");
    expect(harness.stops).toEqual([{ keepTerminals: true }]);
  });

  it("scopes attachment writes and garbage collection by sender webContentsId", async () => {
    const originalPaseoHome = process.env.PASEO_HOME;
    const tempHome = mkdtempSync(path.join(tmpdir(), "paseo-daemon-attachments-"));
    process.env.PASEO_HOME = tempHome;
    try {
      const attachments = createDesktopAttachmentManager();
      attachments.registerWindow(10);
      attachments.registerWindow(20);
      const handlers = createDaemonCommandHandlers({
        attachments,
        outputMute: {
          setWindowDesired: async () => {},
          restoreAll: async () => {},
        },
      });

      const written = (await handlers.write_attachment_bytes(
        { attachmentId: "att_win10", bytes: new Uint8Array([1, 2, 3]), extension: ".png" },
        { senderWebContentsId: 10 },
      )) as { path: string };
      await handlers.garbage_collect_attachment_files(
        { referencedIds: ["att_win10"] },
        { senderWebContentsId: 10 },
      );

      // Window 20 sweeps with no references; window 10's file must remain readable.
      await expect(
        handlers.garbage_collect_attachment_files(
          { referencedIds: [] },
          { senderWebContentsId: 20 },
        ),
      ).resolves.toBe(0);
      await expect(
        handlers.read_file_base64({ path: written.path }, { senderWebContentsId: 10 }),
      ).resolves.toBe(Buffer.from([1, 2, 3]).toString("base64"));
    } finally {
      if (originalPaseoHome === undefined) {
        delete process.env.PASEO_HOME;
      } else {
        process.env.PASEO_HOME = originalPaseoHome;
      }
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
